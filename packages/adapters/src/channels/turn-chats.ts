import { clearOutside, type OutsideSource } from "@heygofer/core/approvals";
import { type ChannelLink, readerOfInput, readersOf, waitingChats } from "@heygofer/core/channels";
import { hostNote } from "@heygofer/core/threads";
import type { Database } from "@heygofer/ports";
import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import { type Harness, InboxDoc, LiveDoc } from "@knightcode/durable";
import { markFromOthers, OTHERS_KEY, RUN_KEY } from "../bots/actions.ts";
import { COMPUTER_ALLOWED_KEY } from "../bots/bot-computer.ts";
import { laneBusy, submissionsOf } from "../bots/lane.ts";
import type { RunningBot } from "../runs/runner.ts";
import type { BotInput } from "../runs/wake.ts";

const context = BACKGROUND_CONTEXT;

const KEPT_NOTE =
	"The run before this one failed while the messages above were waiting for it. Answer them now, and only them.";

async function openInputs(harness: Harness): Promise<{ running: boolean; placed: string[]; queued: string[] }> {
	const { id } = await harness.root(context);
	const waiting = (await harness.snapshot(InboxDoc, id, context))?.items ?? [];
	const run = (await harness.snapshot(LiveDoc, id, context))?.run;
	const queued = waiting.flatMap((item) => (item.mode === "write" ? [] : [String(item.id)]));
	return { running: run !== undefined, placed: (run?.inputs ?? []).map(String), queued };
}

export async function noteWhoSpeaks(
	database: Database,
	{ accountId, botId, harness }: RunningBot,
	outside: OutsideSource | null,
): Promise<void> {
	const { running } = await openInputs(harness);
	await database.account(accountId, async (sql) => {
		if (outside) await markFromOthers(sql, accountId, botId, outside);
		else if (!running && !(await laneBusy(sql, botId)))
			await clearOutside(sql, botId, [RUN_KEY, OTHERS_KEY, COMPUTER_ALLOWED_KEY]);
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

export async function chatsOfTurn(
	database: Database,
	{ accountId, botId, harness }: RunningBot,
): Promise<ChannelLink[]> {
	const { placed } = await openInputs(harness);
	return placed.length === 0 ? [] : database.account(accountId, (sql) => waitingChats(sql, botId, placed));
}
