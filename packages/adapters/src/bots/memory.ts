import { dropOldResults } from "@heygofer/core/connectors";
import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import { type CallKind, countedModels } from "./counted-models.ts";
import { readDoc } from "@heygofer/core/account";
import { accountBotIds, botModel, type ModelsConfig, onOwnersComputer } from "@heygofer/core/bots";
import {
	countRun,
	dream,
	extractAfterRun,
	type Helper,
	HistoryIndex,
	historyTools,
	memoryText,
	memoryTools,
	modelHelper,
	type NoteCheck,
	NotesStore,
	OpenWork,
	recallNotes,
	redactSecrets,
	sharedText,
	unlessAway,
} from "@heygofer/core/memory";
import { isOutside } from "@heygofer/core/approvals";
import { meta, setMeta } from "@heygofer/core/bots";
import { ROUTINE_RUN_ENTRY, withoutRoomNotes } from "@heygofer/core/threads";
import type { Database } from "@heygofer/ports";
import type { ModelRef, Note } from "@heygofer/protocol";
import {
	AssistantEntry,
	type Conversation,
	type EntryId,
	ToolResultEntry,
	type ToolRegistration,
	UserEntry,
} from "@knightcode/durable";
import type { DesktopRelay } from "../desktop/relay.ts";
import type { RunningBot } from "../runs/runner.ts";
import type { BotInput } from "../runs/wake.ts";
import { MARKED_UNTIL, RUN_KEY } from "../channels/turn-marks.ts";

const context = BACKGROUND_CONTEXT;

export interface BotMemoryConfig {
	database: Database;
	models: ModelsConfig;
	kek: CryptoKey;
	relay?: DesktopRelay;
}

export const SHARED_MEMORY = "shared-memory";
export type SharedMemory = { notes: Note[]; summary: string };
export const emptyShared = (): SharedMemory => ({ notes: [], summary: "" });

export function memoryAgent(
	config: BotMemoryConfig,
	accountId: string,
	botId: string,
	conversation: () => Promise<Conversation>,
	outside: () => Promise<boolean>,
	checkNote?: NoteCheck,
): {
	tools: ToolRegistration[];
	memory: { shared(): Promise<string | undefined>; own(): Promise<string | undefined> };
} {
	const { database } = config;
	return {
		tools: [
			...memoryTools({ database, accountId, botId, outside, ...(checkNote ? { checkNote } : {}) }),
			...(historyTools(new HistoryIndex(database, accountId, botId, conversation)) as ToolRegistration[]),
		],
		memory: {
			shared: () =>
				database.account(accountId, async (sql) =>
					sharedText((await readDoc(sql, accountId, SHARED_MEMORY, emptyShared)).notes),
				),
			own: () =>
				database.account(accountId, (sql) =>
					memoryText(new NotesStore(sql, accountId, botId), new OpenWork(sql, accountId, botId)),
				),
		},
	};
}

async function helperFrom(
	config: BotMemoryConfig,
	accountId: string,
	botId: string,
	model: ModelRef,
	kind: CallKind,
): Promise<Helper | undefined> {
	const models = await countedModels(config, accountId, botId, kind);
	return models.getModel(model.provider, model.modelId) && modelHelper(models, model);
}

export async function helperOf(
	config: BotMemoryConfig,
	accountId: string,
	botId: string,
	kind: CallKind = { helper: true },
): Promise<Helper | undefined> {
	const model = await config.database.account(accountId, (sql) => botModel(sql, botId));
	return model && helperFrom(config, accountId, botId, model, kind);
}

export async function accountHelper(config: BotMemoryConfig, accountId: string): Promise<Helper | undefined> {
	const bots = await config.database.account(accountId, async (sql) => {
		const found: { botId: string; model: ModelRef }[] = [];
		for (const botId of await accountBotIds(sql)) {
			const model = await botModel(sql, botId);
			if (model) found.push({ botId, model });
		}
		return found;
	});
	const ownLast = bots.sort((a, b) => Number(onOwnersComputer(a.model)) - Number(onOwnersComputer(b.model)));
	for (const { botId, model } of ownLast) {
		const kind = { helper: true, routineId: null, background: true };
		const helper = await helperFrom(config, accountId, botId, model, kind);
		if (helper) return helper;
	}
	return undefined;
}

const RECALL_MS = 15_000;

