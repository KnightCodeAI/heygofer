import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import { isOutside } from "@heygofer/core/approvals";
import { meta, SettingsStore, setMeta } from "@heygofer/core/bots";
import {
	continueNote,
	FINISH_CHECK_MAX,
	FINISH_CHECK_SYSTEM,
	endsWithQuestion,
	finishCheckInput,
	isKept,
	isQuiet,
	messageSource,
	parseFinishVerdict,
	ROUTINE_RUN_ENTRY,
	withoutOthersWords,
	worthChecking,
} from "@heygofer/core/threads";
import { stepLines } from "@heygofer/core/skills";
import { AssistantEntry, type Conversation, type EntryId, type EntryRecord, UserEntry } from "@knightcode/durable";
import type pg from "pg";
import type { BotRunner, RunningBot } from "../runs/runner.ts";
import { wakeRun } from "../runs/wake.ts";
import { type BotMemoryConfig, helperOf } from "./memory.ts";
import { OTHERS_KEY } from "../channels/turn-marks.ts";

const context = BACKGROUND_CONTEXT;

const COUNT_KEY = "finish_check";
const PAGE = 60;

export interface FinishCheckConfig extends BotMemoryConfig {
	pool: pg.Pool;
	runner: () => BotRunner;
}

export interface EndedRun {
	reply: string | undefined;
	steps: readonly string[];
	stopReason: string | undefined;
}

const textOf = (content: unknown) =>
	typeof content === "string"
		? content
		: Array.isArray(content)
			? (content as { type?: string; text?: string }[])
					.filter((block) => block.type === "text")
					.map((block) => block.text ?? "")
					.join("\n")
			: "";

async function* newestFirst(
	root: Conversation,
	query: Parameters<Conversation["entries"]>[0],
	onePage: boolean,
): AsyncGenerator<EntryRecord> {
	let cursor: Parameters<Conversation["entries"]>[2];
	do {
		const page = await root.entries(query, PAGE, cursor, context);
		yield* page.items;
		cursor = page.next;
	} while (cursor !== undefined && !onePage);
}

export async function ownerRequest(
	bot: RunningBot,
	{ since, through, until = Number.POSITIVE_INFINITY }: { since?: EntryId; through?: EntryId; until?: number } = {},
): Promise<{ id: string; text: string; steps: string[]; replies: { id: EntryId; text: string }[] } | undefined> {
	const root = await bot.harness.root(context);
	const query = {
		order: "descending" as const,
		...(since === undefined ? {} : { minEntryId: since }),
		...(through === undefined ? {} : { maxEntryId: through }),
	};
	const steps: string[][] = [];
	const replies: { id: EntryId; text: string }[] = [];
	let later = until !== Number.POSITIVE_INFINITY;
	for await (const entry of newestFirst(root, query, since === undefined)) {
		if (later && entry.kind === AssistantEntry.kind)
			later = ((entry.model ?? []) as readonly { timestamp: number }[]).some(({ timestamp }) => timestamp > until);
		if (later) continue;
		if (entry.kind === ROUTINE_RUN_ENTRY) return undefined;
		if (entry.kind === AssistantEntry.kind) {
			const messages: readonly { content?: unknown }[] = entry.model ?? [];
			steps.push(stepLines(messages));
			const said = messages
				.map((message) => textOf(message.content).trim())
				.join("\n")
				.trim();
			if (said && !isQuiet(said) && !isKept(said)) replies.push({ id: entry.id, text: said });
		}
		if (entry.kind !== UserEntry.kind) continue;
		const text = textOf((entry.model?.[0] as { content?: unknown } | undefined)?.content);
		const source = messageSource(text);
		if (source === "note") continue;
		return source === "owner"
			? {
					id: String(entry.id),
					text: withoutOthersWords(text).trim(),
					steps: steps.reverse().flat(),
					replies: replies.reverse(),
				}
			: undefined;
	}
	return undefined;
}

export async function checkFinished(config: FinishCheckConfig, bot: RunningBot, run: EndedRun): Promise<boolean> {
	const { database } = config;
	const { accountId, botId } = bot;
	if (!run.reply?.trim() || run.stopReason !== "stop") return false;
	if (endsWithQuestion(run.reply)) return false;
	const state = await database.account(accountId, async (sql) => ({
		on: (await new SettingsStore(sql, accountId, botId).read()).finishCheck !== false,
		others: await isOutside(sql, botId, OTHERS_KEY),
		queued: Number(
			(await sql.query<{ count: string }>("SELECT count(*) AS count FROM bot_inputs WHERE bot_id = $1", [botId]))
				.rows[0]?.count ?? 0,
		),
		count: JSON.parse((await meta(sql, botId, COUNT_KEY)) || "null") as {
			entry: string;
			count: number;
			steps?: string[];
		} | null,
	}));
	if (!state.on || state.others || state.queued > 0) return false;
	const request = await ownerRequest(bot);
	if (!request || !worthChecking(request.text)) return false;
	const same = state.count?.entry === request.id;
	const count = same ? state.count!.count : 0;
	if (count >= FINISH_CHECK_MAX) return false;
	const earlier = same ? (state.count!.steps ?? []) : [];
	if (count > 0 && run.steps.length > 0 && run.steps.every((step) => earlier.includes(step))) return false;
	const helper = await helperOf(config, accountId, botId, { helper: true, routineId: null });
	if (!helper) return false;
	const verdict = parseFinishVerdict(
		await helper(
			FINISH_CHECK_SYSTEM,
			finishCheckInput({
				request: request.text,
				steps: request.steps,
				answer: request.replies.map(({ text }) => text).join("\n\n") || run.reply,
			}),
		),
	);
	if (verdict?.verdict !== "continue") return false;
	await database.account(accountId, async (sql) => {
		const steps = [...new Set([...earlier, ...run.steps])].slice(-200);
		await setMeta(sql, accountId, botId, COUNT_KEY, JSON.stringify({ entry: request.id, count: count + 1, steps }));
	});
	await wakeRun(config.pool, config.runner(), accountId, botId, {
		requestId: `finish:${botId}:${request.id}:${count + 1}`,
		content: continueNote(verdict.missing),
		whenBusy: "followUp",
	});
	return true;
}
