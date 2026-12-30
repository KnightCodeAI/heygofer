import { AsyncLocalStorage } from "node:async_hooks";
import { meta } from "@heygofer/core/bots";
import type { Grant } from "@heygofer/protocol";
import type { Sql } from "@heygofer/ports";
import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import type { ConversationId, Harness, ToolRegistration } from "@knightcode/durable";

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

const calling = new AsyncLocalStorage<{ conversation: string; stopped: AbortSignal | undefined }>();

export const callingRunStopped = (): AbortSignal | undefined => calling.getStore()?.stopped;

export async function callingLane(harness: Harness): Promise<string | undefined> {
	const conversation = calling.getStore()?.conversation;
	if (conversation === undefined) return undefined;
	return harness.commit(async (tx) => {
		let id = Number(conversation) as ConversationId;
		for (;;) {
			const owner = (await tx.conversation(id))?.owner;
			if (!owner) return String(id);
			id = owner.conversationId;
		}
	}, BACKGROUND_CONTEXT);
}

export const inItsConversation = (tool: ToolRegistration): ToolRegistration => ({
	...tool,
	execute: (args, api, context) =>
		calling.run({ conversation: String(api.conversationId), stopped: context.abortSignal }, () =>
			tool.execute(args, api, context),
		),
});

export async function laneBusy(sql: Sql, botId: string): Promise<boolean> {
	return (await meta(sql, botId, "status")) === "working" || Boolean(await meta(sql, botId, ALONGSIDE));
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
