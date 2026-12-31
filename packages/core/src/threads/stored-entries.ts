import { type EntryRecord, ROOT_CONVERSATION_ID } from "@knightcode/durable";
import type { Sql } from "@heygofer/ports";

const FROM = "FROM durable_entries WHERE storage_key = 'bot:' || $1 AND conversation_id = $2";

export async function entriesBefore(sql: Sql, botId: string, before: number, limit: number): Promise<EntryRecord[]> {
	const { rows } = await sql.query<{ record: string }>(`SELECT record ${FROM} AND id < $3 ORDER BY id DESC LIMIT $4`, [
		botId,
		ROOT_CONVERSATION_ID,
		before,
		limit,
	]);
	return rows.map((row) => JSON.parse(row.record) as EntryRecord).reverse();
}

export async function entriesFrom(sql: Sql, botId: string, from: number, limit: number): Promise<EntryRecord[]> {
	const { rows } = await sql.query<{ record: string }>(`SELECT record ${FROM} AND id >= $3 ORDER BY id LIMIT $4`, [
		botId,
		ROOT_CONVERSATION_ID,
		from,
		limit,
	]);
	return rows.map((row) => JSON.parse(row.record) as EntryRecord);
}

export async function entriesAround(
	sql: Sql,
	botId: string,
	ids: readonly number[],
	before: number,
	after: number,
): Promise<EntryRecord[]> {
	const { rows } = await sql.query<{ record: string }>(
		`WITH wanted AS (SELECT value::bigint AS id FROM jsonb_array_elements_text($3::jsonb))
		 SELECT DISTINCT ON (near.id) near.record FROM wanted, LATERAL (
			(SELECT id, record ${FROM} AND id <= wanted.id ORDER BY id DESC LIMIT $4)
			UNION ALL (SELECT id, record ${FROM} AND id > wanted.id ORDER BY id LIMIT $5)
		 ) near ORDER BY near.id`,
		[botId, ROOT_CONVERSATION_ID, JSON.stringify(ids), before, after],
	);
	return rows.map((row) => JSON.parse(row.record) as EntryRecord);
}

export async function botsWithNewEntries(sql: Sql): Promise<string[]> {
	const { rows } = await sql.query<{ id: string }>(
		`SELECT bots.id FROM bots LEFT JOIN history_search_state s ON s.bot_id = bots.id
		 WHERE EXISTS (SELECT 1 FROM durable_entries e WHERE e.storage_key = 'bot:' || bots.id
			AND e.conversation_id = $1 AND e.id > COALESCE(s.indexed, -1))`,
		[ROOT_CONVERSATION_ID],
	);
	return rows.map((row) => row.id);
}
