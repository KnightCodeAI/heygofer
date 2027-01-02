import { jsonbText, type VaultItem } from "@heygofer/protocol";
import type { Sql } from "@heygofer/ports";
import { recordSecurityEvent } from "../account/audit.ts";
import { open, seal } from "./envelope.ts";
import { accountDataKey } from "./keys.ts";

export type VaultInput = Omit<VaultItem, "id" | "createdAt" | "fields"> & { value: string };

export type RevealPurpose = "inject" | "fill";

export class VaultInputError extends Error {
	override readonly name = "VaultInputError";
}

export const VAULT_VALUE_MAX = 16_000;
export const VAULT_NAME_MAX = 100;
export const LOGIN_FIELDS_MAX = 8;
const BLOCKED_ENV =
	/^(PATH|HOME|USER|SHELL|PWD|IFS|ENV|BASH_ENV|PS[1-4]|PROMPT_COMMAND|LD_.*|DYLD_.*|NODE_OPTIONS|PYTHONPATH|PYTHONSTARTUP|PERL5LIB|RUBYOPT|GIT_SSH.*|GIT_ASKPASS|SSH_.*|EDITOR|VISUAL|PAGER|TMPDIR|XDG_.*|DISPLAY|KNIGHTCODE_.*)$/i;

const VAULT_KIND: Record<VaultItem["kind"], string> = { api: "API credential", login: "login", env: "variable" };

export function loginValues(value: string): Record<string, string> {
	try {
		const parsed = JSON.parse(value) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
			return Object.fromEntries(
				Object.entries(parsed as Record<string, unknown>).filter(
					(entry): entry is [string, string] => typeof entry[1] === "string",
				),
			);
	} catch {}
	return {};
}

export function loginFields(value: string): string[] {
	return Object.keys(loginValues(value));
}

export function loginField(value: string, field: string): string | undefined {
	const fields = loginValues(value);
	const name = Object.keys(fields).find((key) => key.toLowerCase() === field.toLowerCase());
	return name === undefined ? undefined : fields[name];
}

