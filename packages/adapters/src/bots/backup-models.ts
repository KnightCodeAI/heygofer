import { readDoc, writeDoc } from "@heygofer/core/account";
import { meta, type ModelsConfig, SettingsStore, setMeta, THINKING_CHOICES } from "@heygofer/core/bots";
import { runsWaitedOn, waitOnRunInstead } from "@heygofer/core/channels";
import { redactSecrets } from "@heygofer/core/memory";
import { addHostEntry } from "@heygofer/core/threads";
import { LiveDoc } from "@knightcode/durable";
import type { ModelRef as BackupModel } from "@heygofer/protocol";
import type { Database, Sql } from "@heygofer/ports";
import { BACKGROUND_CONTEXT as context } from "@knightcode/chord/context";
import type pg from "pg";
import type { RunningBot } from "../runs/runner.ts";
import { betweenInputs } from "../runs/wake.ts";
import { accountModelsWithLocal } from "../desktop/local-models.ts";
import type { DesktopRelay } from "../desktop/relay.ts";
import { cardsChanged } from "./actions.ts";
import {
	failedRoutine,
	failedRunLimits,
	forgetFailedRuns,
	keepLimits,
	limitsAdmitted,
	MODEL_FAILURES,
	ROUTINE_INPUT,
	STOPPED_FAILURE,
} from "./lane.ts";

export const BACKUP_MODELS = "backup-models";

export const MODEL_REST = "model-rest";
type Rests = Record<string, { until: number; failures: number }>;
const REST_FIRST_MS = 2 * 60_000;
const REST_MAX_MS = 6 * 3_600_000;

export const restWindow = (failures: number) => Math.min(REST_FIRST_MS * 3 ** Math.max(0, failures - 1), REST_MAX_MS);

const rests = (sql: Sql, accountId: string) => readDoc<Rests>(sql, accountId, MODEL_REST, () => ({}));

async function rest(database: Database, accountId: string, key: string, now = Date.now()): Promise<void> {
	await database.account(accountId, async (sql) => {
		const all = await rests(sql, accountId);
		const failures = (all[key]?.failures ?? 0) + 1;
		await writeDoc(sql, accountId, MODEL_REST, { ...all, [key]: { until: now + restWindow(failures), failures } });
	});
}

async function resting(database: Database, accountId: string, key: string, now = Date.now()): Promise<boolean> {
	return database.account(accountId, async (sql) => ((await rests(sql, accountId))[key]?.until ?? 0) > now);
}

async function rested(database: Database, accountId: string, key: string): Promise<void> {
	await database.account(accountId, async (sql) => {
		const all = await rests(sql, accountId);
		if (!all[key]) return;
		const { [key]: _done, ...rest } = all;
		await writeDoc(sql, accountId, MODEL_REST, rest);
	});
}

export function backupModels(sql: Sql, accountId: string): Promise<BackupModel[]> {
	return readDoc<BackupModel[]>(sql, accountId, BACKUP_MODELS, () => []);
}

export async function setBackupModels(
	database: Database,
	config: { pool: pg.Pool; models: ModelsConfig; kek: CryptoKey; relay?: DesktopRelay },
	accountId: string,
	models: readonly BackupModel[],
): Promise<BackupModel[]> {
	const registry = await accountModelsWithLocal({ ...config, database }, accountId);
	const available = new Map((await registry.getAvailable()).map((model) => [`${model.provider}/${model.id}`, model]));
	const seen = new Set<string>();
	const kept = models
		.filter((model) => {
			const key = `${model.provider}/${model.modelId}`;
			if (!available.has(key) || seen.has(key)) return false;
			seen.add(key);
			return true;
		})
		.map(({ provider, modelId, thinking }): BackupModel => {
			const offered =
				available.get(`${provider}/${modelId}`)?.reasoning &&
				thinking !== undefined &&
				(THINKING_CHOICES as readonly string[]).includes(thinking);
			return { provider, modelId, ...(offered ? { thinking } : {}) };
		})
		.slice(0, 5);
	await database.account(accountId, (sql) => writeDoc(sql, accountId, BACKUP_MODELS, kept));
	return kept;
}

