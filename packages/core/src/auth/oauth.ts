import type { Database, Sql } from "@heygofer/ports";
import {
	type AccountRef,
	accountForIdentity,
	EmailUnread,
	handleOf,
	linkIdentity,
	type Signups,
	SignupsClosed,
} from "./accounts.ts";
import { AccountClosing, issueSession, sessionCookie } from "./session.ts";
import { cookie, randomToken, safeEqual, safeNext, sha256 } from "./util.ts";

export type OAuthProvider = "github" | "google";

const STATE_COOKIE = "kb_oauth";
const STATE_TTL_MS = 10 * 60 * 1000;
const COOKIE_SECONDS = 60 * 60;
const ABANDONED_MS = COOKIE_SECONDS * 1000;
const PROVIDER_WAIT_MS = 15_000;

export interface OAuthConfig {
	appOrigin: string;
	github: { clientId: string; clientSecret: string };
	google: { clientId: string; clientSecret: string };
	emulateGithubUrl?: string;
	emulateGoogleUrl?: string;
	fetch?: typeof fetch;
	signups?: Signups;
}

export interface Redirect {
	location: string;
	cookies: string[];
}

interface Endpoints {
	authorize: string;
	token: string;
	profile: string;
	emails?: string;
	scope: string;
	clientId: string;
	clientSecret: string;
}

function endpoints(config: OAuthConfig, provider: OAuthProvider): Endpoints {
	if (provider === "github") {
		const web = config.emulateGithubUrl ?? "https://github.com";
		const api = config.emulateGithubUrl ?? "https://api.github.com";
		return {
			authorize: `${web}/login/oauth/authorize`,
			token: `${web}/login/oauth/access_token`,
			profile: `${api}/user`,
			emails: `${api}/user/emails`,
			scope: "read:user user:email",
			...config.github,
		};
	}
	const emulator = config.emulateGoogleUrl;
	return {
		authorize: `${emulator ?? "https://accounts.google.com"}/o/oauth2/v2/auth`,
		token: emulator ? `${emulator}/oauth2/token` : "https://oauth2.googleapis.com/token",
		profile: emulator ? `${emulator}/oauth2/v2/userinfo` : "https://openidconnect.googleapis.com/v1/userinfo",
		scope: "openid email profile",
		...config.google,
	};
}

const stateOf = (verifier: string) => sha256(`sign-in state:${verifier}`);

const callbackUrl = (config: OAuthConfig, provider: OAuthProvider) => `${config.appOrigin}/auth/${provider}/callback`;

export async function startOAuth(
	db: Database,
	config: OAuthConfig,
	provider: OAuthProvider,
	next: string,
	linkAccountId?: string,
): Promise<Redirect> {
	const endpoint = endpoints(config, provider);
	const verifier = randomToken(32);
	const state = await stateOf(verifier);
	const now = Date.now();
	await db.system("start sign-in", async (sql) => {
		await sql.query("DELETE FROM oauth_states WHERE created_at < $1", [now - ABANDONED_MS]);
		await sql.query(
			"INSERT INTO oauth_states (state, provider, next, created_at, link_account_id) VALUES ($1, $2, $3, $4, $5)",
			[state, provider, safeNext(next), now, linkAccountId ?? null],
		);
	});
	const url = new URL(endpoint.authorize);
	url.searchParams.set("client_id", endpoint.clientId);
	url.searchParams.set("redirect_uri", callbackUrl(config, provider));
	url.searchParams.set("scope", endpoint.scope);
	url.searchParams.set("state", state);
	url.searchParams.set("code_challenge", await sha256(verifier));
	url.searchParams.set("code_challenge_method", "S256");
	if (provider === "google") url.searchParams.set("response_type", "code");
	return {
		location: url.toString(),
		cookies: [cookie(STATE_COOKIE, verifier, { path: "/auth", maxAgeSeconds: COOKIE_SECONDS })],
	};
}

const CODES_KEPT_AT_EACH_END = 8;

const sameCodeText = (code: string) => code.replace(/[^a-z0-9]/gi, "").toLowerCase();

async function codeHashes(codes: readonly string[]): Promise<string[]> {
	const named = codes.filter(Boolean);
	const ends =
		named.length > 2 * CODES_KEPT_AT_EACH_END
			? [...named.slice(0, CODES_KEPT_AT_EACH_END), ...named.slice(-CODES_KEPT_AT_EACH_END)]
			: named;
	const hashes = await Promise.all(ends.map((code) => sha256(`sign-in code:${sameCodeText(code)}`)));
	return [...new Set(hashes)].sort();
}

