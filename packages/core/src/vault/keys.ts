import type { Database, Sql } from "@heygofer/ports";
import { createDataKey, rewrapDataKey, unwrapDataKey } from "./envelope.ts";

function kekBytes(base64: string, name: string): Uint8Array<ArrayBuffer> {
	const text = base64.replace(/\s/g, "");
	const raw = /^[A-Za-z0-9+/]{43}=?$/.test(text) ? Uint8Array.from(atob(text), (c) => c.charCodeAt(0)) : undefined;
	if (raw?.length !== 32) throw new Error(`${name} must be 32 bytes, base64`);
	return raw;
}

export const importKek = async (base64: string, name = "ENCRYPTION_KEY"): Promise<CryptoKey> =>
	crypto.subtle.importKey("raw", kekBytes(base64, name), "AES-KW", false, ["wrapKey", "unwrapKey"]);

async function fingerprint(base64: string, name: string): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", kekBytes(base64, name)));
	return Array.from(digest.slice(0, 4), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function openKek(env: Readonly<Record<string, string | undefined>>, db: Database): Promise<CryptoKey> {
	const current = env.ENCRYPTION_KEY?.trim();
	if (!current) throw new Error("ENCRYPTION_KEY is not set (32 random bytes, base64)");
	const kek = await importKek(current);
	const previous = env.PREVIOUS_ENCRYPTION_KEY?.trim();
	if (!previous) {
		const { rows } = await db.system("encryption key", (sql) =>
			sql.query<{ account_id: string; wrapped: string }>(
				"SELECT account_id, wrapped FROM account_keys ORDER BY created_at DESC LIMIT 5",
			),
		);
		const opened = await Promise.all(rows.map((row) => opens(kek, row.wrapped)));
		const closed = rows.filter((_, index) => !opened[index]).map((row) => row.account_id);
		if (rows.length > 0 && closed.length === rows.length)
			throw new Error(
				`ENCRYPTION_KEY (${await fingerprint(current, "ENCRYPTION_KEY")}) is not the key this database was used with: it opens none of the newest accounts' keys. If you are changing the key, set PREVIOUS_ENCRYPTION_KEY to the one from before; it is not set in this process. If you are not, set ENCRYPTION_KEY back to the key that was in use.`,
			);
		if (closed.length)
			console.error(
				`Encryption key: it does not open the keys of these accounts, which are damaged or were made with another key than ENCRYPTION_KEY (${await fingerprint(current, "ENCRYPTION_KEY")}): ${closed.join(", ")}. If you are changing the key, set PREVIOUS_ENCRYPTION_KEY to the one from before and start again. If you are not, ENCRYPTION_KEY may be an older key: set it to the newest one you have, and PREVIOUS_ENCRYPTION_KEY to this one.`,
			);
		return kek;
	}
	const [now, before] = await Promise.all([
		fingerprint(current, "ENCRYPTION_KEY"),
		fingerprint(previous, "PREVIOUS_ENCRYPTION_KEY"),
	]);
	if (now === before)
		throw new Error("PREVIOUS_ENCRYPTION_KEY is the same as ENCRYPTION_KEY. Set ENCRYPTION_KEY to the new key.");
	const old = await importKek(previous, "PREVIOUS_ENCRYPTION_KEY");
	const { moved, already, unreadable } = await db.system("encryption key", (sql) => rewrapAccountKeys(sql, old, kek));
	console.info(
		`Encryption key ${now}, before it ${before}: moved ${moved} account keys to ${now}, ${already} already used it.`,
	);
	if (unreadable.length)
		console.error(
			`Encryption key: the keys of ${unreadable.length} accounts open with neither key and were left as they are. If they worked before, PREVIOUS_ENCRYPTION_KEY is not the key they were made with; keep every key you have. Accounts: ${unreadable.slice(0, 20).join(", ")}`,
		);
	return kek;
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

async function rewrapAccountKeys(
	sql: Sql,
	from: CryptoKey,
	to: CryptoKey,
): Promise<{ moved: number; already: number; unreadable: string[] }> {
	await sql.query("LOCK TABLE account_keys IN EXCLUSIVE MODE");
	const { rows } = await sql.query<{ account_id: string; wrapped: string }>(
		"SELECT account_id, wrapped FROM account_keys",
	);
	const moved: { id: string; wrapped: string }[] = [];
	const unreadable: string[] = [];
	let already = 0;
	for (const row of rows) {
		if (await opens(to, row.wrapped)) already++;
		else {
			const wrapped = await rewrapDataKey(from, to, row.wrapped).catch(() => undefined);
			if (wrapped) moved.push({ id: row.account_id, wrapped });
			else unreadable.push(row.account_id);
		}
	}
	if (rows.length > 0 && unreadable.length === rows.length)
		throw new Error(
			"No account's key opens with ENCRYPTION_KEY or PREVIOUS_ENCRYPTION_KEY. Nothing was changed: set the key that was in use before.",
		);
	await sql.query(
		`UPDATE account_keys k SET wrapped = n.wrapped
		 FROM jsonb_to_recordset($1::jsonb) AS n(id text, wrapped text) WHERE k.account_id = n.id`,
		[JSON.stringify(moved)],
	);
	return { moved: moved.length, already, unreadable };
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
