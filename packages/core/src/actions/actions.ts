import { jsonbText } from "@heygofer/protocol";
import type { Database, Sql } from "@heygofer/ports";

export interface ActionIntent {
	tool: string;
	title: string;
	target?: string;
	args: unknown;
	spend?: { merchant: string; amount: number; currency: string; item: string };
	change?: { before: string; after: string };
}

export type ActionState = "pending" | "sent" | "confirmed" | "unknown" | "failed";

export interface ActionRecord {
	id: string;
	botId: string;
	intent: ActionIntent;
	approvalId?: string;
	state: ActionState;
	attempts: number;
	error?: string;
}

export type DeliveryResult = { ok: true; confirmed?: boolean } | { ok: false; error: string; retryable?: boolean };

export type WriteAdapter = {
	id: string;
	kind: "idempotent" | "reconcilable" | "neither";
	send(action: ActionRecord): Promise<DeliveryResult>;
	answersCall?: true;
	tellsDone?: true;
	check?(action: ActionRecord): Promise<"done" | "not_done" | "unknown">;
};

type Row = {
	id: string;
	bot_id: string;
	intent: ActionIntent;
	approval_id: string | null;
	state: ActionState;
	attempts: number;
	error: string | null;
	sending_until: string | null;
};

const SENDING_MS = 3 * 60_000;
const SEND_MAX_MS = 20 * 60_000;
const SENDS_MAX = 10;

const toRecord = (row: Row): ActionRecord => ({
	id: row.id,
	botId: row.bot_id,
	intent: row.intent,
	...(row.approval_id ? { approvalId: row.approval_id } : {}),
	state: row.state,
	attempts: row.attempts,
	...(row.error ? { error: row.error } : {}),
});

export async function recordAction(
	sql: Sql,
	accountId: string,
	botId: string,
	intent: ActionIntent,
	options: { id?: string; approvalId?: string } = {},
): Promise<ActionRecord> {
	const id = options.id ?? `act_${crypto.randomUUID()}`;
	await sql.query(
		"INSERT INTO actions (id, account_id, bot_id, intent, approval_id, state, created_at) VALUES ($1, $2, $3, $4, $5, 'pending', $6) ON CONFLICT (id) DO NOTHING",
		[id, accountId, botId, jsonbText(intent), options.approvalId ?? null, Date.now()],
	);
	return (await getAction(sql, id))!;
}

export async function getAction(sql: Sql, id: string): Promise<ActionRecord | undefined> {
	const { rows } = await sql.query<Row>("SELECT * FROM actions WHERE id = $1", [id]);
	return rows[0] && toRecord(rows[0]);
}

export async function isApproved(sql: Sql, id: string): Promise<boolean> {
	const { rows } = await sql.query<{ approved: boolean }>(
		"SELECT approved_at IS NOT NULL AS approved FROM actions WHERE id = $1",
		[id],
	);
	return rows[0]?.approved === true;
}

export async function markApproved(sql: Sql, id: string, allowedBy?: string): Promise<void> {
	await sql.query(
		"UPDATE actions SET approved_at = $1, allowed_by = COALESCE($3, allowed_by) WHERE id = $2 AND approved_at IS NULL",
		[Date.now(), id, allowedBy?.slice(0, 400) ?? null],
	);
}

export async function approvedSince(sql: Sql, botId: string, tool: string, since: number): Promise<number> {
	const { rows } = await sql.query<{ n: string }>(
		"SELECT COUNT(*) AS n FROM actions WHERE bot_id = $1 AND intent->>'tool' = $2 AND approved_at >= $3",
		[botId, tool, since],
	);
	return Number(rows[0]?.n ?? 0);
}

export async function giveUp(sql: Sql, id: string, error?: string): Promise<ActionRecord | undefined> {
	const { rows } = await sql.query<Row>(
		`UPDATE actions SET state = CASE state WHEN 'pending' THEN 'failed' ELSE 'unknown' END, sending_until = NULL,
			error = 'No attempt to send it worked for a day: ' || COALESCE($2::text, error, 'the last send never ended')
			WHERE id = $1 AND approved_at IS NOT NULL AND state IN ('pending', 'unknown') AND (sending_until IS NULL OR sending_until <= $3) RETURNING *`,
		[id, error ?? null, Date.now()],
	);
	return rows[0] && toRecord(rows[0]);
}

export class OutcomeUnknown extends Error {}

export const STOPPED_UNSENT = "The run was stopped or interrupted, so this was not sent to the app.";

