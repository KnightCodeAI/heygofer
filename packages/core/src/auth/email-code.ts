import type { Database, Sql } from "@heygofer/ports";
import { accountForIdentity, maySignIn, type Signups, SignupsClosed } from "./accounts.ts";
import { hmac } from "./util.ts";

const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const RESEND_AFTER_MS = 60_000;
const SENDS_PER_HOUR = 5;
const HOUR_MS = 60 * 60 * 1000;

export class TooManyCodes extends Error {
	constructor() {
		super("too many codes; wait a little before asking again");
		this.name = "TooManyCodes";
	}
}

export class TooManyTries extends Error {
	readonly retryAt: number;

	constructor(retryAt: number) {
		super("too many wrong codes; wait before trying again");
		this.name = "TooManyTries";
		this.retryAt = retryAt;
	}
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type SendMail = (message: { to: string; subject: string; text: string }) => Promise<void>;

const normalize = (email: string) => email.trim().toLowerCase();
const codeHash = (secret: string, email: string, code: string) => hmac(secret, `email-code:${email}:${code}`);

function sixDigits(): string {
	const limit = 4_294_000_000;
	for (;;) {
		const [value] = crypto.getRandomValues(new Uint32Array(1));
		if (value! < limit) return String(value! % 1_000_000).padStart(6, "0");
	}
}

async function lockedUntil(sql: Sql, address: string, now: number): Promise<TooManyTries | undefined> {
	const { rows } = await sql.query<{ window_start: string }>(
		"SELECT window_start FROM email_codes WHERE email = $1 AND attempts >= $2 AND window_start > $3",
		[address, MAX_ATTEMPTS, now - HOUR_MS],
	);
	return rows[0] && new TooManyTries(Number(rows[0].window_start) + HOUR_MS);
}

export async function sendEmailCode(
	db: Database,
	secret: string,
	send: SendMail | undefined,
	email: string,
	signups: Signups = { open: true },
): Promise<void> {
	const address = normalize(email);
	if (!EMAIL.test(address)) throw new Error("not an email address");
	if (!send) throw new Error("email sending is not set up");
	if (!(await db.system("may sign in", (sql) => maySignIn(sql, signups, address)))) throw new SignupsClosed();
	const code = sixDigits();
	const now = Date.now();
	const outcome = await db.system("email code", async (sql) => {
		const { rows } = await sql.query<{ email: string }>(
			`INSERT INTO email_codes (email, code_hash, expires_at, attempts, sent_at, sends, window_start) VALUES ($1, $2, $3, 0, $4, 1, $4)
			 ON CONFLICT (email) DO UPDATE SET
			   code_hash = excluded.code_hash,
			   expires_at = excluded.expires_at,
			   attempts = CASE WHEN email_codes.window_start <= $4 - $5 THEN 0 ELSE email_codes.attempts END,
			   sends = CASE WHEN email_codes.window_start <= $4 - $5 THEN 1 ELSE email_codes.sends + 1 END,
			   window_start = CASE WHEN email_codes.window_start <= $4 - $5 THEN $4 ELSE email_codes.window_start END,
			   sent_at = $4
			 WHERE email_codes.sent_at <= $4 - $6 AND (email_codes.window_start <= $4 - $5 OR (email_codes.sends < $7 AND email_codes.attempts < $8))
			 RETURNING email`,
			[
				address,
				await codeHash(secret, address, code),
				now + CODE_TTL_MS,
				now,
				HOUR_MS,
				RESEND_AFTER_MS,
				SENDS_PER_HOUR,
				MAX_ATTEMPTS,
			],
		);
		return rows.length > 0 || (await lockedUntil(sql, address, now)) || new TooManyCodes();
	});
	if (outcome !== true) throw outcome;
	await send({
		to: address,
		subject: `${code} is your HeyGofer sign-in code`,
		text: `Your sign-in code is ${code}. It works for 10 minutes. If you did not ask for it, ignore this email.`,
	});
}

export async function verifyEmailCode(
	db: Database,
	secret: string,
	email: string,
	code: string,
	signups: Signups = { open: true },
): Promise<string | undefined> {
	const address = normalize(email);
	const now = Date.now();
	const outcome = await db.system("verify email code", async (sql) => {
		if (!/^\d{6}$/.test(code)) return lockedUntil(sql, address, now);
		const { rows } = await sql.query<{ code_hash: string }>(
			"UPDATE email_codes SET attempts = attempts + 1 WHERE email = $1 AND attempts < $2 AND expires_at > $3 RETURNING code_hash",
			[address, MAX_ATTEMPTS, now],
		);
		const row = rows[0];
		if (!row || (await codeHash(secret, address, code)) !== row.code_hash) return lockedUntil(sql, address, now);
		const spent = await sql.query("DELETE FROM email_codes WHERE email = $1 AND code_hash = $2", [
			address,
			row.code_hash,
		]);
		if (spent.rowCount !== 1) return undefined;
		const identity = { provider: "email", subject: address, email: address, emailVerified: true };
		try {
			return (await accountForIdentity(sql, identity, signups)).accountId;
		} catch (error) {
			if (error instanceof SignupsClosed) return undefined;
			throw error;
		}
	});
	if (outcome instanceof TooManyTries) throw outcome;
	return outcome;
}
