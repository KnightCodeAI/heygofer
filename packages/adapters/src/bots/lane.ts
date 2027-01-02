import { AsyncLocalStorage } from "node:async_hooks";
import { meta, setMeta } from "@heygofer/core/bots";
import { type RoutineRunHere, type RoutineRunSpec, RoutineStore } from "@heygofer/core/routines";
import { addHostEntry, isQuiet, UNREAD_EVENT } from "@heygofer/core/threads";
import { publish, topics } from "@heygofer/db";
import { type Grant, jsonbText, storedText } from "@heygofer/protocol";
import type { Database, Sql } from "@heygofer/ports";
import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import {
	type ConversationId,
	type Harness,
	LiveDoc,
	type SubmissionRecord,
	type ToolRegistration,
} from "@knightcode/durable";
import type { RunningBot } from "../runs/runner.ts";
import { type BotInput, lastInputNoted } from "../runs/wake.ts";

export const ALONGSIDE = "alongside_routine";

export type RunningBeside = {
	requestId: string;
	routineId: string;
	name: string;
	grant?: Grant & { tellOnly?: boolean };
	test?: boolean;
	startedAt?: number;
	submissionId?: number;
	conversationId?: string;
};

export const runningBeside = async (sql: Sql, botId: string): Promise<RunningBeside | undefined> =>
	(JSON.parse((await meta(sql, botId, ALONGSIDE)) || "null") as RunningBeside | null) ?? undefined;

const calling = new AsyncLocalStorage<{
	conversation: string;
	stopped: AbortSignal | undefined;
	atReturn: (() => Promise<void>)[];
}>();

export const callingRunStopped = (): AbortSignal | undefined => calling.getStore()?.stopped;

export const atToolReturn = (check: () => Promise<void>): void => void calling.getStore()?.atReturn.push(check);

export async function callingLane(harness: Harness): Promise<string | undefined> {
	const conversation = calling.getStore()?.conversation;
	if (conversation === undefined) return undefined;
	await lastInputNoted(harness);
	return laneOf(harness, conversation);
}

export const laneOf = (harness: Harness, conversationId: string): Promise<string> =>
	harness.commit(async (tx) => {
		let id = Number(conversationId) as ConversationId;
		for (;;) {
			const owner = (await tx.conversation(id))?.owner;
			if (!owner) return String(id);
			id = owner.conversationId;
		}
	}, BACKGROUND_CONTEXT);

export async function askingTurn(harness: Harness | undefined): Promise<string[]> {
	if (!harness) return [];
	const { id } = await harness.root(BACKGROUND_CONTEXT);
	return (await callingLane(harness)) === String(id) ? turnInputs(harness) : [];
}

export async function turnInputs(harness: Harness): Promise<string[]> {
	const { id } = await harness.root(BACKGROUND_CONTEXT);
	return ((await harness.snapshot(LiveDoc, id, BACKGROUND_CONTEXT))?.run?.inputs ?? []).map(String);
}

export async function routineRunIn(
	database: Database,
	harness: Harness | undefined,
	accountId: string,
	botId: string,
	conversationId: string,
): Promise<RoutineRunHere | undefined> {
	if (harness) await lastInputNoted(harness);
	const { beside, pending } = await database.account(accountId, async (sql) => ({
		beside: await runningBeside(sql, botId),
		pending: await pendingRoutine(sql, botId),
	}));
	if (beside?.conversationId === conversationId)
		return { requestId: beside.requestId, routineId: beside.routineId, test: beside.test === true, lane: "alongside" };
	if (!pending?.submission) return undefined;
	if (harness) {
		if (conversationId !== String((await harness.root(BACKGROUND_CONTEXT)).id)) return undefined;
		const turn = await turnInputs(harness);
		const record = turn.length > 0 ? await routineRecord(harness, pending) : undefined;
		if (record && !turn.includes(String(record.id))) return undefined;
	}
	const { requestId, routineId } = pending;
	return { requestId, routineId, test: pending.run?.test === true, lane: "chat" };
}

export async function callingRoutine(
	database: Database,
	harness: Harness,
	accountId: string,
	botId: string,
): Promise<RoutineRunHere | undefined> {
	const lane = await callingLane(harness);
	return lane === undefined ? undefined : routineRunIn(database, harness, accountId, botId, lane);
}

export const inItsConversation = (tool: ToolRegistration): ToolRegistration => ({
	...tool,
	execute: (args, api, context) => {
		const atReturn: (() => Promise<void>)[] = [];
		const call = { conversation: String(api.conversationId), stopped: context.abortSignal, atReturn };
		return calling.run(call, async () => {
			try {
				return await tool.execute(args, api, context);
			} finally {
				for (const check of atReturn)
					await check().catch((error: unknown) => console.error(`${tool.name}: a lost answer was not told`, error));
			}
		});
	},
});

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