export async function dispatch(
	database: Database,
	accountId: string,
	actionId: string,
	adapter: WriteAdapter,
	tell?: (sql: Sql, ended: ActionRecord, afterCutOff?: boolean) => Promise<void>,
): Promise<ActionState> {
	const inAccount = <T>(work: (sql: Sql) => Promise<T>) => database.account(accountId, work);
	const row = (await inAccount((sql) => sql.query<Row>("SELECT * FROM actions WHERE id = $1", [actionId]))).rows[0];
	if (!row) return "failed";
	const current = toRecord(row);
	if (row.sending_until !== null && Number(row.sending_until) > Date.now()) return "pending";
	if (current.state === "sent" || current.state === "confirmed" || current.state === "failed") return current.state;
	const end = (state: ActionState, attempts: number, error?: string) =>
		inAccount(async (sql): Promise<ActionState> => {
			const held = await sql.query<Pick<Row, "sending_until">>(
				"SELECT sending_until FROM actions WHERE id = $1 AND state = 'unknown' AND attempts = $2 FOR UPDATE",
				[actionId, attempts],
			);
			if (!held.rows[0]) return "pending";
			const cutOff = held.rows[0].sending_until === null;
			const ended = cutOff && state === "pending" ? "failed" : state;
			const { rows } = await sql.query<Row>(
				"UPDATE actions SET state = $1, error = $2, sending_until = NULL WHERE id = $3 RETURNING *",
				[ended, error ?? null, actionId],
			);
			if (ended !== "pending" && (ended !== "unknown" || (adapter.kind === "neither" && !cutOff)))
				await tell?.(sql, toRecord(rows[0]!), cutOff);
			return ended;
		});
	if (current.state === "unknown") {
		if (adapter.kind === "neither") {
			if (row.sending_until === null) return "unknown";
			return inAccount(async (sql) => {
				const cutOff = await sql.query<Row>(
					"UPDATE actions SET sending_until = NULL WHERE id = $1 AND state = 'unknown' AND sending_until <= $2 RETURNING *",
					[actionId, Date.now()],
				);
				if (!cutOff.rows[0]) return "pending";
				await tell?.(sql, toRecord(cutOff.rows[0]));
				return "unknown";
			});
		}
		if (adapter.kind === "reconcilable") {
			const found = adapter.check ? await adapter.check(current).catch(() => "unknown" as const) : "unknown";
			if (found === "done") return end("confirmed", current.attempts);
			if (found === "unknown") return "unknown";
		}
	}
	const attempts = current.attempts + 1;
	const claimedAt = Date.now();
	const claimed = await inAccount((sql) =>
		sql.query(
			"UPDATE actions SET state = 'unknown', error = NULL, attempts = $4, sending_until = $5 WHERE id = $1 AND state = $2 AND attempts = $3 AND (sending_until IS NULL OR sending_until <= $6)",
			[actionId, current.state, current.attempts, attempts, claimedAt + SENDING_MS, claimedAt],
		),
	);
	if (!claimed.rowCount) return "pending";
	const last = attempts >= SENDS_MAX;
	const holding = setInterval(() => {
		if (Date.now() - claimedAt > SEND_MAX_MS) return clearInterval(holding);
		void inAccount((sql) =>
			sql.query(
				"UPDATE actions SET sending_until = $1 WHERE id = $2 AND state = 'unknown' AND attempts = $3 AND sending_until IS NOT NULL",
				[Date.now() + SENDING_MS, actionId, attempts],
			),
		).catch((error: unknown) => console.error(`action ${actionId}: its claim was not renewed`, error));
	}, SENDING_MS / 6);
	let result: DeliveryResult;
	try {
		result = await adapter.send({ ...current, state: "unknown", attempts });
	} catch (error) {
		return await end(
			last && adapter.kind === "idempotent" ? "failed" : "unknown",
			attempts,
			error instanceof Error ? error.message : String(error),
		);
	} finally {
		clearInterval(holding);
	}
	if (result.ok) return end(result.confirmed ? "confirmed" : "sent", attempts);
	const again = adapter.kind === "neither" ? result.retryable === true : result.retryable !== false;
	return end(again && !last ? "pending" : "failed", attempts, result.error);
}

export async function deliverWithRetries(
	database: Database,
	accountId: string,
	actionId: string,
	adapter: WriteAdapter,
	attempts = 3,
): Promise<ActionState> {
	let state: ActionState = "pending";
	for (let attempt = 0; attempt < attempts; attempt++) {
		state = await dispatch(database, accountId, actionId, adapter);
		if (state !== "pending") return state;
	}
	return state;
}
