import type { Sql } from "@heygofer/ports";
import { createDataKey, rewrapDataKey, unwrapDataKey } from "./envelope.ts";

export async function importKek(base64: string, name = "ENCRYPTION_KEY"): Promise<CryptoKey> {
	const raw = Uint8Array.from(atob(base64.trim()), (c) => c.charCodeAt(0));
	if (raw.length !== 32) throw new Error(`${name} must be 32 bytes, base64`);
	return crypto.subtle.importKey("raw", raw, "AES-KW", false, ["wrapKey", "unwrapKey"]);
}

export async function accountDataKey(sql: Sql, kek: CryptoKey, accountId: string): Promise<CryptoKey> {
	const stored = await wrappedKey(sql, accountId);
	if (stored) return unwrapDataKey(kek, stored);
	const { wrapped } = await createDataKey(kek);
	await sql.query(
		"INSERT INTO account_keys (account_id, wrapped, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
		[accountId, wrapped, Date.now()],
	);
	return unwrapDataKey(kek, (await wrappedKey(sql, accountId))!);
}

export async function rewrapAccountKeys(
	sql: Sql,
	from: CryptoKey,
	to: CryptoKey,
): Promise<{ changed: number; already: number }> {
	await sql.query("LOCK TABLE account_keys IN EXCLUSIVE MODE");
	const { rows } = await sql.query<{ account_id: string; wrapped: string }>(
		"SELECT account_id, wrapped FROM account_keys",
	);
	const changed: { id: string; wrapped: string }[] = [];
	let already = 0;
	let unreadable = 0;
	for (const row of rows) {
		const wrapped = await rewrapDataKey(from, to, row.wrapped);
		if (wrapped) changed.push({ id: row.account_id, wrapped });
		else if (await opens(to, row.wrapped)) already++;
		else unreadable++;
	}
	if (unreadable)
		throw new Error(
			`${unreadable} of ${rows.length} account keys open with neither the current key nor the new one. Nothing was changed.`,
		);
	await sql.query(
		`UPDATE account_keys k SET wrapped = n.wrapped
		 FROM jsonb_to_recordset($1::jsonb) AS n(id text, wrapped text) WHERE k.account_id = n.id`,
		[JSON.stringify(changed)],
	);
	return { changed: changed.length, already };
}

const opens = (kek: CryptoKey, wrapped: string) =>
	unwrapDataKey(kek, wrapped).then(
		() => true,
		() => false,
	);

async function wrappedKey(sql: Sql, accountId: string): Promise<string | undefined> {
	const { rows } = await sql.query<{ wrapped: string }>("SELECT wrapped FROM account_keys WHERE account_id = $1", [
		accountId,
	]);
	return rows[0]?.wrapped;
}