export function validateVaultInput(input: VaultInput): void {
	const name = input.name.trim();
	if (!name || name.length > VAULT_NAME_MAX) throw new VaultInputError(`A name has 1 to ${VAULT_NAME_MAX} characters.`);
	if (!input.value) throw new VaultInputError("Enter a value.");
	if (input.value.length > VAULT_VALUE_MAX) throw new VaultInputError("That value is too long for the vault.");
	if (input.kind === "env") {
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
			throw new VaultInputError(
				"A variable name has letters, digits and underscores, and does not start with a digit.",
			);
		if (BLOCKED_ENV.test(name))
			throw new VaultInputError(`${name} changes how commands run, so it cannot be set here.`);
	}
	if (input.kind === "login") {
		const fields = loginFields(input.value);
		if (fields.length === 0 || fields.length > LOGIN_FIELDS_MAX)
			throw new VaultInputError(`A login is a JSON object of 1 to ${LOGIN_FIELDS_MAX} fields.`);
		if (fields.some((field) => !/^[\w .-]{1,40}$/.test(field)))
			throw new VaultInputError("A field name has up to 40 letters, digits, spaces, dots or dashes.");
	}
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const aad = (id: string) => `vault:${id}`;

type Row = {
	id: string;
	kind: string;
	name: string;
	origin: string | null;
	injection: string | null;
	header: string | null;
	fields: string[] | null;
	also_origins: string[] | null;
	created_at: string;
};
const COLUMNS = "id, kind, name, origin, injection, header, fields, also_origins, created_at";

const toItem = (row: Row): VaultItem => ({
	id: row.id,
	kind: row.kind as VaultItem["kind"],
	name: row.name,
	...(row.origin ? { origin: row.origin } : {}),
	...(row.injection ? { injection: row.injection as NonNullable<VaultItem["injection"]> } : {}),
	...(row.header ? { header: row.header } : {}),
	...(row.kind === "login" ? { fields: row.fields ?? [] } : {}),
	...(row.also_origins?.length ? { alsoOrigins: row.also_origins } : {}),
	createdAt: Number(row.created_at),
});

export async function vaultAllowOrigin(sql: Sql, accountId: string, id: string, origin: string): Promise<VaultItem> {
	const { rows } = await sql.query<Row>(
		`UPDATE vault_items SET also_origins = array_append(array_remove(also_origins, $2), $2) WHERE id = $1 AND kind = 'login' RETURNING ${COLUMNS}`,
		[id, origin],
	);
	if (!rows[0]) throw new VaultInputError("no such login");
	const item = toItem(rows[0]);
	await recordSecurityEvent(sql, accountId, {
		kind: "vault",
		text: `Let the login ${item.name} fill on ${origin} too`,
	});
	return item;
}

export const TASK_SECRETS = "once_secrets";
export const CARD_SECRETS = "card_secrets";

async function oneTimeItems(sql: Sql): Promise<Map<string, string>> {
	const { rows } = await sql.query<{ id: string; bot_id: string }>(
		`SELECT id, bot_id FROM bot_meta, jsonb_array_elements_text(NULLIF(value, '')::jsonb) AS id
			WHERE key IN ('${TASK_SECRETS}', '${CARD_SECRETS}')`,
	);
	return new Map(rows.map((row) => [row.id, row.bot_id]));
}

const sameName = (a: Pick<VaultItem, "kind" | "name">, b: Pick<VaultItem, "kind" | "name">) =>
	a.kind === b.kind && a.name.trim().toLowerCase() === b.name.trim().toLowerCase();

export async function vaultPut(
	sql: Sql,
	kek: CryptoKey,
	accountId: string,
	input: VaultInput,
	localOrigins: readonly string[] = [],
): Promise<VaultItem> {
	const oneTime = await oneTimeItems(sql);
	const replaced = (await vaultList(sql)).filter((item) => sameName(item, input) && !oneTime.has(item.id));
	return addItem(sql, kek, accountId, input, localOrigins, replaced);
}

export async function vaultPutForBot(
	sql: Sql,
	kek: CryptoKey,
	accountId: string,
	botId: string,
	input: VaultInput,
	forTask: boolean,
	localOrigins: readonly string[] = [],
): Promise<VaultItem> {
	const oneTime = await oneTimeItems(sql);
	const replaced = (await vaultList(sql)).filter(
		(item) => sameName(item, input) && (oneTime.has(item.id) ? oneTime.get(item.id) === botId : !forTask),
	);
	return addItem(sql, kek, accountId, input, localOrigins, replaced);
}

async function addItem(
	sql: Sql,
	kek: CryptoKey,
	accountId: string,
	input: VaultInput,
	localOrigins: readonly string[],
	replaced: readonly VaultItem[],
): Promise<VaultItem> {
	if (input.kind !== "env" && !input.origin?.startsWith("https://") && !localOrigins.includes(input.origin ?? ""))
		throw new VaultInputError("a credential needs an https origin");
	validateVaultInput(input);
	for (const item of replaced) await sql.query("DELETE FROM vault_items WHERE id = $1", [item.id]);
	const id = `vault_${crypto.randomUUID()}`;
	const sealed = await seal(await accountDataKey(sql, kek, accountId), encoder.encode(input.value), aad(id));
	await sql.query(
		"INSERT INTO vault_items (id, account_id, kind, name, origin, injection, header, fields, sealed, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
		[
			id,
			accountId,
			input.kind,
			input.name.trim(),
			input.origin ?? null,
			input.kind === "api" ? (input.injection ?? "bearer") : null,
			input.kind === "api" && input.injection === "header" ? (input.header ?? null) : null,
			input.kind === "login" ? jsonbText(loginFields(input.value)) : null,
			sealed,
			Date.now(),
		],
	);
	const saved = toItem((await sql.query<Row>(`SELECT ${COLUMNS} FROM vault_items WHERE id = $1`, [id])).rows[0]!);
	await recordSecurityEvent(sql, accountId, {
		kind: "vault",
		text: `${replaced.length ? "Replaced" : "Added"} the ${VAULT_KIND[saved.kind]} ${saved.name}${saved.origin ? ` for ${saved.origin}` : ""}`,
	});
	return saved;
}

export async function vaultList(sql: Sql): Promise<VaultItem[]> {
	const { rows } = await sql.query<Row>(`SELECT ${COLUMNS} FROM vault_items ORDER BY created_at DESC, id`);
	return rows.map(toItem);
}

export async function botVaultList(sql: Sql, botId: string): Promise<VaultItem[]> {
	const items = await vaultList(sql);
	const oneTime = await oneTimeItems(sql);
	const own = items.filter((item) => oneTime.get(item.id) === botId);
	return items.filter((item) =>
		oneTime.has(item.id) ? own.includes(item) : !own.some((given) => sameName(given, item)),
	);
}

export async function vaultDelete(sql: Sql, accountId: string, id: string): Promise<void> {
	const item = (await vaultList(sql)).find((candidate) => candidate.id === id);
	await sql.query("DELETE FROM vault_items WHERE id = $1", [id]);
	if (item)
		await recordSecurityEvent(sql, accountId, {
			kind: "vault",
			text: `Removed the ${VAULT_KIND[item.kind]} ${item.name}`,
		});
}

export async function vaultReveal(
	sql: Sql,
	kek: CryptoKey,
	accountId: string,
	id: string,
	purpose: RevealPurpose,
): Promise<string> {
	const value = await reveal(sql, kek, accountId, id, purpose);
	const item = (await vaultList(sql)).find((candidate) => candidate.id === id);
	await recordSecurityEvent(sql, accountId, {
		kind: "vault",
		text: `A bot ${purpose === "fill" ? "filled in" : "used"} the ${item ? VAULT_KIND[item.kind] : "credential"} ${item?.name ?? id}`,
	});
	return value;
}

export async function vaultEnvironment(
	sql: Sql,
	kek: CryptoKey,
	accountId: string,
	botId: string,
): Promise<Record<string, string>> {
	const env: Record<string, string> = {};
	for (const item of (await botVaultList(sql, botId)).filter((candidate) => candidate.kind === "env"))
		env[item.name] = await reveal(sql, kek, accountId, item.id, "inject");
	return env;
}

const MASK_MIN = 6;
const NAMING_FIELD = /^(user(name)?|e-?mail|login|account|name)$/i;

export async function vaultMaskValues(sql: Sql, kek: CryptoKey, accountId: string): Promise<string[]> {
	const { rows } = await sql.query<{ id: string; kind: VaultItem["kind"]; sealed: string }>(
		"SELECT id, kind, sealed FROM vault_items",
	);
	if (rows.length === 0) return [];
	const key = await accountDataKey(sql, kek, accountId);
	const values = new Set<string>();
	for (const row of rows) {
		const value = decoder.decode(await open(key, row.sealed, aad(row.id)));
		if (row.kind !== "login") values.add(value);
		else
			for (const [name, field] of Object.entries(loginValues(value))) if (!NAMING_FIELD.test(name)) values.add(field);
	}
	return [...values].filter((value) => value.length >= MASK_MIN);
}

async function reveal(
	sql: Sql,
	kek: CryptoKey,
	accountId: string,
	id: string,
	purpose: RevealPurpose,
): Promise<string> {
	const row = (await sql.query<{ sealed: string }>("SELECT sealed FROM vault_items WHERE id = $1", [id])).rows[0];
	if (!row) throw new Error("no such vault item");
	await sql.query("INSERT INTO vault_reveals (account_id, item_id, purpose, at) VALUES ($1, $2, $3, $4)", [
		accountId,
		id,
		purpose,
		Date.now(),
	]);
	return decoder.decode(await open(await accountDataKey(sql, kek, accountId), row.sealed, aad(id)));
}