export async function answersOwner(
	harness: Harness,
	record: SubmissionRecord,
	{ typed = [], carriedOn }: Pick<PendingRoutine, "typed" | "carriedOn">,
): Promise<boolean> {
	if (record.status !== "done" || !("answer" in record)) return false;
	for (const id of typed) {
		const joined = await (await harness.submission(id as never, BACKGROUND_CONTEXT))?.status(BACKGROUND_CONTEXT);
		if (joined?.status === "done" && "answer" in joined && joined.answer === record.answer) return true;
		if (carriedOn && joined?.status === "unanswered" && MODEL_FAILURES.has(joined.reason)) return true;
	}
	return false;
}

export const lockSettling = (sql: Sql, requestId: string) =>
	sql.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`settle:${requestId}`]);

export async function tellUnread(
	sql: Sql,
	accountId: string,
	botId: string,
	run: { requestId: string; name: string },
	reason: string,
): Promise<string> {
	const text = `Routine "${run.name}" ${reason.charAt(0).toLowerCase()}${reason.slice(1)}`;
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

export const STOPPED_FAILURE = "failure_stopped";

export async function keepStopped(database: Database, { accountId, botId, harness }: RunningBot): Promise<void> {
	const { id } = await harness.root(BACKGROUND_CONTEXT);
	const failure = (await harness.snapshot(LiveDoc, id, BACKGROUND_CONTEXT))?.runFailure;
	if (failure && MODEL_FAILURES.has(failure.reason))
		await database.account(accountId, (sql) => setMeta(sql, accountId, botId, STOPPED_FAILURE, String(failure.taskId)));
}

type RoutineLimits = Grant & { tellOnly?: boolean; unsure?: boolean };

export interface RunLimits {
	grant: RoutineLimits | null;
	at: number;
}

const NOTHING: Grant = { actions: [], targets: [], limits: {} };

const UNSURE: RoutineLimits = { ...NOTHING, tellOnly: true, unsure: true };

export const notFound = (at: number): RunLimits => ({ grant: UNSURE, at });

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
		[requestId, accountId, botId, grant ? jsonbText({ ...grant, since }) : null, now],
	);
	if (added.rowCount) return;
	const kept = await sql.query("UPDATE run_inputs SET at = $3 WHERE request_id = $1 AND bot_id = $2", [
		requestId,
		botId,
		now,
	]);
	if (!kept.rowCount && grant)
		throw new LimitsNotKept(`bot ${botId}: the limits of ${requestId} were not kept, because another bot has that id`);
}

export class LimitsNotKept extends Error {}

export const limitsAdmitted = (sql: Sql, botId: string, requestId: string, submissionId: string) =>
	sql.query("UPDATE run_inputs SET submission_id = $1 WHERE request_id = $2 AND bot_id = $3", [
		submissionId,
		requestId,
		botId,
	]);

function together(runs: readonly RunLimits[]): RunLimits | undefined {
	const telling = runs.filter((run) => run.grant?.tellOnly);
	const known = telling.find((run) => !run.grant?.unsure);
	if (known && runs.length > 1) return { grant: { ...NOTHING, tellOnly: true }, at: known.at };
	if (telling[0]) return telling[0];
	return runs.find((run) => run.grant === null) ?? runs[0];
}

export async function runGrant(
	database: Database,
	harness: Harness,
	accountId: string,
	botId: string,
): Promise<{ grant: Grant; since: number; tellOnly?: boolean; unsure?: boolean } | undefined> {
	const beside = await database.account(accountId, (sql) => runningBeside(sql, botId));
	if (beside?.conversationId !== undefined && (await callingLane(harness)) === beside.conversationId) {
		const grant = beside.grant ?? (await storedGrant(database, accountId, botId, beside.requestId));
		return grantOf(grant ?? UNSURE, beside.startedAt ?? Date.now());
	}
	const placed = (await placedRunInputs(database, harness, accountId, botId)).filter(
		(row) => row.request_id !== beside?.requestId,
	);
	const limits = together(placed.map(limitsOf));
	return limits?.grant ? grantOf(limits.grant, limits.at) : undefined;
}

const storedGrant = (database: Database, accountId: string, botId: string, requestId: string) =>
	database.account(accountId, async (sql) => {
		const { rows } = await sql.query<Pick<RunInputRow, "grant_json" | "at">>(
			"SELECT grant_json, at FROM run_inputs WHERE request_id = $1 AND bot_id = $2",
			[requestId, botId],
		);
		return rows[0] && limitsOf(rows[0]).grant;
	});

