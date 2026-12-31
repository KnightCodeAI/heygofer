import { type BotActionsConfig, cardsChanged } from "./actions.ts";
import { countedModels } from "./counted-models.ts";
import type { AlongsideConfig } from "./alongside.ts";
import { type BotComputer, botComputer } from "./bot-computer.ts";
import { accountConnectors } from "./connectors.ts";
import type { BotHostConfig } from "./host.ts";
import { notifyOwner } from "./inbox.ts";
import { routineRunIn } from "./lane.ts";
import type { BotMemoryConfig } from "./memory.ts";
import { type BotMessagesConfig, chainHop } from "./messages.ts";
import type { BotNudgesConfig } from "./nudges.ts";
import { type RoutineSaid, sayInOwnersChat } from "../channels/routine-chat.ts";
import type { TypingSign } from "../channels/typing.ts";
import { watchQuickUpdates } from "./quick-updates.ts";
import { type BotRoutinesConfig, chainedReport, tellGaveUp } from "./routines.ts";
import { AccountState } from "@heygofer/core/account";
import { SettingsStore, meta } from "@heygofer/core/bots";
import { pendingReplies, reportId } from "@heygofer/core/channels";
import type { ConnectorsConfig } from "@heygofer/core/connectors";
import { modelHelper } from "@heygofer/core/memory";
import { addHostEntry } from "@heygofer/core/threads";
import { vaultMaskValues } from "@heygofer/core/vault";
import { scopedDatabase } from "@heygofer/db";
import type { Database } from "@heygofer/ports";
import type { ConversationView } from "@heygofer/protocol";
import type { AssistantMessage } from "@knightcode/ai";
import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import type { Extension, Registry } from "@knightcode/durable";
import pg from "pg";