export interface FallBackConfig {
	pool: pg.Pool;
	database: Database;
	models: ModelsConfig;
	kek: CryptoKey;
	relay?: DesktopRelay;
}

export async function returnToOwnModel(config: FallBackConfig, bot: RunningBot): Promise<void> {
	const run = await lastRun(config, bot);
	if (!run.fresh) await run.backToOwn();
}

export async function fallBack(config: FallBackConfig, bot: RunningBot): Promise<boolean> {
	const run = await lastRun(config, bot);
	return run.fresh ? betweenInputs(bot.harness, () => carryOn(config, bot)) : runEnded(config, bot, run);
}

async function runEnded(
	{ database }: FallBackConfig,
	{ accountId, botId }: RunningBot,
	{ failure, state, primary, backToOwn }: Awaited<ReturnType<typeof lastRun>>,
): Promise<false> {
	await database.account(accountId, (sql) => forgetFailedRuns(sql, botId));
	if (state.tried.length === 0 && primary && failure === undefined)
		await rested(database, accountId, `${primary.provider}/${primary.modelId}`);
	await backToOwn();
	return false;
}

async function carryOn(config: FallBackConfig, bot: RunningBot): Promise<boolean> {
	const { accountId, botId } = bot;
	const { database } = config;
	const run = await lastRun(config, bot);
	const { root, failure, fresh, state, primary, ownThinking, backToOwn } = run;
	if (!fresh || !failure) return runEnded(config, bot, run);
	const setBotMeta = (key: string, value: string) =>
		database.account(accountId, (sql) => setMeta(sql, accountId, botId, key, value));
	const limits = await failedRunLimits(database, bot, failure.inputs);
	await setBotMeta("failure_seen", String(failure.taskId));
	const models = await accountModelsWithLocal(config, accountId);
	const key = (model: { provider: string; modelId: string }) => `${model.provider}/${model.modelId}`;
	const tried = [...state.tried];
	const current = (await root.agent(context)).model ?? primary;
	if (tried.length === 0 && current) tried.push(key(current));
	const stopped = state.stopped === String(failure.taskId);
	const next = state.backups.find(
		(model) => !stopped && !tried.includes(key(model)) && models.getModel(model.provider, model.modelId),
	);
	const nameOf = (model: { provider: string; modelId: string }) =>
		models.getModel(model.provider, model.modelId)?.name ?? model.modelId;
	const failed = tried.at(-1)?.split("/") ?? [];
	if (tried.length > 0) await rest(database, accountId, tried.at(-1)!);
	const failedName =
		failed.length > 1 ? nameOf({ provider: failed[0]!, modelId: failed.slice(1).join("/") }) : "The model";
	const why = failure.reason === "no_model" ? "is not available" : "did not answer";
	const detail = typeof failure.detail === "string" && failure.detail ? ` (${failureDetail(failure.detail)})` : "";
	const say = (text: string, retry = false) =>
		database.account(accountId, async (sql) => {
			const id = `event-${crypto.randomUUID()}`;
			if (retry) await keepLimits(sql, accountId, botId, `retry:${id}`, limits);
			await addHostEntry(sql, accountId, botId, {
				kind: "event",
				id,
				text,
				createdAt: Date.now(),
				...(retry ? { retry: true } : {}),
			});
		});
	const giveUp = async (text: string) => {
		await say(text, !(typeof failure.detail === "string" && REFUSED.test(failure.detail)));
		await database.account(accountId, (sql) => forgetFailedRuns(sql, botId));
		await backToOwn(true);
		await cardsChanged(config.pool, botId);
	};
	if (!next) {
		await giveUp(
			`${failedName} ${why}${detail}. ${state.backups.length === 0 ? "Add backup models in Settings, AI providers, so your bots can carry on when this happens." : stopped ? "It was stopped, so no backup model carries on." : "The backup models were tried too."}`,
		);
		return false;
	}
	const requestId = `backup:${botId}:${String(failure.taskId)}`;
	const routine = await failedRoutine(database, bot, failure.inputs);
	const keepRun = () =>
		database.account(accountId, async (sql) => {
			await keepLimits(sql, accountId, botId, requestId, limits);
			if (routine)
				await setMeta(sql, accountId, botId, ROUTINE_INPUT, JSON.stringify({ ...routine, carriedOn: requestId }));
		});
	try {
		await keepRun().catch((error: unknown) => {
			console.error(`bot ${botId}: the backup model's run was not written, trying once more`, error);
			return keepRun();
		});
	} catch (error) {
		await giveUp(`${failedName} ${why}${detail}.`).catch((giving: unknown) =>
			console.error(`bot ${botId}: a failed model was not reported`, giving),
		);
		throw error;
	}
	await say(`${failedName} ${why}. Carrying on with ${nameOf(next)}.`);
	await setBotMeta("backup_tried", JSON.stringify([...tried, key(next)]));
	await root.configure(
		{
			model: { provider: next.provider, modelId: next.modelId },
			thinkingLevel: (next.thinking as never) ?? ownThinking,
		},
		context,
	);
	await cardsChanged(config.pool, botId);
	const unanswered: string[] = [];
	for (const run of await database.account(accountId, (sql) => runsWaitedOn(sql, botId))) {
		const record = await (await bot.harness.submission(run as never, context))?.status(context);
		if (record?.status === "unanswered" && MODEL_FAILURES.has(record.reason)) unanswered.push(run);
	}
	const resumed = await root.submit({ type: "continue", requestId }, context);
	await database.account(accountId, async (sql) => {
		await limitsAdmitted(sql, botId, requestId, String(resumed.id));
		await forgetFailedRuns(sql, botId);
		await waitOnRunInstead(sql, botId, unanswered, String(resumed.id));
	});
	return true;
}