export async function recallBeforeInput(
	config: BotMemoryConfig,
	bot: RunningBot,
	input: Extract<BotInput, { content: unknown }>,
): Promise<void> {
	if (!input.recall) return;
	try {
		const model = await config.database.account(bot.accountId, (sql) => botModel(sql, bot.botId));
		const helper =
			model && !onOwnersComputer(model)
				? await helperFrom(config, bot.accountId, bot.botId, model, { helper: true })
				: undefined;
		await recallNotes({
			database: config.database,
			accountId: bot.accountId,
			botId: bot.botId,
			root: await bot.harness.root(context),
			message: input.recall,
			requestId: input.requestId,
			...(helper
				? { helper: (system: string, user: string) => helper(system, user, AbortSignal.timeout(RECALL_MS)) }
				: {}),
		});
	} catch (error) {
		console.error(`bot ${bot.botId}: recall`, error);
	}
}

export async function learnFromRun(...run: Parameters<typeof learn>): Promise<void> {
	await unlessAway(`bot ${run[1].botId}: notes`, () => learn(...run));
}

export interface RunToLearnFrom {
	outside: boolean;
	last: EntryId | undefined;
}

export async function runToLearnFrom(database: Database, bot: RunningBot): Promise<RunToLearnFrom> {
	const root = await bot.harness.root(context);
	const [last] = (await root.entries({ order: "descending" }, 1, undefined, context)).items;
	const outside = await database.account(bot.accountId, (sql) => isOutside(sql, bot.botId, RUN_KEY));
	return { outside, last: last?.id };
}

async function learn(config: BotMemoryConfig, bot: RunningBot, ran: RunToLearnFrom, check?: NoteCheck): Promise<void> {
	const { database } = config;
	const { accountId, botId } = bot;
	const { last } = ran;
	if (last === undefined) return;
	const helper = await helperOf(config, accountId, botId, { helper: true, routineId: null, background: true });
	if (!helper) return;
	const root = await bot.harness.root(context);
	const [through, markedUntil] = await database.account(accountId, async (sql) => [
		Number((await meta(sql, botId, "extracted_through")) ?? -1),
		Number((await meta(sql, botId, MARKED_UNTIL)) ?? -1),
	]);
	const outside = ran.outside || markedUntil > through;
	const page = await root.entries(
		{ minEntryId: (through + 1) as EntryId, maxEntryId: last, order: "ascending" },
		500,
		undefined,
		context,
	);
	if (page.items.length === 0) return;
	let wroteNotes = false;
	const lines: string[] = [];
	for (const entry of page.items) {
		const message = entry.model?.[0] as { content?: unknown } | undefined;
		const content = Array.isArray(message?.content)
			? (message.content as { type: string; text?: string; name?: string }[])
			: [];
		if (AssistantEntry.is(entry) && content.some((block) => block.type === "toolCall" && block.name === "save_note"))
			wroteNotes = true;
		const text =
			typeof message?.content === "string"
				? message.content
				: content
						.filter((block) => block.type === "text")
						.map((block) => block.text)
						.join("");
		if (!text) continue;
		const who =
			UserEntry.is(entry) || entry.kind === ROUTINE_RUN_ENTRY
				? "user"
				: AssistantEntry.is(entry)
					? "assistant"
					: ToolResultEntry.is(entry)
						? "tool"
						: undefined;
		if (who) lines.push(`${who}: ${redactSecrets(who === "user" ? withoutRoomNotes(text) : text).slice(0, 4_000)}`);
	}
	const transcript = lines.join("\n");
	const existing = await database.account(accountId, (sql) => new NotesStore(sql, accountId, botId).indexText());
	await extractAfterRun({
		notes: {
			indexText: async () => existing,
			write: (note, at) => database.account(accountId, (sql) => new NotesStore(sql, accountId, botId).write(note, at)),
		},
		helper,
		transcript,
		wroteNotes,
		outside,
		...(check ? { check } : {}),
	});
	await database.account(accountId, async (sql) => {
		await setMeta(sql, accountId, botId, "extracted_through", String(Number(page.items.at(-1)!.id)));
		await countRun(sql, accountId, botId);
		await dropOldResults(sql, botId);
	});
	await dream({ database, accountId, botId, helper }, { minHours: 24, minRuns: 5 });
}
