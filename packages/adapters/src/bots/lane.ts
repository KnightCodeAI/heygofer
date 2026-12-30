import { AsyncLocalStorage } from "node:async_hooks";
import { meta, setMeta } from "@heygofer/core/bots";
import { addHostEntry, isQuiet, UNREAD_EVENT } from "@heygofer/core/threads";
import { publish, topics } from "@heygofer/db";
import { type Grant, storedText } from "@heygofer/protocol";
import type { RoutineRunHere } from "@heygofer/core/routines";
import type { Database, Sql } from "@heygofer/ports";
import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import type { ConversationId, Harness, SubmissionRecord, ToolRegistration } from "@knightcode/durable";
import type { RunningBot } from "../runs/runner.ts";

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
		calling.run({ conversation: String(api.conversationId), stopped: context.abortSignal }, () =>
			tool.execute(args, api, context),
		),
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

export const MODEL_FAILURES: ReadonlySet<string> = new Set(["model_error", "no_model"]);

type RoutineLimits = Grant & { tellOnly?: boolean };

export interface RunLimits {
	grant: RoutineLimits | null;
	at: number;
}

const NOTHING: Grant = { actions: [], targets: [], limits: {} };

const onlyTells = (at: number): RunLimits => ({ grant: { ...NOTHING, tellOnly: true }, at });

const UNUSED_MS = 7 * 24 * 60 * 60_000;

const FAILED_RUN = "failed_run:";

export async function keepLimits(
	sql: Sql,
	accountId: string,
	botId: string,
	requestId: string,
	{ grant, at: since }: RunLimits,
): Promise<void> {
	const now = Date.now();
	await sql.query(
		"DELETE FROM run_inputs WHERE bot_id = $1 AND submission_id IS NULL AND at < $2 AND request_id <> $3",
		[botId, now - UNUSED_MS, requestId],
	);
	const added = await sql.query(
		"INSERT INTO run_inputs (request_id, account_id, bot_id, submission_id, grant_json, at) VALUES ($1, $2, $3, NULL, $4, $5) ON CONFLICT (request_id) DO NOTHING",
		[requestId, accountId, botId, grant ? JSON.stringify({ ...grant, since }) : null, now],
	);
	if (added.rowCount) return;
	const kept = await sql.query("UPDATE run_inputs SET at = $3 WHERE request_id = $1 AND bot_id = $2", [
		requestId,
		botId,
		now,
	]);
	if (!kept.rowCount && grant)
		throw new Error(`bot ${botId}: the limits of ${requestId} were not kept, because another bot has that id`);
}

export const inputLimits = (
	database: Database,
	{ accountId, botId }: RunningBot,
	input: { requestId: string; grant?: Grant },
): Promise<void> =>
	database.account(accountId, (sql) =>
		keepLimits(sql, accountId, botId, input.requestId, { grant: input.grant ?? null, at: Date.now() }),
	);

export const retryLimits = (
	database: Database,
	{ accountId, botId }: RunningBot,
	input: { requestId: string },
): Promise<void> =>
	database.account(accountId, (sql) => keepLimits(sql, accountId, botId, input.requestId, onlyTells(Date.now())));

export const limitsAdmitted = (sql: Sql, botId: string, requestId: string, submissionId: string) =>
	sql.query("UPDATE run_inputs SET submission_id = $1 WHERE request_id = $2 AND bot_id = $3", [
		submissionId,
		requestId,
		botId,
	]);

function together(runs: readonly RunLimits[]): RunLimits | undefined {
	const telling = runs.find((run) => run.grant?.tellOnly);
	if (telling && runs.length > 1) return onlyTells(telling.at);
	return runs.find((run) => run.grant === null) ?? runs[0];
}

export async function runGrant(
	database: Database,
	harness: Harness,
	accountId: string,
	botId: string,
): Promise<{ grant: Grant; since: number; tellOnly?: boolean } | undefined> {
	const beside = await database.account(accountId, (sql) => runningBeside(sql, botId));
	if (beside?.conversationId !== undefined && (await callingLane(harness)) === beside.conversationId) {
		const grant = beside.grant ?? (await storedGrant(database, accountId, beside.requestId));
		return grantOf(grant ?? { ...NOTHING, tellOnly: true }, beside.startedAt ?? Date.now());
	}
	const placed = (await placedRunInputs(database, harness, accountId, botId)).filter(
		(row) => row.request_id !== beside?.requestId,
	);
	const limits = together(placed.map(limitsOf));
	return limits?.grant ? grantOf(limits.grant, limits.at) : undefined;
}

