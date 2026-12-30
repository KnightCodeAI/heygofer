import { AsyncLocalStorage } from "node:async_hooks";
import { meta } from "@heygofer/core/bots";
import { addHostEntry, isQuiet, UNREAD_EVENT } from "@heygofer/core/threads";
import { type Grant, storedText } from "@heygofer/protocol";
import type { RoutineRunHere } from "@heygofer/core/routines";
import type { Sql } from "@heygofer/ports";
import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import type { ConversationId, Harness, SubmissionRecord, ToolRegistration } from "@knightcode/durable";

export const ALONGSIDE = "alongside_routine";

export type RunningBeside = {
	requestId: string;
	routineId: string;
	name: string;
	grant?: Grant & { tellOnly?: boolean };
	startedAt?: number;
	submissionId?: number;
	conversationId?: string;
};

export const runningBeside = async (sql: Sql, botId: string): Promise<RunningBeside | undefined> =>
	(JSON.parse((await meta(sql, botId, ALONGSIDE)) || "null") as RunningBeside | null) ?? undefined;

const callingConversation = new AsyncLocalStorage<string>();

export async function callingLane(harness: Harness): Promise<string | undefined> {
	const calling = callingConversation.getStore();
	if (calling === undefined) return undefined;
	return harness.commit(async (tx) => {
		let id = Number(calling) as ConversationId;
		for (;;) {
			const owner = (await tx.conversation(id))?.owner;
			if (!owner) return String(id);
			id = owner.conversationId;
		}
	}, BACKGROUND_CONTEXT);
}

export async function routineRunIn(
	sql: Sql,
	botId: string,
	conversationId: string,
	chat: string | undefined,
): Promise<RoutineRunHere | undefined> {
	const beside = await runningBeside(sql, botId);
	if (beside?.conversationId === conversationId)
		return { requestId: beside.requestId, routineId: beside.routineId, test: false, lane: "alongside" };
	if (chat !== undefined && conversationId !== chat) return undefined;
	const pending = JSON.parse((await meta(sql, botId, "routine_input")) || "null") as {
		requestId: string;
		routineId: string;
		submission?: string;
		run?: { test?: boolean };
	} | null;
	if (!pending?.submission) return undefined;
	const { requestId, routineId } = pending;
	return { requestId, routineId, test: pending.run?.test === true, lane: "chat" };
}

export const inItsConversation = (tool: ToolRegistration): ToolRegistration => ({
	...tool,
	execute: (args, api, context) =>
		callingConversation.run(String(api.conversationId), () => tool.execute(args, api, context)),
});

export async function laneBusy(sql: Sql, botId: string): Promise<boolean> {
	return (await meta(sql, botId, "status")) === "working" || Boolean(await meta(sql, botId, ALONGSIDE));
}

export async function answerText(harness: Harness, ended: SubmissionRecord): Promise<string> {
	if (ended.status !== "done" || (ended.type !== "input" && ended.type !== "continue")) return "";
	const conversation = await harness.conversation(ended.conversationId as never, BACKGROUND_CONTEXT);
	const only = { minEntryId: ended.answer, maxEntryId: ended.answer };
	const answer = (await conversation?.entries(only, 1, undefined, BACKGROUND_CONTEXT))?.items[0];
	const message = answer?.model?.[0] as { content?: { type: string; text?: string }[] } | undefined;
	const text = storedText(
		(message?.content ?? [])
			.filter((block) => block.type === "text")
			.map((block) => block.text)
			.join(""),
	).trim();
	return isQuiet(text) ? "" : text;
}

export const lockSettling = (sql: Sql, requestId: string) =>
	sql.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`settle:${requestId}`]);

export async function tellUnread(
	sql: Sql,
	accountId: string,
	botId: string,
	run: { requestId: string; name: string },
	unread: string,
): Promise<string> {
	const text = `Routine "${run.name}" could not check everything. ${unread}`;
	await addHostEntry(sql, accountId, botId, {
		kind: "event",
		id: `${UNREAD_EVENT}${run.requestId}`,
		text,
		createdAt: Date.now(),
	});
	return text;
}

export const lockLane = (sql: Sql, botId: string) =>
	sql.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`lane:${botId}`]);

export async function keepBeside(
	sql: Sql,
	accountId: string,
	botId: string,
	run: Pick<RunningBeside, "requestId">,
	value: string,
): Promise<boolean> {
	const { rowCount } = await sql.query(
		"INSERT INTO bot_meta (account_id, bot_id, key, value) VALUES ($1, $2, $3, $4) ON CONFLICT (bot_id, key) DO UPDATE SET value = excluded.value WHERE COALESCE(NULLIF(bot_meta.value, '')::jsonb->>'requestId', $5) = $5",
		[accountId, botId, ALONGSIDE, value, run.requestId],
	);
	return rowCount === 1;
}

export async function claimBeside(
	sql: Sql,
	accountId: string,
	botId: string,
	run: Pick<RunningBeside, "requestId" | "routineId" | "name">,
): Promise<boolean> {
	const { rowCount } = await sql.query(
		"INSERT INTO bot_meta (account_id, bot_id, key, value) VALUES ($1, $2, $3, $4) ON CONFLICT (bot_id, key) DO UPDATE SET value = excluded.value WHERE bot_meta.value = ''",
		[accountId, botId, ALONGSIDE, JSON.stringify(run)],
	);
	return rowCount === 1;
}
