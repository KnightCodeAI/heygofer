import { type ApiTask, storedText } from "@heygofer/protocol";
import type { Sql } from "@heygofer/ports";
import { randomToken } from "../auth/util.ts";
import type { ChannelOutbound } from "../channels/contract.ts";

export const API_TASK_TEXT_MAX = 20_000;
export const API_TASKS_PER_HOUR = 60;
const PROGRESS_KEPT = 20;

type Row = {
	id: string;
	bot_id: string;
	key_id: string;
	text: string;
	status: ApiTask["status"];
	reply: string | null;
	note: string | null;
	progress: string[];
	created_at: string;
	updated_at: string;
};

const COLUMNS = "id, bot_id, key_id, text, status, reply, note, progress, created_at, updated_at";

const entity = (row: Row): ApiTask => ({
	id: row.id,
	botId: row.bot_id,
	text: row.text,
	status: row.status,
	...(row.reply !== null ? { reply: row.reply } : {}),
	...(row.note !== null ? { note: row.note } : {}),
	progress: row.progress,
	createdAt: Number(row.created_at),
	updatedAt: Number(row.updated_at),
});

export async function createApiTask(
	sql: Sql,
	accountId: string,
	input: { botId: string; keyId: string; text: string },
	now = Date.now(),
): Promise<ApiTask> {
	const row: Row = {
		id: `work_${randomToken(12)}`,
		bot_id: input.botId,
		key_id: input.keyId,
		text: input.text.slice(0, API_TASK_TEXT_MAX),
		status: "queued",
		reply: null,
		note: null,
		progress: [],
		created_at: String(now),
		updated_at: String(now),
	};
	await sql.query(
		"INSERT INTO api_tasks (id, account_id, bot_id, key_id, text, status, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, 'queued', $6, $6)",
		[row.id, accountId, row.bot_id, row.key_id, row.text, now],
	);
	return entity(row);
}

export async function apiTasksLastHour(sql: Sql, keyId: string, now = Date.now()): Promise<number> {
	const { rows } = await sql.query<{ count: string }>(
		"SELECT count(*) AS count FROM api_tasks WHERE key_id = $1 AND created_at > $2",
		[keyId, now - 3_600_000],
	);
	return Number(rows[0]?.count ?? 0);
}

export async function readApiTask(sql: Sql, id: string, keyId?: string): Promise<ApiTask | undefined> {
	const { rows } = await sql.query<Row>(
		`SELECT ${COLUMNS} FROM api_tasks WHERE id = $1${keyId ? " AND key_id = $2" : ""}`,
		keyId ? [id, keyId] : [id],
	);
	return rows[0] ? entity(rows[0]) : undefined;
}

export async function listApiTasks(sql: Sql, options: { keyId?: string; limit?: number } = {}): Promise<ApiTask[]> {
	const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);
	const { rows } = await sql.query<Row>(
		`SELECT ${COLUMNS} FROM api_tasks${options.keyId ? " WHERE key_id = $2" : ""} ORDER BY created_at DESC LIMIT $1`,
		options.keyId ? [limit, options.keyId] : [limit],
	);
	return rows.map(entity);
}

export async function apiTaskHeard(sql: Sql, id: string, message: ChannelOutbound, now = Date.now()): Promise<boolean> {
	const purpose = message.purpose ?? "reply";
	const text = storedText(message.text);
	const finished = "status NOT IN ('done', 'failed')";
	const result =
		purpose === "progress"
			? await sql.query(
					`UPDATE api_tasks SET status = 'working', progress = (SELECT coalesce(jsonb_agg(line ORDER BY n), '[]'::jsonb) FROM (SELECT line, n FROM jsonb_array_elements(progress || to_jsonb($2::text)) WITH ORDINALITY AS p(line, n) ORDER BY n DESC LIMIT ${PROGRESS_KEPT}) recent), updated_at = $3 WHERE id = $1 AND ${finished}`,
					[id, text, now],
				)
			: purpose === "waiting"
				? await sql.query(
						`UPDATE api_tasks SET status = 'waiting', note = $2, updated_at = $3 WHERE id = $1 AND ${finished}`,
						[id, text, now],
					)
				: purpose === "refused"
					? await sql.query(
							`UPDATE api_tasks SET status = 'failed', note = $2, updated_at = $3 WHERE id = $1 AND ${finished}`,
							[id, text, now],
						)
					: await sql.query(
							`UPDATE api_tasks SET status = 'done', reply = $2, note = NULL, updated_at = $3 WHERE id = $1 AND ${finished}`,
							[id, text, now],
						);
	return (result.rowCount ?? 0) > 0;
}

export async function apiTaskStarted(sql: Sql, id: string, now = Date.now()): Promise<void> {
	await sql.query("UPDATE api_tasks SET status = 'working', updated_at = $2 WHERE id = $1 AND status = 'queued'", [
		id,
		now,
	]);
}