async function claimCodes(sql: Sql, codes: readonly string[]): Promise<number> {
	const now = Date.now();
	const hashes = await codeHashes(codes);
	await sql.query("DELETE FROM oauth_codes WHERE seen_at < $1", [now - ABANDONED_MS]);
	const { rowCount } = await sql.query(
		"INSERT INTO oauth_codes (code_hash, seen_at) SELECT hash, $2 FROM jsonb_array_elements_text($1::jsonb) AS hash ON CONFLICT DO NOTHING",
		[JSON.stringify(hashes), now],
	);
	return rowCount ?? 0;
}

export async function spendCodes(db: Database, codes: readonly string[]): Promise<void> {
	if (codes.some(Boolean)) await db.system("spend sign-in codes", (sql) => claimCodes(sql, codes));
}

export type OAuthFailure =
	| "provider"
	| "state"
	| "other_browser"
	| "denied"
	| "unreachable"
	| "profile"
	| "email"
	| "unverified"
	| "signups_closed"
	| "elsewhere"
	| "closing";

function failed(reason: OAuthFailure, next = "/"): Redirect {
	return {
		location: `/signin?error=${reason}${next === "/" ? "" : `&next=${encodeURIComponent(next)}`}`,
		cookies: [cookie(STATE_COOKIE, "", { path: "/auth", maxAgeSeconds: 0 })],
	};
}

export interface OAuthCallback {
	provider: string;
	states: readonly string[];
	codes: readonly string[];
	error?: string | undefined;
	stateCookie: string | undefined;
	sessionAccountId?: string | undefined;
	userAgent?: string | undefined;
}

interface ProviderIdentity {
	subject: string;
	email?: string | undefined;
	emailVerified: boolean;
	emailUnread?: "unreachable" | "email" | undefined;
	name?: string | undefined;
	login?: string | undefined;
}

const NO_TOKEN = new Map<string, "state" | "unverified">([
	["bad_verification_code", "state"],
	["invalid_grant", "state"],
	["unverified_user_email", "unverified"],
]);

async function readIdentity(
	config: OAuthConfig,
	provider: OAuthProvider,
	code: string,
	verifier: string,
): Promise<ProviderIdentity | "unreachable" | "profile" | "state" | "unverified"> {
	const endpoint = endpoints(config, provider);
	const ask = async (url: string, init: RequestInit) => {
		try {
			const response = await (config.fetch ?? fetch)(url, { ...init, signal: AbortSignal.timeout(PROVIDER_WAIT_MS) });
			const body = (await response.json().catch(() => undefined)) as unknown;
			const limited =
				response.status === 403 &&
				(response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after"));
			const cutOff = response.ok && body === undefined;
			return {
				status: response.status,
				ok: response.ok,
				busy: response.status >= 500 || response.status === 429 || limited || cutOff,
				body,
			};
		} catch (error) {
			console.error(`sign-in: ${provider} did not answer`, error);
			return undefined;
		}
	};

	const token = await ask(endpoint.token, {
		method: "POST",
		headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			client_id: endpoint.clientId,
			client_secret: endpoint.clientSecret,
			code,
			code_verifier: verifier,
			redirect_uri: callbackUrl(config, provider),
			grant_type: "authorization_code",
		}),
	});
	const grant = token?.body as { access_token?: string; error?: string } | null | undefined;
	if (!token?.ok || !grant?.access_token) {
		if (token) console.error(`sign-in: ${provider} gave no token`, token.status, grant?.error);
		return NO_TOKEN.get(grant?.error ?? "") ?? "unreachable";
	}
	const headers = {
		authorization: `Bearer ${grant.access_token}`,
		accept: "application/json",
		"user-agent": "HeyGofer",
	};

	const answer = await ask(endpoint.profile, { headers });
	if (!answer || answer.busy) return "unreachable";
	const profile = answer.body as Record<string, unknown> | undefined;
	const id = provider === "github" ? profile?.id : (profile?.sub ?? profile?.id);
	if (!answer.ok || !profile || !id) return "profile";
	if (provider === "google")
		return {
			subject: String(id),
			email: typeof profile.email === "string" ? profile.email : undefined,
			emailVerified: profile.email_verified === true || profile.verified_email === true,
			name: typeof profile.name === "string" ? profile.name : undefined,
		};
	const emails = endpoint.emails ? await ask(endpoint.emails, { headers }) : undefined;
	const read = emails?.ok === true && Array.isArray(emails.body);
	if (emails && !read) console.error("sign-in: github gave no readable email list", emails.status);
	const list = (read ? emails.body : []) as { email: string; primary: boolean; verified: boolean }[];
	const primary = list.find((entry) => entry.primary) ?? list[0];
	return {
		subject: String(id),
		email: primary?.email,
		emailVerified: primary?.verified === true,
		emailUnread: read ? undefined : !emails || emails.busy ? "unreachable" : "email",
		name: typeof profile.name === "string" ? profile.name : String(profile.login ?? ""),
		login: typeof profile.login === "string" ? profile.login : undefined,
	};
}

