import type { Sql } from "@heygofer/ports";

export interface AccountRef {
	accountId: string;
	workspaceId: string;
}

export type Signups = { open: true } | { open: false; ownerEmail?: string };

export class SignupsClosed extends Error {
	constructor() {
		super("sign-ups are closed");
	}
}

export class EmailUnread extends Error {
	constructor() {
		super("the provider did not show the person's email");
	}
}

export async function maySignIn(sql: Sql, signups: Signups, email: string): Promise<boolean> {
	if (signups.open || email === signups.ownerEmail) return true;
	const { rows } = await sql.query(
		"SELECT 1 FROM accounts WHERE email = $1 UNION ALL SELECT 1 FROM identities WHERE provider = 'email' AND subject = $1",
		[email],
	);
	return rows.length > 0;
}

export async function createAccount(sql: Sql, profile: { email?: string; name?: string }): Promise<AccountRef> {
	const accountId = `acc_${crypto.randomUUID()}`;
	const workspaceId = `ws_${crypto.randomUUID()}`;
	await sql.query("INSERT INTO accounts (id, created_at, email, name, workspace_id) VALUES ($1, $2, $3, $4, $5)", [
		accountId,
		Date.now(),
		profile.email ?? null,
		profile.name ?? null,
		workspaceId,
	]);
	return { accountId, workspaceId };
}

export async function accountById(sql: Sql, accountId: string): Promise<AccountRef | undefined> {
	const { rows } = await sql.query<{ id: string; workspace_id: string }>(
		"SELECT id, workspace_id FROM accounts WHERE id = $1",
		[accountId],
	);
	return rows[0] ? { accountId: rows[0].id, workspaceId: rows[0].workspace_id } : undefined;
}

export async function accountForIdentity(
	sql: Sql,
	identity: {
		provider: string;
		subject: string;
		email?: string | undefined;
		emailVerified: boolean;
		emailUnread?: string | undefined;
		name?: string | undefined;
	},
	signups: Signups = { open: true },
): Promise<AccountRef & { created: boolean; linked: boolean }> {
	const { rows: known } = await sql.query<{ account_id: string }>(
		"SELECT account_id FROM identities WHERE provider = $1 AND subject = $2",
		[identity.provider, identity.subject],
	);
	const existing = known[0] ? await accountById(sql, known[0].account_id) : undefined;
	if (existing) return { ...existing, created: false, linked: false };
	if (identity.emailUnread) throw new EmailUnread();
	const email = identity.email?.toLowerCase();
	const byEmail =
		email && identity.emailVerified
			? (await sql.query<{ id: string }>("SELECT id FROM accounts WHERE email = $1", [email])).rows[0]
			: undefined;
	if (!byEmail && !signups.open && !(identity.emailVerified && email === signups.ownerEmail)) throw new SignupsClosed();
	const account = byEmail
		? ((await accountById(sql, byEmail.id)) ?? (await createAccount(sql, { email, name: identity.name })))
		: await createAccount(sql, { email: identity.emailVerified ? email : undefined, name: identity.name });
	await sql.query(
		"INSERT INTO identities (provider, subject, account_id, email, created_at) VALUES ($1, $2, $3, $4, $5)",
		[identity.provider, identity.subject, account.accountId, email ?? null, Date.now()],
	);
	return { ...account, created: !byEmail, linked: true };
}

export async function linkIdentity(
	sql: Sql,
	accountId: string,
	identity: { provider: string; subject: string; email?: string | undefined },
): Promise<"linked" | "already" | "elsewhere"> {
	const { rows } = await sql.query<{ account_id: string }>(
		"SELECT account_id FROM identities WHERE provider = $1 AND subject = $2",
		[identity.provider, identity.subject],
	);
	if (rows[0]) return rows[0].account_id === accountId ? "already" : "elsewhere";
	await sql.query(
		"INSERT INTO identities (provider, subject, account_id, email, created_at) VALUES ($1, $2, $3, $4, $5)",
		[identity.provider, identity.subject, accountId, identity.email?.toLowerCase() ?? null, Date.now()],
	);
	return "linked";
}

export async function handleOf(sql: Sql, accountId: string): Promise<string | undefined> {
	const { rows } = await sql.query<{ handle: string }>("SELECT handle FROM handles WHERE account_id = $1", [accountId]);
	return rows[0]?.handle;
}

export async function closedAt(sql: Sql, accountId: string): Promise<number | undefined> {
	const { rows } = await sql.query<{ deleted_at: string }>(
		"SELECT deleted_at FROM deleted_accounts WHERE account_id = $1",
		[accountId],
	);
	return rows[0] && Number(rows[0].deleted_at);
}

export async function isDeleted(sql: Sql, accountId: string): Promise<boolean> {
	return (await closedAt(sql, accountId)) !== undefined;
}
