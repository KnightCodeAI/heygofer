import { clearOutside, type OutsideSource } from "@heygofer/core/approvals";
import { readerOfInput, readersOf } from "@heygofer/core/channels";
import { hostNote } from "@heygofer/core/threads";
import type { Database } from "@heygofer/ports";
import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import { type Harness, InboxDoc, LiveDoc } from "@knightcode/durable";
import { markFromOthers, OTHERS_KEY, RUN_KEY } from "../bots/actions.ts";
import { COMPUTER_ALLOWED_KEY } from "../bots/bot-computer.ts";
import { runningBeside, submissionsOf } from "../bots/lane.ts";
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

export async function noteWhoSpeaks(
	database: Database,
	{ accountId, botId, harness }: RunningBot,
	sources: readonly OutsideSource[],
): Promise<void> {
	const { running, queued } = await openInputs(harness);
	await database.account(accountId, async (sql) => {
		if (!running && queued.length === 0 && !(await runningBeside(sql, botId)))
			await clearOutside(sql, botId, [RUN_KEY, OTHERS_KEY, COMPUTER_ALLOWED_KEY]);
		for (const source of sources) await markFromOthers(sql, accountId, botId, source);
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