function linkFailed(next: string, provider: OAuthProvider, reason: OAuthFailure): Redirect {
	const url = new URL(next, "https://app.invalid");
	url.searchParams.set("link_error", reason);
	url.searchParams.set("link", provider);
	return {
		location: `${url.pathname}${url.search}`,
		cookies: [cookie(STATE_COOKIE, "", { path: "/auth", maxAgeSeconds: 0 })],
	};
}

export async function completeOAuth(
	db: Database,
	config: OAuthConfig,
	callback: OAuthCallback,
	signedIn?: (accountId: string, provider: OAuthProvider, linked: boolean) => Promise<void>,
	identified?: (
		accountId: string,
		who: Pick<ProviderIdentity, "subject" | "login">,
		provider: OAuthProvider,
	) => Promise<void>,
): Promise<Redirect> {
	const provider = callback.provider as OAuthProvider;
	if (provider !== "github" && provider !== "google") return failed("provider");
	const { states, codes, stateCookie: verifier } = callback;
	const [state = "", code = ""] = [states[0], codes[0]];
	const notFromProvider = states.length > 1 || codes.length > 1 || !/^[!-~]*$/.test(code);
	if (notFromProvider || !verifier || !(await safeEqual(await stateOf(verifier), state))) {
		await spendCodes(db, codes);
		const { rows } = await db.system("cancel sign-in", (sql) =>
			sql.query<{ link_account_id: string | null }>(
				"DELETE FROM oauth_states WHERE state = $1 RETURNING link_account_id",
				[state],
			),
		);
		const link = rows[0]?.link_account_id;
		const back =
			link && link === callback.sessionAccountId
				? linkFailed("/settings/account", provider, "other_browser")
				: failed("other_browser");
		return { ...back, cookies: [] };
	}
	const { stored, firstUse } = await db.system("finish sign-in", async (sql) => {
		const firstUse = !code || (await claimCodes(sql, [code])) === 1;
		const { rows } = await sql.query<{ next: string; created_at: string; link_account_id: string | null }>(
			"DELETE FROM oauth_states WHERE state = $1 AND provider = $2 RETURNING next, created_at, link_account_id",
			[state, provider],
		);
		return { stored: rows[0], firstUse };
	});
	if (!stored) return failed("state");
	const linking = stored.link_account_id ?? undefined;
	if (linking && callback.sessionAccountId !== linking) return failed("state", stored.next);
	const refuse = (reason: OAuthFailure) =>
		linking ? linkFailed(stored.next, provider, reason) : failed(reason, stored.next);
	if (Date.now() - Number(stored.created_at) > STATE_TTL_MS) return refuse("state");
	if (!code) {
		if (callback.error === "access_denied") return refuse("denied");
		console.error(
			`sign-in: ${provider} sent the person back without a code`,
			JSON.stringify(callback.error?.slice(0, 64)),
		);
		return refuse("unreachable");
	}
	if (!firstUse) return refuse("state");

	const identity = await readIdentity(config, provider, code, verifier);
	if (typeof identity === "string") return refuse(identity);
	const comesWith = async (accountId: string) =>
		identified?.(accountId, identity, provider).catch((error: unknown) =>
			console.error("sign-in: what comes with the identity", error),
		);

	if (linking) {
		const result = await db.system("link sign-in", (sql) =>
			linkIdentity(sql, linking, { provider, subject: identity.subject, email: identity.email }),
		);
		if (result === "elsewhere") return refuse("elsewhere");
		if (result === "linked")
			await signedIn?.(linking, provider, true).catch((error: unknown) => console.error("security log", error));
		await comesWith(linking);
		return { location: stored.next, cookies: [cookie(STATE_COOKIE, "", { path: "/auth", maxAgeSeconds: 0 })] };
	}

	let account: AccountRef & { linked: boolean };
	try {
		account = await db.system("sign in", (sql) => accountForIdentity(sql, { provider, ...identity }, config.signups));
	} catch (error) {
		if (error instanceof SignupsClosed) return refuse("signups_closed");
		if (error instanceof EmailUnread) return refuse(identity.emailUnread ?? "email");
		throw error;
	}
	await comesWith(account.accountId);
	const session = await issueSession(db, account.accountId, "web", callback.userAgent).catch((error: unknown) => {
		if (error instanceof AccountClosing) return undefined;
		throw error;
	});
	if (!session) return refuse("closing");
	await signedIn?.(account.accountId, provider, false).catch((error: unknown) => console.error("security log", error));
	const handle = await db.account(account.accountId, (sql) => handleOf(sql, account.accountId));
	const next = handle ? stored.next : `/handle?next=${encodeURIComponent(stored.next)}`;
	return {
		location: next,
		cookies: [sessionCookie(session), cookie(STATE_COOKIE, "", { path: "/auth", maxAgeSeconds: 0 })],
	};
}

export { STATE_COOKIE };