const grantOf = ({ tellOnly, unsure, ...grant }: RoutineLimits, since: number) => ({
	grant,
	since,
	...(tellOnly ? { tellOnly: true } : {}),
	...(unsure ? { unsure: true } : {}),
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

export const ROUTINE_INPUT = "routine_input";

export type PendingRoutine = {
	requestId: string;
	submission?: string;
	carriedOn?: string;
	routineId: string;
	run: RoutineRunSpec;
	typed?: string[];
};

export const pendingRoutine = async (sql: Sql, botId: string): Promise<PendingRoutine | null> =>
	JSON.parse((await meta(sql, botId, ROUTINE_INPUT)) || "null") as PendingRoutine | null;

export async function withdrawRun(
	database: Database,
	{ accountId, botId, harness }: RunningBot,
	requestId: string,
	why: string | undefined,
	wanted: (store: RoutineStore) => Promise<boolean> = async () => true,
): Promise<"over" | "started" | "withdrawn" | "left"> {
	const placed = (await submissionsOf(harness, [requestId])).has(requestId);
	const found = await database.account(accountId, async (sql) => {
		await lockLane(sql, botId);
		const store = new RoutineStore(sql, accountId, botId);
		if (!(await wanted(store))) return "left";
		if ((await pendingRoutine(sql, botId))?.requestId === requestId) return "started";
		const beside = await runningBeside(sql, botId);
		const here = beside?.requestId === requestId ? beside : undefined;
		if (here?.submissionId !== undefined) return "started";
		const { rows } = await sql.query<{ input: string }>(
			"SELECT input FROM bot_inputs WHERE id = $1 AND bot_id = $2 FOR UPDATE",
			[requestId, botId],
		);
		if (!rows[0]) return "over";
		if (placed) return "started";
		const input = JSON.parse(rows[0].input) as BotInput;
		const routineId =
			input.kind === "alongside" ? input.routineId : "routine" in input ? input.routine?.routineId : undefined;
		await sql.query("DELETE FROM bot_inputs WHERE id = $1 AND bot_id = $2", [requestId, botId]);
		await store.noteStop(requestId, why);
		await store.markEnded(requestId, true);
		if (routineId) {
			await store.endRetry(routineId, requestId);
			const test =
				"routine" in input ? input.routine?.run?.test : input.kind === "alongside" && input.shown.source === "test";
			await store.withdrawRun(routineId, requestId, test === true);
		}
		if (here) await keepBeside(sql, accountId, botId, here, "");
		return { conversation: here?.conversationId };
	});
	if (typeof found === "string") return found;
	await endBeside(harness, found.conversation);
	return "withdrawn";
}

export async function endBeside(harness: Harness, conversation: string | undefined): Promise<void> {
	if (conversation !== undefined)
		await (await harness.conversation(Number(conversation) as never, BACKGROUND_CONTEXT))?.abort(BACKGROUND_CONTEXT);
}

export async function openRuns(sql: Sql, botId: string): Promise<ReadonlyMap<string, "queued" | "running">> {
	const { rows } = await sql.query<{ id: string }>("SELECT id FROM bot_inputs WHERE bot_id = $1", [botId]);
	const open = new Map<string, "queued" | "running">(rows.map((row) => [row.id, "queued"]));
	const inChat = await pendingRoutine(sql, botId);
	if (inChat) open.set(inChat.requestId, "running");
	const beside = await runningBeside(sql, botId);
	if (beside?.conversationId !== undefined) open.set(beside.requestId, "running");
	return open;
}

export async function routineRecord(harness: Harness, pending: PendingRoutine): Promise<SubmissionRecord | undefined> {
	const carried = pending.carriedOn
		? (await submissionsOf(harness, [pending.carriedOn])).get(pending.carriedOn)
		: undefined;
	const submission = await harness.submission((carried ?? pending.submission) as never, BACKGROUND_CONTEXT);
	return submission ? submission.status(BACKGROUND_CONTEXT) : undefined;
}

export async function failedRoutine(
	database: Database,
	{ accountId, botId, harness }: RunningBot,
	inputs: readonly unknown[],
): Promise<PendingRoutine | undefined> {
	const pending = await database.account(accountId, (sql) => pendingRoutine(sql, botId));
	const record = pending?.submission ? await routineRecord(harness, pending) : undefined;
	return pending && record && inputs.map(String).includes(String(record.id)) ? pending : undefined;
}

export async function submissionsOf(harness: Harness, requestIds: readonly string[]): Promise<Map<string, string>> {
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
				await sql.query("DELETE FROM run_inputs WHERE request_id = $1 AND bot_id = $2", [row.request_id, botId]);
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
	return together(inputs.map((id) => kept.get(String(id)) ?? notFound(now))) ?? notFound(now);
}

export const forgetFailedRuns = (sql: Sql, botId: string) =>
	sql.query("DELETE FROM bot_meta WHERE bot_id = $1 AND starts_with(key, $2)", [botId, FAILED_RUN]);
