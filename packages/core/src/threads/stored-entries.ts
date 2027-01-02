import { type EntryRecord, ROOT_CONVERSATION_ID, ToolResultEntry } from "@knightcode/durable";
import type { Sql } from "@heygofer/ports";
import { startsTurn } from "./live-view.ts";

const SHORT_BYTES = 4_096;
const TURN_ROWS = 60;
const READ_MAX = 2_000;

const RECORD = `CASE WHEN octet_length(record) <= ${SHORT_BYTES} THEN record
	WHEN left(record, 300) ~ '"role":"toolResult"|"kind":"${ToolResultEntry.kind}"'
		THEN json_build_object('kind', '${ToolResultEntry.kind}', 'id', id)::text
	ELSE regexp_replace(record, '"data":"(?:[^"\\\\]|\\\\.)*"', '"data":""', 'g') END AS record`;
const FROM = "FROM durable_entries WHERE storage_key = 'bot:' || $1 AND conversation_id = $2";

const recordsOf = (rows: { record: string }[]) => rows.map((row) => JSON.parse(row.record) as EntryRecord);

export async function entriesBefore(sql: Sql, botId: string, before: number, limit: number): Promise<EntryRecord[]> {
	const { rows } = await sql.query<{ record: string }>(
		`SELECT ${RECORD} ${FROM} AND id < $3 ORDER BY id DESC LIMIT $4`,
		[botId, ROOT_CONVERSATION_ID, before, limit],
	);
	return recordsOf(rows).reverse();
}

export async function entriesFrom(sql: Sql, botId: string, from: number, limit: number): Promise<EntryRecord[]> {
	const { rows } = await sql.query<{ record: string }>(`SELECT ${RECORD} ${FROM} AND id >= $3 ORDER BY id LIMIT $4`, [
		botId,
		ROOT_CONVERSATION_ID,
		from,
		limit,
	]);
	return recordsOf(rows);
}

export async function restOfTurn(sql: Sql, botId: string, from: number, check?: () => void): Promise<EntryRecord[]> {
	const rest: EntryRecord[] = [];
	for (let size = TURN_ROWS; ; size = Math.min(size * 2, READ_MAX)) {
		const last = rest.at(-1);
		check?.();
		const read = await entriesFrom(sql, botId, last ? Number(last.id) + 1 : from, size);
		const next = read.findIndex(startsTurn);
		rest.push(...(next < 0 ? read : read.slice(0, next)));
		if (next >= 0 || read.length < size) return rest;
	}
}

export async function turnOf(sql: Sql, botId: string, id: number, check: () => void): Promise<EntryRecord[]> {
	let begun: EntryRecord[] = [];
	for (let size = TURN_ROWS; ; size = Math.min(size * 2, READ_MAX)) {
		check();
		const read = await entriesBefore(sql, botId, begun[0] ? Number(begun[0].id) : id + 1, size);
		begun = [...read, ...begun];
		const start = begun.findLastIndex(startsTurn);
		if (start < 0 && read.length === size) continue;
		return [...begun.slice(Math.max(0, start)), ...(await restOfTurn(sql, botId, id + 1, check))];
	}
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
