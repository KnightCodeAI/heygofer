import { markOutside, type OutsideSource } from "@heygofer/core/approvals";
import { readCardTurn, readerOfInput, readersOf } from "@heygofer/core/channels";
import { hostNote, ROUTINE_RUN_ENTRY } from "@heygofer/core/threads";
import type { Database } from "@heygofer/ports";
import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import { AssistantEntry, type Harness, InboxDoc, LiveDoc, ToolResultEntry, UserEntry } from "@knightcode/durable";
import { lockLane, runningBeside, submissionsOf } from "../bots/lane.ts";
import { clearMarks, goOnAfterCard, markFromOthers, RUN_KEY, setChain } from "./turn-marks.ts";
import type { RunningBot } from "../runs/runner.ts";
import type { BotInput } from "../runs/wake.ts";

const context = BACKGROUND_CONTEXT;

const KEPT_NOTE =
	"The run before this one failed. The messages after this note were waiting for it. Answer them now, and only them, and do not start the failed request again.";

async function openInputs(harness: Harness): Promise<{ running: boolean; placed: string[]; queued: string[] }> {
	const { id } = await harness.root(context);
	const waiting = (await harness.snapshot(InboxDoc, id, context))?.items ?? [];
	const run = (await harness.snapshot(LiveDoc, id, context))?.run;
	const queued = waiting.flatMap((item) => (item.mode === "write" ? [] : [String(item.id)]));
	return { running: run !== undefined, placed: (run?.inputs ?? []).map(String), queued };
}

const WORDS: string[] = [UserEntry.kind, AssistantEntry.kind, ToolResultEntry.kind, ROUTINE_RUN_ENTRY];
const NOTES_PASSED_OVER = 50;

async function lastWords(harness: Harness): Promise<number | undefined> {
	const root = await harness.root(context);
	const { items } = await root.entries({ order: "descending" }, NOTES_PASSED_OVER, undefined, context);
	const last = items.find((entry) => WORDS.includes(entry.kind)) ?? items[0];
	return last && Number(last.id);
}

function speakers(input: Extract<BotInput, { content: unknown }>): readonly OutsideSource[] | undefined {
	if (input.routine) return input.routine.outside;
	return input.outside ? [input.outside] : input.outside === null ? [] : undefined;
}

export async function noteWhoSpeaks(
	database: Database,
	{ accountId, botId, harness }: RunningBot,
	input: Extract<BotInput, { content: unknown }>,
): Promise<void> {
	const sources = speakers(input);
	const { running, queued } = await openInputs(harness);
	const idle = !running && queued.length === 0;
	const until = idle ? await lastWords(harness) : undefined;
	await database.account(accountId, async (sql) => {
		await lockLane(sql, botId);
		const asked = input.afterCard ? await readCardTurn(sql, botId, input.afterCard) : undefined;
		const begins = idle && (sources !== undefined || asked !== undefined);
		if (begins && !(await runningBeside(sql, botId))) await clearMarks(sql, accountId, botId, until);
		for (const source of sources ?? []) await markFromOthers(sql, accountId, botId, source);
		if (input.afterCard && asked) await goOnAfterCard(sql, accountId, botId, input.afterCard);
		for (const card of (input.answers ?? []).toSorted()) await goOnAfterCard(sql, accountId, botId, card);
		if (input.carries) await markOutside(sql, accountId, botId, RUN_KEY, input.carries);
		if (input.chain) await setChain(sql, accountId, botId, input.chain);
		else if (begins || input.spoke) await setChain(sql, accountId, botId, asked?.chain);
	});
}

async function answerKept(harness: Harness, first: string): Promise<void> {
	const root = await harness.root(context);
	await root.submit(
		{
			type: "write",
			requestId: `kept:${first}`,
			entry: {
				kind: "kept-messages",
				model: [{ role: "user", content: hostNote(KEPT_NOTE), timestamp: Date.now() }],
			},
		},
		context,
	);
}

export async function waitsForOtherChat(
	database: Database,
	{ accountId, botId, harness }: RunningBot,
	input: Extract<BotInput, { content: unknown }>,
	behind: boolean,
): Promise<boolean> {
	const { running, placed, queued } = await openInputs(harness);
	const [firstQueued] = queued;
	if (!running && firstQueued === undefined) return false;
	const { reader, open } = await database.account(accountId, async (sql) => ({
		reader: await readerOfInput(sql, botId, input.requestId, input.afterCard),
		open: await readersOf(sql, botId, [...placed, ...queued]),
	}));
	if (open.every((other) => other === reader) && !(running && behind && reader !== "owner")) return false;
	if ((await submissionsOf(harness, [input.requestId])).size > 0) return false;
	if (!running && firstQueued !== undefined) await answerKept(harness, firstQueued);
	return true;
}
