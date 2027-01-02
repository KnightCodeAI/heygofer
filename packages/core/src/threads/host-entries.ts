import { type Card, type Entry, jsonbText } from "@heygofer/protocol";
import type { Sql } from "@heygofer/ports";

export async function hostEntries(sql: Sql, botId: string): Promise<Entry[]> {
	const { rows } = await sql.query<{ entry: Entry }>(
		"SELECT entry FROM host_entries WHERE bot_id = $1 ORDER BY created_at, id",
		[botId],
	);
	return rows.map((row) => row.entry);
}

export async function hostEntry(sql: Sql, botId: string, id: string, lock = false): Promise<Entry | undefined> {
	const { rows } = await sql.query<{ entry: Entry }>(
		`SELECT entry FROM host_entries WHERE bot_id = $1 AND id = $2${lock ? " FOR UPDATE" : ""}`,
		[botId, id],
	);
	return rows[0]?.entry;
}

export async function addHostEntry<E extends Entry>(sql: Sql, accountId: string, botId: string, entry: E): Promise<E> {
	const { rowCount } = await sql.query(
		`INSERT INTO host_entries (id, account_id, bot_id, created_at, entry) VALUES ($1, $2, $3, $4, $5)
		 ON CONFLICT (id) DO UPDATE SET created_at = excluded.created_at, entry = excluded.entry
		 WHERE host_entries.bot_id = excluded.bot_id`,
		[entry.id, accountId, botId, entry.createdAt, jsonbText(entry)],
	);
	if (!rowCount)
		throw new Error(`bot ${botId}: the chat entry ${entry.id} was not stored, because another bot has that id`);
	return entry;
}

export function addCard(
	sql: Sql,
	accountId: string,
	botId: string,
	card: Card,
	at = Date.now(),
	id = `card-${crypto.randomUUID()}`,
): Promise<Entry> {
	return addHostEntry(sql, accountId, botId, { kind: "card", id, createdAt: at, card });
}

export async function patchCard<C extends Card>(
	sql: Sql,
	botId: string,
	id: string,
	change: (card: Card) => C | undefined,
): Promise<C | undefined> {
	const { rows } = await sql.query<{ entry: Entry }>(
		"SELECT entry FROM host_entries WHERE bot_id = $1 AND id = $2 FOR UPDATE",
		[botId, id],
	);
	const entry = rows[0]?.entry;
	if (entry?.kind !== "card") return undefined;
	const card = change(entry.card);
	if (card === undefined) return undefined;
	await sql.query("UPDATE host_entries SET entry = $1 WHERE bot_id = $2 AND id = $3", [
		jsonbText({ ...entry, card }),
		botId,
		id,
	]);
	return card;
}

export async function findCard(
	sql: Sql,
	botId: string,
	test: (card: Card) => boolean,
): Promise<{ id: string; card: Card } | undefined> {
	for (const entry of await hostEntries(sql, botId))
		if (entry.kind === "card" && test(entry.card)) return { id: entry.id, card: entry.card };
	return undefined;
}
