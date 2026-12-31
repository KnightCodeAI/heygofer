import type { OutgoingMail } from "@heygofer/ports";
import { testServerUrl } from "@heygofer/db/testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { type ApiHarness, browser, consentAtGitHub, linkGitHub, openApiHarness, signInWithGitHub } from "./support/api-harness.ts";

const json = async <T>(response: Response) => (await response.json()) as T;

const OWNER = "owner@example.com";

describe.skipIf(!testServerUrl)("sign-in", () => {
	let harness: ApiHarness;
	let open = "";
	let closed = "";
	const mail: OutgoingMail[] = [];
	const codeFor = (address: string) => /(\d{6})/.exec(mail.filter((sent) => sent.to === address).at(-1)!.text)![1]!;

	beforeAll(async () => {
		harness = await openApiHarness();
		const channels = { mail: { send: async (message: OutgoingMail) => (mail.push(message), message.to.startsWith("gone-") ? { undelivered: "bounced" as const } : message.to.startsWith("listed-") ? { undelivered: "suppressed" as const } : undefined) } };
		open = (await harness.start({ channels })).base;
		closed = (await harness.start({ channels, signups: { open: false, ownerEmail: OWNER } })).base;
	}, 180_000);

	afterAll(async () => {
		await harness?.close();
	});

	it("throttles email codes and counts every guess, even concurrent ones", async () => {
		const client = browser(open);
		const address = `${crypto.randomUUID()}@example.com`;
		expect((await client.post("/auth/email", { email: address })).status).toBe(200);
		expect((await client.post("/auth/email", { email: address })).status).toBe(429);
		const code = codeFor(address);
		const wrong = code === "000000" ? "111111" : "000000";
		const guesses = await Promise.all(Array.from({ length: 6 }, () => client.post("/auth/email/verify", { email: address, code: wrong })));
		expect(guesses.map((guess) => guess.status).toSorted()).toEqual([401, 401, 401, 401, 429, 429]);
		expect((await client.post("/auth/email/verify", { email: address, code })).status).toBe(429);
		const { rows } = await harness.database.query<{ attempts: number }>("SELECT attempts FROM email_codes WHERE email = $1", [address]);
		expect(rows[0]?.attempts).toBe(5);
	});

	it("says after five wrong codes when to try again, sends no code that could not work until then, and says nothing of the account", async () => {
		const client = browser(open);
		const known = `${crypto.randomUUID()}@example.com`;
		await client.post("/auth/email", { email: known });
		expect((await client.post("/auth/email/verify", { email: known, code: codeFor(known) })).status).toBe(200);
		const unknown = `${crypto.randomUUID()}@example.com`;
		const answered = async (address: string) => {
			const asked = Date.now();
			expect((await client.post("/auth/email", { email: address })).status).toBe(200);
			const code = codeFor(address);
			const wrong = code === "000000" ? "111111" : "000000";
			const verify = (entered: string) => client.post("/auth/email/verify", { email: address, code: entered });
			expect((await verify("12345")).status).toBe(401);
			const tries = [];
			for (let i = 0; i < 6; i++) tries.push(await verify(wrong));
			await harness.database.query("UPDATE email_codes SET sent_at = sent_at - 120000 WHERE email = $1", [address]);
			const sent = mail.length;
			const locked = [...tries.slice(4), await verify(code), await verify("12345"), await client.post("/auth/email", { email: address })];
			expect(mail).toHaveLength(sent);
			const bodies = await Promise.all(locked.map((response) => json<{ error: string; retryAt: number }>(response)));
			for (const { retryAt } of bodies) {
				expect(retryAt).toBeGreaterThanOrEqual(asked + 3_600_000);
				expect(retryAt).toBeLessThanOrEqual(Date.now() + 3_600_000);
			}
			await harness.database.query("UPDATE email_codes SET window_start = window_start - 3600000 WHERE email = $1", [address]);
			expect((await client.post("/auth/email", { email: address })).status).toBe(200);
			expect((await client.post("/auth/email/verify", { email: address, code: codeFor(address) })).status).toBe(200);
			return [tries.map((response) => response.status), locked.map((response) => response.status), bodies.map(({ error }) => error)];
		};
		const said = await answered(known);
		expect(said).toEqual([[401, 401, 401, 401, 429, 429], Array(5).fill(429), Array(5).fill("too_many_tries")]);
		expect(await answered(unknown)).toEqual(said);
	});

	it("answers the same for an address that bounces, so nobody can ask it whether a mailbox exists, and tells the log", async () => {
		const lines: string[] = [];
		const logged = vi.spyOn(console, "error").mockImplementation((line: unknown) => void (String(line).startsWith("sign-in mail") && lines.push(String(line))));
		try {
			const answers = await Promise.all(["", "gone-", "listed-"].map(async (prefix) => {
				const response = await browser(open).post("/auth/email", { email: `${prefix}${crypto.randomUUID()}@example.com` });
				return [response.status, await response.json()];
			}));
			expect(answers).toEqual(Array(3).fill([200, { ok: true }]));
		} finally {
			logged.mockRestore();
		}
		expect(lines.map((line) => line.replace(/to \S+:/, "to x:")).sort()).toEqual(["sign-in mail to x: it bounced", "sign-in mail to x: the mail service blocks the address or the sender"]);
		expect(lines.join()).not.toContain("example.com");
	});

	it("lists the account's signed-in devices and signs out one, or every other, but never this one", async () => {
		type Device = { id: string; name: string; current: boolean };
		const address = `${crypto.randomUUID()}@example.com`;
		const signIn = async () => {
			const client = browser(open);
			expect((await client.post("/auth/email", { email: address })).status).toBe(200);
			expect((await client.post("/auth/email/verify", { email: address, code: codeFor(address) })).status).toBe(200);
			return client;
		};
		const laptop = await signIn();
		await harness.database.query("DELETE FROM email_codes WHERE email = $1", [address]);
		const phone = await signIn();
		await harness.database.query("DELETE FROM email_codes WHERE email = $1", [address]);
		const tablet = await signIn();
		const devices = async (client: ReturnType<typeof browser>) => (await json<{ devices: Device[] }>(await client.get("/api/account/devices"))).devices;
		const seen = await devices(laptop);
		expect(seen).toHaveLength(3);
		expect(seen.filter((device) => device.current)).toHaveLength(1);
		const mine = seen.find((device) => device.current)!;
		expect((await laptop.delete(`/api/account/devices/${mine.id}`)).status).toBe(404);
		const phoneId = (await devices(phone)).find((device) => device.current)!.id;
		expect((await laptop.delete(`/api/account/devices/${phoneId}`)).status).toBe(200);
		expect((await phone.get("/api/account")).status).toBe(401);
		expect(await devices(laptop)).toHaveLength(2);
		expect(await json<{ signedOut: number }>(await laptop.post("/api/account/devices/sign-out-others", {}))).toEqual({ signedOut: 1 });
		expect((await tablet.get("/api/account")).status).toBe(401);
		expect((await laptop.get("/api/account")).status).toBe(200);
		const log = (await json<{ events: { text: string }[] }>(await laptop.get("/api/security-events"))).events.map((event) => event.text);
		expect(log).toContain("Signed out 1 other device");
		expect(log.some((text) => text.startsWith("Signed out "))).toBe(true);
	});

	it("accepts the desktop app's sockets from its origin, and still refuses another site's cookie changes", async () => {
		const socket = new WebSocket(`${open.replace(/^http/, "ws")}/api/bots/b-desktop/socket`, { headers: { origin: "app://knightcode" } });
		await new Promise((resolve, reject) => {
			socket.once("open", resolve);
			socket.once("error", reject);
		});
		socket.close();
		const forged = await fetch(`${open}/api/vault`, { method: "POST", headers: { origin: "https://evil.example" } });
		expect(forged.status).toBe(403);
	});

	it("with sign-ups closed, makes an account only for the owner and lets existing accounts in", async () => {
		const accounts = async () => Number((await harness.database.query<{ n: string }>("SELECT count(*) AS n FROM accounts")).rows[0]!.n);
		const before = await accounts();

		const stranger = `${crypto.randomUUID()}@example.com`;
		const refused = await browser(closed).post("/auth/email", { email: stranger });
		expect(refused.status).toBe(403);
		expect(await refused.json()).toEqual({ error: "signups_closed" });
		expect(mail.some((sent) => sent.to === stranger)).toBe(false);
		expect(await signInWithGitHub(browser(closed))).toBe("/signin?error=signups_closed");
		expect(await accounts()).toBe(before);

		const owner = browser(closed);
		expect((await owner.post("/auth/email", { email: OWNER })).status).toBe(200);
		expect((await owner.post("/auth/email/verify", { email: OWNER, code: codeFor(OWNER) })).status).toBe(200);
		expect(await accounts()).toBe(before + 1);

		const member = `${crypto.randomUUID()}@example.com`;
		const made = await json<{ accountId: string }>(await browser(open).post("/__dev/session", { email: member }));
		expect(await signInWithGitHub(browser(open))).toBe("/handle?next=%2F");
		const returning = browser(closed);
		expect((await returning.post("/auth/email", { email: member })).status).toBe(200);
		expect((await returning.post("/auth/email/verify", { email: member, code: codeFor(member) })).status).toBe(200);
		expect((await json<{ id: string }>(await returning.get("/api/account"))).id).toBe(made.accountId);
		expect(await signInWithGitHub(browser(closed))).toBe("/handle?next=%2F");
		expect(await accounts()).toBe(before + 3);
	});

	it("on a server with no mail service, writes the owner's code to its log and shows only the sign-in it has", async () => {
		const bare = (await harness.start({ signups: { open: false, ownerEmail: OWNER } })).base;
		expect(await json(await fetch(`${bare}/auth/options`))).toEqual({ github: true, google: false, mail: false, mailDomain: "bots.knightcode.dev" });
		expect(await json(await fetch(`${open}/auth/options`))).toEqual({ github: true, google: false, mail: true, mailDomain: "bots.knightcode.dev" });
		await harness.database.query("DELETE FROM email_codes WHERE email = $1", [OWNER]);
		const logged = vi.spyOn(console, "log").mockImplementation(() => undefined);
		const owner = browser(bare);
		let line = "";
		try {
			expect((await owner.post("/auth/email", { email: OWNER })).status).toBe(200);
			line = logged.mock.calls.map((call) => String(call[0])).find((text) => text.includes(OWNER)) ?? "";
		} finally {
			logged.mockRestore();
		}
		expect(line).toMatch(/^No mail service is set up/);
		expect((await owner.post("/auth/email/verify", { email: OWNER, code: /(\d{6})/.exec(line)![1] })).status).toBe(200);
		expect((await owner.get("/api/account")).status).toBe(200);
	});

	it("keeps where the person was going when GitHub's sign-in fails, and says which way it failed", async () => {
		await harness.database.query("DELETE FROM identities WHERE provider = 'github'");
		const accounts = async () => Number((await harness.database.query<{ n: string }>("SELECT count(*) AS n FROM accounts")).rows[0]!.n);
		let broken = "";
		const oauthFetch: typeof fetch = async (url, init) => {
			if (broken === "down" && String(url).endsWith("/access_token")) throw new TypeError("fetch failed");
			if (broken === "unverified" && String(url).endsWith("/access_token")) return Response.json({ error: "unverified_user_email" });
			if (broken === "expired" && String(url).endsWith("/access_token")) return Response.json({ error: "bad_verification_code" });
			if (String(url).endsWith("/user/emails")) {
				if (broken === "emails") return new Response("<html>Unicorn!</html>", { status: 502 });
				if (broken === "limited") return Response.json({ message: "API rate limit exceeded" }, { status: 403, headers: { "x-ratelimit-remaining": "0" } });
				if (broken === "secondary") return Response.json({ message: "You have exceeded a secondary rate limit" }, { status: 403, headers: { "retry-after": "60" } });
				if (broken === "garbled") return new Response('[{"email":"ada@ex', { status: 200 });
				if (broken === "barred") return Response.json({ message: "Resource not accessible by integration" }, { status: 403 });
			}
			return fetch(url, init);
		};
		const flaky = (await harness.start({ oauthFetch })).base;
		const goal = "/auth/desktop?state=abcdefghijklmnopqrstuv";
		const kept = `&next=${encodeURIComponent(goal)}`;
		const refused = async (client: ReturnType<typeof browser>, start: Response) => {
			const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
			return (await client.get(`/auth/github/callback?error=access_denied&state=${state}`)).headers.get("location");
		};
		const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
		try {
			const before = await accounts();
			const person = browser(flaky);
			expect(await refused(person, await person.get(`/auth/github?next=${encodeURIComponent(goal)}`))).toBe(`/signin?error=denied${kept}`);
			broken = "down";
			expect(await signInWithGitHub(person, goal)).toBe(`/signin?error=unreachable${kept}`);
			broken = "expired";
			expect(await signInWithGitHub(person, goal)).toBe(`/signin?error=state${kept}`);
			for (const [why, reason] of [["emails", "unreachable"], ["limited", "unreachable"], ["secondary", "unreachable"], ["garbled", "unreachable"], ["barred", "email"], ["unverified", "unverified"]] as const) {
				broken = why;
				expect(await signInWithGitHub(person, goal), why).toBe(`/signin?error=${reason}${kept}`);
			}
			expect(await accounts()).toBe(before);

			broken = "";
			const slow = await person.get(`/auth/github?next=${encodeURIComponent(goal)}`);
			expect(slow.headers.get("set-cookie")).toMatch(/kb_oauth=.*Max-Age=3600/);
			await harness.database.query("UPDATE oauth_states SET created_at = created_at - 11 * 60 * 1000");
			expect(await refused(person, slow)).toBe(`/signin?error=state${kept}`);
			await harness.database.query("INSERT INTO oauth_states (state, provider, next, created_at) VALUES ('abandoned', 'github', '/', 1)");
			logged.mockClear();
			const forged = await person.get("/auth/github");
			await person.get(`/auth/github/callback?state=${new URL(forged.headers.get("location")!).searchParams.get("state")}&error=${encodeURIComponent(`x\nNo mail service is set up`)}`);
			expect(logged.mock.calls.flat().join(" ")).toContain('"x\\nNo mail service is set up"');
			expect((await harness.database.query("SELECT 1 FROM oauth_states WHERE state = 'abandoned'")).rows).toEqual([]);

			const member = browser(flaky);
			await member.post("/__dev/session", { email: `${crypto.randomUUID()}@example.com` });
			expect(await json(await member.get("/api/account/sign-in"))).toMatchObject({ linkable: ["github"] });
			expect(await refused(member, await member.submit("/auth/github/link"))).toBe("/settings/account?link_error=denied&link=github");
			broken = "down";
			expect(await linkGitHub(member)).toBe("/settings/account?link_error=unreachable&link=github");
			broken = "barred";
			expect(await linkGitHub(member)).toBe("/settings/account");
			const again = browser(flaky);
			expect(await signInWithGitHub(again)).toBe("/handle?next=%2F");
			expect((await json<{ id: string }>(await again.get("/api/account"))).id).toBe((await json<{ id: string }>(await member.get("/api/account"))).id);
		} finally {
			logged.mockRestore();
		}
	});

	it("lets a sign-in's code be used only by the browser that started it", async () => {
		const challenges = new Map<string, string>();
		const fetched: string[] = [];
		const oauthFetch: typeof fetch = async (url, init) => {
			fetched.push(String(url));
			if (String(url).endsWith("/access_token")) {
				const sent = new URLSearchParams(String(init?.body));
				const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sent.get("code_verifier") ?? ""));
				if (Buffer.from(digest).toString("base64url") !== challenges.get(sent.get("code")!)) return Response.json({ error: "bad_verification_code" });
			}
			return fetch(url, init);
		};
		const guarded = (await harness.start({ oauthFetch })).base;
		const started = async (client: ReturnType<typeof browser>) => {
			const start = await client.get("/auth/github?next=/");
			const asked = new URL(start.headers.get("location")!).searchParams;
			expect(asked.get("code_challenge_method")).toBe("S256");
			return { start, state: asked.get("state")!, challenge: asked.get("code_challenge")! };
		};
		const victim = browser(guarded);
		const theirs = await started(victim);
		const back = await consentAtGitHub(theirs.start);
		challenges.set(back.searchParams.get("code")!, theirs.challenge);

		const thief = browser(guarded);
		const own = await started(thief);
		const stolen = await thief.get(`/auth/github/callback?state=${own.state}&code=${back.searchParams.get("code")}`);
		expect(stolen.headers.get("location")).toBe("/signin?error=state");
		expect((await thief.get("/api/account")).status).toBe(401);
		const named = browser(guarded);
		await started(named);
		expect((await named.get(`${back.pathname}${back.search}`)).headers.get("location")).toBe("/signin?error=other_browser");
		expect((await victim.get(`${back.pathname}${back.search}`)).headers.get("location")).toBe("/signin?error=state");
		expect((await victim.get("/api/account")).status).toBe(401);

		const starter = browser(guarded);
		const handedOver = {
			"without its state": (code: string) => `/auth/github/callback?code=${code}`,
			"with another state": (code: string) => `/auth/github/callback?state=made-up&code=${code}`,
			"with an empty code before it": (code: string) => `/auth/github/callback?code=&code=${code}`,
			"after many other codes": (code: string) => `/auth/github/callback?${Array.from({ length: 40 }, (_, i) => `code=junk${i}&`).join("")}code=${code}`,
			"before many other codes": (code: string) => `/auth/github/callback?code=${code}${Array.from({ length: 40 }, (_, i) => `&code=junk${i}`).join("")}`,
			"with an encoded name before it": (code: string) => `/auth/github/callback?c%6Fde=junk&code=${code}`,
			"under the callback, after a junk code": (code: string) => `/auth/github/callback/x?code=junk&code=${code}`,
			"under the callback, after another code": (code: string) => `/auth/github/callback/x?code=&code=${code}`,
			"to an address under the callback": (code: string, state: string) => `/auth/github/callback/x?state=${state}&code=${code}`,
		};
		for (const [how, address] of Object.entries(handedOver)) {
			const planned = await started(starter);
			const approved = await consentAtGitHub(planned.start);
			const code = approved.searchParams.get("code")!;
			challenges.set(code, planned.challenge);
			const person = browser(guarded);
			const { state } = await started(person);
			const cookie = person.cookie();
			await person.get(address(code, planned.state));
			expect(person.cookie(), how).toBe(cookie);
			expect((await starter.get(`${approved.pathname}${approved.search}`)).headers.get("location"), how).toBe("/signin?error=state");
			expect((await starter.get("/api/account")).status, how).toBe(401);
			expect((await harness.database.query("SELECT 1 FROM oauth_states WHERE state = $1", [state])).rows, how).toHaveLength(1);
		}
		for (const [how, change] of [
			["with a space after the code", (code: string) => `${code}%20`],
			["in capitals", (code: string) => code.toUpperCase()],
			["with a mark in it", (code: string) => `${code}.`],
		] as const) {
			const planned = await started(starter);
			const approved = await consentAtGitHub(planned.start);
			const code = approved.searchParams.get("code")!;
			challenges.set(code, planned.challenge);
			await browser(guarded).get(`/auth/github/callback?code=${code}`);
			const asked = fetched.length;
			const answer = await starter.get(`/auth/github/callback?state=${planned.state}&code=${change(code)}`);
			expect(answer.headers.get("location"), how).toMatch(/error=(state|other_browser)$/);
			expect(fetched.length, how).toBe(asked);
		}
		await harness.database.query("DELETE FROM oauth_codes");
		const many = Array.from({ length: 1_300 }, (_, i) => `code=c${i}`);
		const floods = await Promise.all([many, [...many].reverse(), many, [...many].reverse()].map((codes) => starter.get(`/auth/x?${codes.join("&")}`)));
		expect(floods.map((answer) => answer.status)).toEqual([404, 404, 404, 404]);
		expect((await harness.database.query("SELECT 1 FROM oauth_codes")).rows).toHaveLength(16);
		await harness.database.query("UPDATE oauth_codes SET seen_at = 0");

		const first = await started(victim);
		const lateTab = await consentAtGitHub(first.start);
		const second = await started(victim);
		const lastTab = await consentAtGitHub(second.start);
		challenges.set(lastTab.searchParams.get("code")!, second.challenge);
		expect((await victim.get(`${lateTab.pathname}${lateTab.search}`)).headers.get("location")).toBe("/signin?error=other_browser");
		expect((await harness.database.query("SELECT 1 FROM oauth_codes WHERE seen_at = 0")).rows).toEqual([]);
		expect((await victim.get(`${lastTab.pathname}${lastTab.search}`)).headers.get("location")).toBe("/handle?next=%2F");
		expect((await victim.get("/api/account")).status).toBe(200);

		const link = await victim.submit("/auth/github/link");
		await victim.get("/auth/github");
		const linked = await consentAtGitHub(link);
		expect((await victim.get(`${linked.pathname}${linked.search}`)).headers.get("location")).toBe("/settings/account?link_error=other_browser&link=github");
	});

	it("links a GitHub sign-in to the signed-in account from settings, whatever its email, and never moves one", async () => {
		await harness.database.query("DELETE FROM identities WHERE provider = 'github'");
		const owner = browser(open);
		const { accountId } = await json<{ accountId: string }>(await owner.post("/__dev/session", { email: `${crypto.randomUUID()}@example.com` }));
		const methods = async (client: ReturnType<typeof browser>) =>
			(await json<{ methods: { kind: string }[] }>(await client.get("/api/account/sign-in"))).methods.map((method) => method.kind);
		expect(await methods(owner)).not.toContain("github");
		expect(await linkGitHub(owner)).toBe("/settings/account");
		expect((await json<{ id: string }>(await owner.get("/api/account"))).id).toBe(accountId);
		expect(await methods(owner)).toContain("github");
		const events = (await json<{ events: { text: string }[] }>(await owner.get("/api/security-events"))).events.map((event) => event.text);
		expect(events).toContain("Linked GitHub sign-in to your account");
		const later = browser(open);
		expect(await signInWithGitHub(later)).toBe("/handle?next=%2F");
		expect((await json<{ id: string }>(await later.get("/api/account"))).id).toBe(accountId);
		const other = browser(open);
		await other.post("/__dev/session", { email: `${crypto.randomUUID()}@example.com` });
		expect(await linkGitHub(other)).toBe("/settings/account?link_error=elsewhere&link=github");
		expect(await methods(other)).not.toContain("github");
		expect((await browser(open).submit("/auth/github/link")).headers.get("location")).toBe("/signin?next=%2Fsettings%2Faccount");
		const forged = await fetch(`${open}/auth/github/link`, { method: "POST", headers: { origin: "https://evil.example", cookie: owner.cookie() }, redirect: "manual" });
		expect(forged.status).toBe(403);
	});
});
