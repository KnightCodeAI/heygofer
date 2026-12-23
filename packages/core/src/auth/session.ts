import type { SignedInDevice } from "@heygofer/protocol";
import type { Database, Sql } from "@heygofer/ports";
import { accountById, isDeleted } from "./accounts.ts";
import { cookie, randomToken, sha256 } from "./util.ts";

export const SESSION_COOKIE = "kb_session";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SEEN_EVERY_MS = 60 * 60 * 1000;

export type Principal = {
	accountId: string;
	workspaceId: string;
	client: "web" | "desktop" | "cli";
	sessionId?: string;
};

export class AccountClosing extends Error {
	constructor() {
		super("this account is being deleted");
		this.name = "AccountClosing";
	}
}

export async function issueSession(
	db: Database,
	accountId: string,
	client: Principal["client"] = "web",
	userAgent?: string,
): Promise<string> {
	if (await db.system("sign in: deleted?", (sql) => isDeleted(sql, accountId))) throw new AccountClosing();
	return db.account(accountId, async (sql) => {
		const account = await accountById(sql, accountId);
		if (!account) throw new Error("no such account");
		const token = randomToken(32);
		const now = Date.now();
		await sql.query(
			"INSERT INTO sessions (id, account_id, workspace_id, client, created_at, expires_at, user_agent, last_seen_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $5)",
			[
				await sha256(token),
				accountId,
				account.workspaceId,
				client,
				now,
				now + SESSION_TTL_MS,
				userAgent?.trim().slice(0, 300) || null,
			],
		);
		return token;
	});
}

export function sessionCookie(token: string): string {
	return cookie(SESSION_COOKIE, token, { maxAgeSeconds: SESSION_TTL_MS / 1000 });
}

export const CLEAR_SESSION_COOKIE = cookie(SESSION_COOKIE, "", { maxAgeSeconds: 0 });

export interface SessionCredentials {
	cookie?: string;
	authorization?: string;
}

export async function readSession(db: Database, credentials: SessionCredentials): Promise<Principal | undefined> {
	const bearer = /^Bearer (\S+)$/.exec(credentials.authorization ?? "")?.[1];
	const token = bearer ?? credentials.cookie;
	if (!token) return undefined;
	const sessionId = await sha256(token);
	const { rows } = await db.system("read session", (sql) =>
		sql.query<{ account_id: string; workspace_id: string; client: Principal["client"]; last_seen_at: string | null }>(
			"SELECT account_id, workspace_id, client, last_seen_at FROM sessions s WHERE id = $1 AND expires_at > $2 AND revoked_at IS NULL AND NOT EXISTS (SELECT 1 FROM deleted_accounts d WHERE d.account_id = s.account_id)",
			[sessionId, Date.now()],
		),
	);
	const row = rows[0];
	if (!row) return undefined;
	if (Date.now() - Number(row.last_seen_at ?? 0) > SEEN_EVERY_MS)
		await db
			.system("session seen", (sql) =>
				sql.query("UPDATE sessions SET last_seen_at = $2 WHERE id = $1", [sessionId, Date.now()]),
			)
			.catch(() => undefined);
	return { accountId: row.account_id, workspaceId: row.workspace_id, client: row.client, sessionId };
}

export async function liveSessions(sql: Sql, sessionIds: string[]): Promise<Map<string, string>> {
	const { rows } = await sql.query<{ id: string; account_id: string }>(
		"SELECT id, account_id FROM sessions s WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb)) AND expires_at > $2 AND revoked_at IS NULL AND NOT EXISTS (SELECT 1 FROM deleted_accounts d WHERE d.account_id = s.account_id)",
		[JSON.stringify(sessionIds), Date.now()],
	);
	return new Map(rows.map((row) => [row.id, row.account_id]));
}

export async function sessionLive(db: Database, accountId: string, sessionId: string): Promise<boolean> {
	const live = await db.system("session live", (sql) => liveSessions(sql, [sessionId]));
	return live.get(sessionId) === accountId;
}

export async function revokeSession(db: Database, cookieToken: string | undefined): Promise<void> {
	if (!cookieToken) return;
	const sessionId = await sha256(cookieToken);
	await db.system("sign out", async (sql) => {
		await sql.query("UPDATE sessions SET revoked_at = $1 WHERE id = $2", [Date.now(), sessionId]);
		await sql.query("SELECT 1 FROM push_subscriptions WHERE session_id = $1 ORDER BY endpoint FOR UPDATE", [sessionId]);
		await sql.query("DELETE FROM push_subscriptions WHERE session_id = $1", [sessionId]);
	});
}

const deviceId = (sessionId: string) => sessionId.slice(0, 16);

export async function listDevices(sql: Sql, current: string | undefined): Promise<SignedInDevice[]> {
	const { rows } = await sql.query<{
		id: string;
		client: Principal["client"];
		user_agent: string | null;
		created_at: string;
		last_seen_at: string | null;
	}>(
		"SELECT id, client, user_agent, created_at, last_seen_at FROM sessions WHERE expires_at > $1 AND revoked_at IS NULL ORDER BY COALESCE(last_seen_at, created_at) DESC LIMIT 50",
		[Date.now()],
	);
	return rows.map((row) => ({
		id: deviceId(row.id),
		name: deviceName(row.client, row.user_agent),
		signedInAt: Number(row.created_at),
		lastSeenAt: Number(row.last_seen_at ?? row.created_at),
		current: row.id === current,
	}));
}

export async function signOutDevices(sql: Sql, current: string | undefined, id?: string): Promise<number> {
	const { rowCount } = await sql.query(
		`UPDATE sessions SET revoked_at = $1 WHERE revoked_at IS NULL AND expires_at > $1 AND id IS DISTINCT FROM $2${id ? " AND left(id, 16) = $3" : ""}`,
		id ? [Date.now(), current ?? null, id] : [Date.now(), current ?? null],
	);
	await sql.query(
		`DELETE FROM push_subscriptions WHERE endpoint IN (
		   SELECT endpoint FROM push_subscriptions WHERE session_id IS DISTINCT FROM $1
		   ${id ? "AND (session_id IS NULL OR left(session_id, 16) = $2)" : ""} ORDER BY endpoint FOR UPDATE)`,
		id ? [current ?? null, id] : [current ?? null],
	);
	return rowCount ?? 0;
}

export function deviceName(client: Principal["client"], userAgent: string | null | undefined): string {
	const agent = userAgent ?? "";
	const system = /Windows/.test(agent)
		? "Windows"
		: /iPhone|iPad/.test(agent)
			? "iOS"
			: /Mac OS X|Macintosh/.test(agent)
				? "macOS"
				: /Android/.test(agent)
					? "Android"
					: /Linux/.test(agent)
						? "Linux"
						: undefined;
	const app =
		client === "desktop"
			? "Desktop app"
			: client === "cli"
				? "Command line"
				: /Edg\//.test(agent)
					? "Edge"
					: /Firefox\//.test(agent)
						? "Firefox"
						: /Chrome\//.test(agent)
							? "Chrome"
							: /Safari\//.test(agent)
								? "Safari"
								: "Browser";
	return system ? `${app} on ${system}` : app;
}