export function hostContext(pool: pg.Pool, config: BotHostConfig) {
	const database = scopedDatabase(pool);
	const files = { database, storage: config.storage, kek: config.kek };
	const relay = config.desktop ? { relay: config.desktop } : {};
	const connectors: ConnectorsConfig | undefined = config.connectors && {
		...config.connectors,
		database,
		storage: config.storage,
	};
	const actions: BotActionsConfig = {
		pool,
		database,
		models: config.models,
		kek: config.kek,
		jobs: config.jobs,
		...(config.adapters ? { adapters: config.adapters } : {}),
		...(config.tellBot ? { tellBot: config.tellBot } : {}),
		...(config.wakeBot ? { wakeBot: config.wakeBot } : {}),
		...(connectors ? { connectors } : {}),
		...(config.channels ? { channels: config.channels } : {}),
		harnessOf: (botId) => config.runner().held(botId)?.harness,
		...(config.githubApp ? { githubApp: config.githubApp } : {}),
		...(config.push ? { push: config.push } : {}),
		...(config.devVaultOrigins ? { devVaultOrigins: config.devVaultOrigins } : {}),
	};
	const { channels, jobs } = config;
	const inOwnersChat =
		channels &&
		((bot: { accountId: string; botId: string }, said: RoutineSaid, delivered?: ReadonlySet<string>) =>
			sayInOwnersChat({ pool, database, channels, jobs }, bot, said, delivered));
	const routines: BotRoutinesConfig = {
		pool,
		database,
		runner: config.runner,
		jobs,
		...(inOwnersChat ? { inOwnersChat } : {}),
		...(config.push ? { push: config.push } : {}),
		...(connectors
			? {
					appEventsChanged: (accountId: string) =>
						accountConnectors(connectors, config.kek, accountId)
							.syncAppTriggers()
							.then(() => undefined),
				}
			: {}),
	};
	const alongsideFor = (accountId: string): AlongsideConfig => ({
		pool,
		database,
		runner: config.runner,
		told: (botId, text) => notifyOwner(routines, accountId, botId, "input", text, "routines"),
		...(inOwnersChat ? { inOwnersChat } : {}),
		gaveUp: (bot, run, gaveUp) => tellGaveUp(routines, bot, run, gaveUp),
		reported: (sql, store, ran, report) => chainedReport(routines, sql, accountId, store, ran, report),
	});
	const memoryConfig: BotMemoryConfig = { database, models: config.models, kek: config.kek, ...relay };
	const nudges: BotNudgesConfig = {
		pool,
		database,
		models: config.models,
		kek: config.kek,
		...relay,
		jobs: config.jobs,
		runner: config.runner,
		...(connectors ? { connectors } : {}),
		...(config.push ? { push: config.push } : {}),
		...(config.observations ? { observations: config.observations } : {}),
	};
	const observers = new Map<string, Extension>();
	const messages: BotMessagesConfig = {
		pool,
		database,
		runner: config.runner,
		files: { database, storage: config.storage, kek: config.kek },
		...(config.computers ? { computers: config.computers } : {}),
	};
	const fallBackConfig = {
		pool,
		database,
		models: config.models,
		kek: config.kek,
		...relay,
	};
	const hosted = new Map<string, Hosted>();
	const delivering = new Map<string, Promise<void>>();
	const learning = new Map<string, Promise<void>>();
	const opening = new Map<string, { extensions: Extension[]; registry: Registry }>();
	const settingsOf = (botId: string, accountId: string) =>
		database.account(accountId, (sql) => new SettingsStore(sql, accountId, botId).read());
	const modelRefresh = new Map<string, () => void>();
	const choices = new Map<string, { name: string; description: string }[]>();
	const progressAt = new Map<string, number>();
	const answeringRequests = async (
		accountId: string,
		botId: string,
		from?: { conversationId: string },
	): Promise<string[]> => {
		const harness = config.runner().held(botId)?.harness;
		if (!harness || !from) return [];
		const root = String((await harness.root(context)).id);
		const run = await routineRunIn(database, harness, accountId, botId, from.conversationId);
		const pending =
			root === from.conversationId ? await database.account(accountId, (sql) => pendingReplies(sql, botId)) : [];
		const answers = run ? [reportId(run.requestId)] : [];
		for (const row of pending) {
			const submission = await harness.submission(row.submissionId as never, context);
			if (submission && (await submission.status(context)).status === "placed") answers.push(row.requestId);
		}
		return answers;
	};
	const startQuickUpdates = async (entry: Hosted, accountId: string, botId: string) => {
		const view = entry.view!;
		const newest = [...view().entries].reverse().find((item) => item.kind === "message" && item.role === "user");
		if (newest?.kind !== "message" || newest.from || Date.now() - newest.createdAt > 60_000) return;
		if (entry.updatesFor === newest.id) return;
		entry.updatesFor = newest.id;
		const run = entry.runsEnded ?? 0;
		const setup = await database.account(accountId, async (sql) => {
			const profile = await new AccountState(sql, accountId).profile();
			if (profile.quickUpdates === false) return undefined;
			if (await meta(sql, botId, "routine_input")) return undefined;
			const settings = await new SettingsStore(sql, accountId, botId).read();
			const model = profile.helperModels.updates ?? settings.model;
			return model ? { model, name: settings.name, purpose: settings.purpose } : undefined;
		});
		if (!setup || (await chainHop(database, accountId, botId)) > 0) return;
		if ((entry.runsEnded ?? 0) !== run || entry.stopUpdates) return;
		const helper = modelHelper(
			await countedModels(memoryConfig, accountId, botId, { helper: true, background: true }),
			setup.model,
		);
		entry.stopUpdates = watchQuickUpdates({
			name: setup.name,
			...(setup.purpose ? { purpose: setup.purpose } : {}),
			view,
			write: (prompt) => helper(prompt, "Write the message."),
			post: async (id, text, createdAt) => {
				await database.account(accountId, (sql) =>
					addHostEntry(sql, accountId, botId, { kind: "message", id, role: "assistant", text, createdAt }),
				);
				await cardsChanged(pool, botId);
			},
			recentAcks: entry.recentAcks,
		});
	};
	const slowSaid = new Map<string, string>();
	const aliveAt = new Map<string, number>();
	const computers = new Map<string, BotComputer>();
	const computerOf = async (botId: string, accountId: string) => {
		if (!config.computers) return undefined;
		const existing = computers.get(botId);
		if (existing) return existing;
		const made = await botComputer(config.computers, actions, { storage: config.storage }, accountId, botId);
		computers.set(botId, made);
		return made;
	};

	return {
		pool,
		config,
		database,
		files,
		connectors,
		actions,
		routines,
		alongsideFor,
		memoryConfig,
		nudges,
		observers,
		messages,
		fallBackConfig,
		hosted,
		delivering,
		learning,
		opening,
		settingsOf,
		modelRefresh,
		choices,
		progressAt,
		answeringRequests,
		startQuickUpdates,
		inOwnersChat,
		slowSaid,
		aliveAt,
		computers,
		computerOf,
	};
}

export type HostContext = ReturnType<typeof hostContext>;

export const context = BACKGROUND_CONTEXT;

export const PROGRESS_GAP_MS = 20_000;

export interface Hosted {
	stopWatch(): Promise<unknown>;
	stopCards(): void;
	stopTools(): void;
	writing: Promise<void>;
	lastReply?: string;
	quiet?: boolean;
	root: string;
	responses: AssistantMessage[];
	counted: WeakSet<AssistantMessage>;
	sideRun?: string;
	view?: () => ConversationView;
	stopUpdates?: () => void;
	typing?: TypingSign;
	runsEnded?: number;
	updatesFor?: string;
	recentAcks: string[];
	told: Set<string>;
	telling: Promise<void>;
}

export const maskCache = new Map<string, { at: number; values: Promise<readonly string[]>; last: readonly string[] }>();

export function maskValues(database: Database, kek: CryptoKey, accountId: string): () => Promise<readonly string[]> {
	return () => {
		const held = maskCache.get(accountId);
		if (held && Date.now() - held.at <= 30_000) return held.values;
		const values = database.account(accountId, (sql) => vaultMaskValues(sql, kek, accountId));
		const entry = { at: Date.now(), values, last: held?.last ?? [] };
		maskCache.set(accountId, entry);
		values.then(
			(read) => (entry.last = read),
			() => maskCache.delete(accountId),
		);
		return values;
	};
}

export function lastMaskValues(accountId: string): readonly string[] {
	return maskCache.get(accountId)?.last ?? [];
}
