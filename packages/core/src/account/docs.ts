import type { Sql } from "@heygofer/ports";
import { jsonbText } from "@heygofer/protocol";

export async function readDoc<T>(sql: Sql, accountId: string, key: string, fallback: () => T): Promise<T> {
	const { rows } = await sql.query<{ value: T }>("SELECT value FROM account_docs WHERE account_id = $1 AND key = $2", [
		accountId,
		key,
	]);
	return rows[0] ? rows[0].value : fallback();
}

export async function writeDoc<T>(sql: Sql, accountId: string, key: string, value: T): Promise<T> {
	await sql.query(
		"INSERT INTO account_docs (account_id, key, value) VALUES ($1, $2, $3::jsonb) ON CONFLICT (account_id, key) DO UPDATE SET value = excluded.value",
		[accountId, key, jsonbText(value)],
	);
	return value;
}

export const lockDoc = (sql: Sql, accountId: string, key: string) =>
	sql.query("SELECT 1 FROM account_docs WHERE account_id = $1 AND key = $2 FOR UPDATE", [accountId, key]);

export async function updateDoc<T>(
	sql: Sql,
	accountId: string,
	key: string,
	fallback: () => T,
	change: (value: T) => T | void,
): Promise<T> {
	await sql.query(
		"INSERT INTO account_docs (account_id, key, value) VALUES ($1, $2, $3::jsonb) ON CONFLICT (account_id, key) DO NOTHING",
		[accountId, key, jsonbText(fallback())],
	);
	const { rows } = await sql.query<{ value: T }>(
		"SELECT value FROM account_docs WHERE account_id = $1 AND key = $2 FOR UPDATE",
		[accountId, key],
	);
	const current = rows[0]!.value;
	const next = change(current) ?? current;
	return writeDoc(sql, accountId, key, next);
}
