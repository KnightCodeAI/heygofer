import type { Database } from "@heygofer/ports";
import { type Principal, sessionLive } from "./session.ts";
import { base64url, fromBase64url, hmac, hmacVerify, randomToken } from "./util.ts";

export type TicketScope = "socket" | "screen" | "api";

interface TicketBody {
	principal: Principal;
	scope: TicketScope;
	expiresAt: number;
	nonce: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export async function issueTicket(
	secret: string,
	principal: Principal,
	scope: TicketScope,
	ttlMs = 60_000,
): Promise<string> {
	const body: TicketBody = { principal, scope, expiresAt: Date.now() + ttlMs, nonce: randomToken(12) };
	const payload = base64url(encoder.encode(JSON.stringify(body)));
	return `${payload}.${await hmac(secret, `ticket:${payload}`)}`;
}

export async function verifyTicket(
	secret: string,
	db: Database,
	ticket: string,
	scope?: TicketScope,
): Promise<(Principal & { sessionId: string }) | undefined> {
	const [payload, signature, extra] = ticket.split(".");
	if (!payload || !signature || extra !== undefined) return undefined;
	if (!(await hmacVerify(secret, `ticket:${payload}`, signature))) return undefined;
	let body: TicketBody;
	try {
		body = JSON.parse(decoder.decode(fromBase64url(payload))) as TicketBody;
	} catch {
		return undefined;
	}
	if (!(body.expiresAt > Date.now())) return undefined;
	if (scope && body.scope !== scope) return undefined;
	const { sessionId } = body.principal;
	if (!sessionId || !(await sessionLive(db, body.principal.accountId, sessionId))) return undefined;
	return { ...body.principal, sessionId };
}