const REFUSED = /content filter blocked this reply|does not serve this region/;

async function lastRun(config: FallBackConfig, bot: RunningBot) {
	const { accountId, botId, harness } = bot;
	const { database } = config;
	const root = await harness.root(context);
	const failure = (await harness.snapshot(LiveDoc, root.id, context))?.runFailure;
	const state = await database.account(accountId, async (sql) => {
		const settings = await new SettingsStore(sql, accountId, botId).read();
		return {
			settings,
			seen: await meta(sql, botId, "failure_seen"),
			stopped: await meta(sql, botId, STOPPED_FAILURE),
			tried: JSON.parse((await meta(sql, botId, "backup_tried")) || "[]") as string[],
			backups: await backupModels(sql, accountId),
		};
	});
	const primary = state.settings.model;
	const ownThinking = (state.settings.thinking ?? "off") as never;
	const fresh = failure !== undefined && String(failure.taskId) !== state.seen && MODEL_FAILURES.has(failure.reason);
	const backToOwn = async (anyway = false) => {
		if (state.tried.length === 0 || !primary) return;
		if (!anyway && (await resting(database, accountId, `${primary.provider}/${primary.modelId}`))) return;
		await root.configure({ model: primary, thinkingLevel: ownThinking }, context);
		await database.account(accountId, (sql) => setMeta(sql, accountId, botId, "backup_tried", ""));
	};
	return { root, failure, fresh, state, primary, ownThinking, backToOwn };
}

export function failureDetail(detail: string, max = 240): string {
	let text = redactSecrets(detail).replace(/\s+/g, " ").trim();
	if (/^(?:\d{3}:?\s*)?(?:<!doctype html|<html)/i.test(text)) {
		const words = text
			.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ")
			.replace(/<[^>]*>/g, " ")
			.replace(/\[IP:[^\]]*\]/g, " ")
			.replace(/\s+/g, " ")
			.trim();
		text = `its server sent a web page instead of an answer${words ? `: ${words}` : ""}`;
	}
	const inner = /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(text);
	let plain = text;
	if (inner) {
		try {
			plain = JSON.parse(`"${inner[1]}"`) as string;
		} catch {
			plain = inner[1]!;
		}
	}
	plain = plain.replace(/[.\s]+$/, "");
	if (plain.length <= max) return plain;
	const cut = plain.slice(0, max);
	return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), max - 40))}…`;
}