const storedGrant = (database: Database, accountId: string, requestId: string) =>
	database.account(accountId, async (sql) => {
		const { rows } = await sql.query<Pick<RunInputRow, "grant_json" | "at">>(
			"SELECT grant_json, at FROM run_inputs WHERE request_id = $1",
			[requestId],
		);
		return rows[0] && limitsOf(rows[0]).grant;
	});

const grantOf = ({ tellOnly, ...grant }: RoutineLimits, since: number) => ({
	grant,
	since,
	...(tellOnly ? { tellOnly: true } : {}),
});

export interface RunInputSettled {
	entry?: string;
	answer?: string;
}

interface RunInputRow {
	request_id: string;
	submission_id: string | null;
	grant_json: (RoutineLimits & { since?: number }) | null;
	at: string;
}

function limitsOf(row: Pick<RunInputRow, "grant_json" | "at">): RunLimits {
	if (!row.grant_json) return { grant: null, at: Number(row.at) };
	const { since, ...grant } = row.grant_json;
	return { grant, at: since ?? Number(row.at) };
}

async function submissionsOf(harness: Harness, requestIds: readonly string[]): Promise<Map<string, string>> {
	if (requestIds.length === 0) return new Map();
	const { id } = await harness.root(BACKGROUND_CONTEXT);
	return harness.commit(async (tx) => {
		const found = new Map<string, string>();
		for (const requestId of requestIds) {
			const submission = await tx.submissionByRequest(id, requestId);
			if (submission) found.set(requestId, String(submission.id));
		}
		return found;
	}, BACKGROUND_CONTEXT);
}

export async function placedRunInputs(
	database: Database,
	harness: Harness,
	accountId: string,
	botId: string,
): Promise<RunInputRow[]> {
	const { rows } = await database.account(accountId, (sql) =>
		sql.query<RunInputRow>(
			"SELECT request_id, submission_id, grant_json, at FROM run_inputs WHERE bot_id = $1 ORDER BY at",
			[botId],
		),
	);
	const unrecorded = await submissionsOf(
		harness,
		rows.filter((row) => !row.submission_id).map((row) => row.request_id),
	);
	const placed: typeof rows = [];
	for (const row of rows) {
		const submissionId = row.submission_id ?? unrecorded.get(row.request_id);
		if (!submissionId) continue;
		const submission = await harness.submission(submissionId as never, BACKGROUND_CONTEXT);
		const record = submission ? await submission.status(BACKGROUND_CONTEXT) : undefined;
		const status = record?.status ?? "done";
		if (status === "done" || status === "unanswered") {
			const settled: RunInputSettled = {
				...(record && "entry" in record && record.entry !== undefined ? { entry: String(record.entry) } : {}),
				...(record?.status === "done" ? { answer: String(record.answer) } : {}),
			};
			await database.account(accountId, async (sql) => {
				await sql.query("DELETE FROM run_inputs WHERE request_id = $1", [row.request_id]);
				if (record?.status === "unanswered" && MODEL_FAILURES.has(record.reason))
					await setMeta(sql, accountId, botId, `${FAILED_RUN}${submissionId}`, JSON.stringify(limitsOf(row)));
				await publish(sql, { topic: topics.runInput(row.request_id), detail: JSON.stringify(settled) });
			});
		} else if (status === "placed") placed.push(row);
	}
	return placed;
}

export async function failedRunLimits(
	database: Database,
	{ accountId, botId, harness }: RunningBot,
	inputs: readonly unknown[],
): Promise<RunLimits> {
	await placedRunInputs(database, harness, accountId, botId);
	const { rows } = await database.account(accountId, (sql) =>
		sql.query<{ key: string; value: string }>(
			"SELECT key, value FROM bot_meta WHERE bot_id = $1 AND starts_with(key, $2)",
			[botId, FAILED_RUN],
		),
	);
	const kept = new Map(rows.map((row) => [row.key.slice(FAILED_RUN.length), JSON.parse(row.value) as RunLimits]));
	const now = Date.now();
	return together(inputs.map((id) => kept.get(String(id)) ?? onlyTells(now))) ?? onlyTells(now);
}

export const forgetFailedRuns = (sql: Sql, botId: string) =>
	sql.query("DELETE FROM bot_meta WHERE bot_id = $1 AND starts_with(key, $2)", [botId, FAILED_RUN]);
