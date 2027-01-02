import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";

const held = vi.hoisted(() => ({
	name: undefined as string | undefined,
	only: undefined as string | undefined,
	unwritable: undefined as string | undefined,
	full: undefined as string | undefined,
}));
vi.mock("node:fs", async (real) => {
	const actual = await real<typeof fs>();
	return {
		...actual,
		rmSync: ((path, options) => {
			if ((held.name && String(path).includes(held.name)) || String(path) === held.only)
				throw Object.assign(new Error(`EBUSY: resource busy or locked, unlink '${path}'`), { code: "EBUSY" });
			actual.rmSync(path, options);
		}) as typeof fs.rmSync,
		writeFileSync: ((path, data, options) => {
			if (held.unwritable && String(path).includes(held.unwritable))
				throw Object.assign(new Error(`EBUSY: resource busy or locked, open '${path}'`), { code: "EBUSY" });
			if (held.full && String(path).includes(held.full)) {
				actual.writeFileSync(path, String(data).slice(0, String(data).length / 2), options);
				throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
			}
			actual.writeFileSync(path, data, options);
		}) as typeof fs.writeFileSync,
	};
});
vi.mock("node:dns/promises", async (real) => {
	const actual = await real<typeof import("node:dns/promises")>();
	return {
		...actual,
		lookup: (async (host: string, options: object) =>
			host === "two-addresses.test"
				? [
						{ address: "::1", family: 6 },
						{ address: "127.0.0.1", family: 4 },
					]
				: actual.lookup(host, options as never)) as typeof actual.lookup,
	};
});
import {
	ComputerLink,
	connectComputerLink,
	fitted,
	LINK_FRAME_BYTES,
	handleExec,
	type LinkSettings,
	type LinkSocket,
	LocalComputerPolicy,
	runInShell,
} from "../src/main/computer-link.ts";
import { browserInteraction, connectProviders } from "../src/main/connect.ts";
import { egressAllowed } from "../src/main/egress-proxy.ts";
import { handleHost } from "../src/main/host.ts";
import { BotsSession } from "../src/main/session.ts";

let dir: string | undefined;
afterEach(() => {
	held.name = held.only = undefined;
	held.unwritable = undefined;
	held.full = undefined;
	if (dir) rmSync(dir, { recursive: true, force: true });
	dir = undefined;
});

test("connecting providers to the cloud leaves the local credential store byte-identical", async () => {
	dir = mkdtempSync(join(tmpdir(), "kc-bots-link-"));
	const local = join(dir, "auth.json");
	writeFileSync(
		local,
		JSON.stringify({
			anthropic: { type: "oauth", access: "local-access", refresh: "local-refresh", expires: 1 },
			openai: { type: "api_key", key: "sk-local" },
		}),
	);
	const before = readFileSync(local);
	const uploads: { token: string; credential: unknown }[] = [];
	const results = await connectProviders(
		[
			{ id: "anthropic", kind: "oauth" },
			{ id: "openai", kind: "api_key" },
			{ id: "github-copilot", kind: "oauth" },
			{ id: "xai-broken", kind: "oauth" },
		],
		{
			login: async (sink, providerId) => {
				if (providerId === "xai-broken") throw new Error("cancelled in the browser");
				const credential = { type: "oauth", access: "cloud-access", refresh: "cloud-refresh", expires: 2 } as never;
				await sink.modify(providerId, async () => credential);
				return credential;
			},
			enroll: async (providerId) => ({ token: `enroll-${providerId}` }),
			upload: async (token, credential) => void uploads.push({ token, credential }),
			localApiKey: async (providerId) =>
				(JSON.parse(readFileSync(local, "utf8")) as Record<string, { key?: string }>)[providerId]?.key,
		},
	);
	expect(readFileSync(local).equals(before)).toBe(true);
	expect(results).toEqual([
		{ provider: "anthropic", status: "connected" },
		{ provider: "openai", status: "connected" },
		{ provider: "github-copilot", status: "connected" },
		{ provider: "xai-broken", status: "failed", error: "cancelled in the browser" },
	]);
	expect(JSON.stringify(uploads)).not.toContain("local-access");
	expect(uploads.map((upload) => upload.token)).toEqual(["enroll-anthropic", "enroll-openai", "enroll-github-copilot"]);
});

test("a cloud sign-in runs in the browser, and asks the owner only its text questions", async () => {
	const opened: string[] = [];
	const codes: string[] = [];
	const questions: unknown[] = [];
	const controller = new AbortController();
	const interaction = browserInteraction({
		open: (url) => opened.push(url),
		showCode: (code) => codes.push(code),
		ask: async (question) => {
			questions.push(question);
			return "company.ghe.com";
		},
		signal: controller.signal,
	});
	interaction.notify({ type: "auth_url", url: "https://example.com/authorize" });
	interaction.notify({ type: "device_code", userCode: "ABCD-1234", verificationUri: "https://example.com/device" });
	expect(opened).toEqual(["https://example.com/authorize", "https://example.com/device"]);
	expect(codes).toEqual(["ABCD-1234"]);
	const options = [
		{ id: "browser", label: "Browser" },
		{ id: "device", label: "Device code" },
	];
	await expect(interaction.prompt({ type: "select", message: "How?", options })).resolves.toBe("browser");
	await expect(
		interaction.prompt({ type: "text", message: "Enterprise domain", placeholder: "company.ghe.com" }),
	).resolves.toBe("company.ghe.com");
	expect(questions).toEqual([{ message: "Enterprise domain", placeholder: "company.ghe.com" }]);
	await expect(interaction.prompt({ type: "secret", message: "Key" })).rejects.toThrow(/cannot be answered/);
	const pasted = interaction.prompt({ type: "manual_code", message: "Paste the code" });
	controller.abort(new Error("timed out"));
	await expect(pasted).rejects.toThrow("timed out");
});

test("the egress proxy reaches public hosts only, unless a private host is authorized", () => {
	const policy = { authorizedHosts: [] };
	expect(egressAllowed("127.0.0.1", 80, [], policy)).toBe(false);
	expect(egressAllowed("192.168.1.10", 80, [], policy)).toBe(false);
	expect(egressAllowed("169.254.169.254", 80, [], policy)).toBe(false);
	expect(egressAllowed("rebind.example", 443, ["93.184.216.34", "10.0.0.5"], policy)).toBe(false);
	expect(egressAllowed("localhost", 443, ["93.184.216.34"], policy)).toBe(false);
	expect(egressAllowed("example.com", 443, ["93.184.216.34"], policy)).toBe(true);
	expect(egressAllowed("nas.home", 5000, ["192.168.1.10"], { authorizedHosts: ["nas.home:5000"] })).toBe(true);
});

test("a command asks once per session, then runs under Allow on this computer", async () => {
	const policy = new LocalComputerPolicy();
	const asked: string[] = [];
	const ran: string[] = [];
	let answer: "allow" | "allow-on-this-computer" | "deny" = "deny";
	const deps = {
		ask: async ({ command }: { command: string }) => (asked.push(command), answer),
		run: async (command: string) => (ran.push(command), { output: "ok", exitCode: 0 }),
	};
	const exec = (id: string, session: string, command: string) =>
		handleExec({ id, botId: "b", session, command }, policy, deps);
	expect(await exec("1", "s1", "rm -rf ~")).toEqual({ kind: "exec-result", id: "1", refused: true });
	answer = "allow-on-this-computer";
	expect(await exec("2", "s1", "ls")).toEqual({ kind: "exec-result", id: "2", output: "ok", exitCode: 0 });
	expect(await exec("3", "s2", "pwd")).toMatchObject({ output: "ok" });
	expect(asked).toEqual(["rm -rf ~", "ls"]);
	expect(ran).toEqual(["ls", "pwd"]);
	policy.reset();
	await exec("4", "s3", "whoami");
	expect(asked).toHaveLength(3);
});

test("computer access is off by default, needs the native confirmation, and closes the socket when revoked", async () => {
	let settings: LinkSettings = {};
	let confirm = false;
	const sockets: { closed: boolean }[] = [];
	const link = new ComputerLink({
		settings: { read: () => settings, write: (next) => void (settings = next) },
		account: () => "a1",
		confirm: async (message) => (expect(message).toMatch(/full access/), confirm),
		open: async () => {
			const socket = { closed: false, close: () => void (socket.closed = true) };
			sockets.push(socket);
			return socket;
		},
	});
	await link.start();
	expect(sockets).toHaveLength(0);
	expect(await link.enable()).toBe(false);
	expect(link.enabled).toBe(false);
	confirm = true;
	expect(await link.enable()).toBe(true);
	link.disable();
	expect(link.enabled).toBe(false);
	expect(sockets[0]!.closed).toBe(true);
});

test("a link that drops connects again by itself while access is on, and not after it is revoked", async () => {
	let settings: LinkSettings = { onFor: "a1" };
	const drops: (() => void)[] = [];
	let failNext = false;
	const link = new ComputerLink({
		settings: { read: () => settings, write: (next) => void (settings = next) },
		account: () => "a1",
		confirm: async () => true,
		retryMs: 5,
		open: async (dropped) => {
			if (failNext) {
				failNext = false;
				throw new Error("offline");
			}
			drops.push(dropped);
			return { close: () => {} };
		},
	});
	const settle = () => new Promise((resolve) => setTimeout(resolve, 40));
	await link.start();
	expect(drops).toHaveLength(1);
	drops[0]!();
	await settle();
	expect(drops).toHaveLength(2);
	failNext = true;
	drops[1]!();
	await settle();
	expect(drops).toHaveLength(3);
	drops[0]!();
	await settle();
	expect(drops).toHaveLength(3);
	link.disable();
	drops[2]!();
	await settle();
	expect(drops).toHaveLength(3);
});

test("the session is kept only through the keychain", async () => {
	const root = mkdtempSync(join(tmpdir(), "kc-bots-session-"));
	dir = root;
	const keychain = (available: boolean) => ({
		isEncryptionAvailable: () => available,
		encryptString: (text: string) => Buffer.from([...Buffer.from(text)].map((byte) => byte ^ 0x5a)),
		decryptString: (data: Buffer) => Buffer.from([...data].map((byte) => byte ^ 0x5a)).toString(),
	});
	expect(() => new BotsSession({ path: join(root, "no", "session"), keychain: keychain(false) }).save("tok")).toThrow(
		/keychain/,
	);
	const session = new BotsSession({
		path: join(root, "session"),
		keychain: keychain(true),
		fetch: (async (_url: string, init: RequestInit) =>
			Response.json({ ticket: `t-for-${new Headers(init.headers).get("authorization")}`, expiresAt: 1 })) as never,
	});
	session.save("session-token");
	expect(readFileSync(join(root, "session")).toString()).not.toContain("session-token");
	expect(await session.ticket("socket")).toEqual({ ticket: "t-for-Bearer session-token", expiresAt: 1 });
});

test("a provider sign-in in the app stops at its question and goes on with the owner's answer", async () => {
	const { DesktopBots } = await import("../src/main/desktop-bots.ts");
	const root = mkdtempSync(join(tmpdir(), "kc-bots-desktop-"));
	dir = root;
	const bots = new DesktopBots({
		dir: root,
		keychain: { isEncryptionAvailable: () => true, encryptString: Buffer.from, decryptString: String } as never,
		openExternal: async () => undefined,
		showCode: () => undefined,
	});
	const asked = { question: { message: "GitHub Enterprise URL/domain (blank for github.com)", placeholder: "company.ghe.com" } };
	expect(await bots.connectProvider("github-copilot")).toEqual(asked);
	const ended = bots.providerEnded("github-copilot");
	await expect(bots.answerProvider("github-copilot", "not a domain!")).rejects.toThrow(
		"Invalid GitHub Enterprise URL/domain",
	);
	await expect(ended).rejects.toThrow("Invalid GitHub Enterprise URL/domain");
	await expect(bots.providerEnded("github-copilot")).resolves.toBeUndefined();
	expect(await bots.connectProvider("github-copilot")).toEqual(asked);
	const cancelled = bots.providerEnded("github-copilot");
	bots.cancelProvider("github-copilot");
	await expect(cancelled).rejects.toThrow("Sign-in cancelled");
	await expect(bots.answerProvider("github-copilot", "")).rejects.toThrow("not waiting for an answer");
	await expect(bots.answerProvider("github-copilot", "")).rejects.toThrow("not waiting for an answer");
	const reached: string[] = [];
	vi.stubGlobal("fetch", async (url: string | URL) => {
		reached.push(String(url));
		throw new Error("offline");
	});
	try {
		expect(await bots.connectProvider("github-copilot")).toEqual(asked);
		await expect(bots.answerProvider("github-copilot", "company.ghe.com")).rejects.toThrow();
		expect(reached[0]).toBe("https://company.ghe.com/login/device/code");
	} finally {
		vi.unstubAllGlobals();
	}
}, 60_000);

test("signs in to HeyGofer through the browser, keeping the session encrypted and handing out tickets", async () => {
	const { DesktopBots } = await import("../src/main/desktop-bots.ts");
	const root = mkdtempSync(join(tmpdir(), "kc-bots-desktop-"));
	dir = root;
	const opened: string[] = [];
	const calls: { url: string; authorization: string | null; body: string }[] = [];
	const fakeFetch = (async (url: string, init: RequestInit) => {
		calls.push({ url, authorization: new Headers(init.headers).get("authorization"), body: String(init.body ?? "") });
		if (url.endsWith("/auth/desktop/exchange")) return Response.json({ token: "desktop-session", accountId: "acc-1" });
		if (url.includes("/api/favicon/"))
			return new Response("x", { headers: { "cache-control": "private, max-age=86400", etag: '"v1"', "set-cookie": "a=b" } });
		return Response.json({ ticket: "api-ticket", expiresAt: 1 });
	}) as never;
	const keychain = {
		isEncryptionAvailable: () => true,
		encryptString: (text: string) => Buffer.from([...Buffer.from(text)].map((byte) => byte ^ 0x2a)),
		decryptString: (data: Buffer) => Buffer.from([...data].map((byte) => byte ^ 0x2a)).toString(),
	};
	const bots = new DesktopBots({
		dir: root,
		keychain,
		openExternal: async (url) => void opened.push(url),
		showCode: () => undefined,
		fetch: fakeFetch,
	});
	expect(bots.status().signedIn).toBe(false);
	const signedIn = bots.signIn();
	const state = new URL(opened[0]!).searchParams.get("state")!;
	expect(opened[0]).toMatch(/\/auth\/desktop\?state=/);
	await bots.complete("heygofer://signin?code=stolen&state=not-ours");
	expect(calls).toEqual([]);
	await bots.complete(`heygofer://signin?code=good&state=${state}`);
	expect(await signedIn).toMatchObject({ signedIn: true, accountId: "acc-1" });
	expect(readFileSync(join(root, "bots-session")).toString()).not.toContain("desktop-session");
	expect(await bots.ticket("api")).toEqual({ ticket: "api-ticket", expiresAt: 1 });
	expect(calls.at(-1)).toMatchObject({
		authorization: "Bearer desktop-session",
		body: JSON.stringify({ scope: "api" }),
	});
	const icon = await bots.file("/api/favicon/example.com");
	expect(["cache-control", "etag", "set-cookie"].map((name) => icon.headers.get(name))).toEqual(["private, max-age=86400", '"v1"', null]);
	const signingOut = bots.signOut();
	expect(bots.status().signedIn).toBe(false);
	await signingOut;
	expect(calls.at(-1)).toMatchObject({
		url: expect.stringMatching(/\/auth\/sign-out$/),
		authorization: "Bearer desktop-session",
	});

	const deaf = new DesktopBots({
		dir: root,
		keychain,
		openExternal: () => Promise.reject(new Error("no browser")),
		showCode: () => undefined,
		fetch: fakeFetch,
	});
	const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
	try {
		await expect(deaf.signIn()).rejects.toThrow("Your browser could not be opened.");
	} finally {
		logged.mockRestore();
	}
});

test("asks its server for no other address than a file or an icon", async () => {
	const { DesktopBots } = await import("../src/main/desktop-bots.ts");
	dir = mkdtempSync(join(tmpdir(), "kc-bots-desktop-"));
	const asked: string[] = [];
	const bots = new DesktopBots({
		dir,
		keychain: { isEncryptionAvailable: () => false, encryptString: (text) => Buffer.from(text), decryptString: (data) => data.toString() },
		openExternal: async () => undefined,
		showCode: () => undefined,
		fetch: (async (url: string) => {
			asked.push(url);
			return new Response("x");
		}) as never,
	});
	for (const path of ["\\..\\..\\auth\\x", "a/../../auth/x", "a?b", "a#b"])
		expect((await bots.file(`/api/favicon/${path}`)).status).toBe(404);
	expect((await bots.file("/api/files/..\\..\\auth\\x/content")).status).toBe(404);
	expect(asked).toEqual([]);
});

async function signedOutApp(
	answer: (url: string) => Response | Promise<Response>,
	keychain = true,
	restarted?: { origin?: string },
) {
	const { DesktopBots } = await import("../src/main/desktop-bots.ts");
	if (!restarted) dir = mkdtempSync(join(tmpdir(), "kc-bots-desktop-"));
	const states: string[] = [];
	const calls: string[] = [];
	const bots = new DesktopBots({
		dir: dir!,
		...restarted,
		keychain: { isEncryptionAvailable: () => keychain, encryptString: Buffer.from, decryptString: String } as never,
		openExternal: async (url) => void states.push(new URL(url).searchParams.get("state") ?? url),
		showCode: () => undefined,
		fetch: (async (url: string | URL, init: RequestInit) => {
			calls.push(`${new URL(String(url)).pathname} ${new Headers(init.headers).get("authorization")}`);
			return answer(new URL(String(url)).pathname);
		}) as never,
	});
	const link = (code: string) => bots.complete(`heygofer://signin?code=${code}&state=${states[0]}`);
	return { bots, states, calls, link };
}

const exchanged = (token: string, accountId: string) => Response.json({ token, accountId });

test("opening the browser again keeps the sign-in begun in the first tab", async () => {
	const { bots, states, calls, link } = await signedOutApp(() => exchanged("one", "acc-1"));
	const first = bots.signIn();
	const second = bots.signIn();
	expect(states).toHaveLength(2);
	expect(new Set(states).size).toBe(1);
	await Promise.all([link("from-the-first-tab"), link("from-the-second-tab")]);
	expect(await Promise.all([first, second])).toMatchObject([{ accountId: "acc-1" }, { accountId: "acc-1" }]);
	expect(calls).toEqual(["/auth/desktop/exchange null"]);
	expect(await bots.signIn()).toMatchObject({ signedIn: true });
	expect(states).toHaveLength(2);
});

test("a tab whose code expired leaves the wait to the other tabs, and the last one ends it", async () => {
	const { bots, states, calls, link } = await signedOutApp((path) => {
		if (path === "/auth/sign-out") return Response.json({ ok: true });
		return calls.length === 2 ? exchanged("one", "acc-1") : Response.json({}, { status: 401 });
	});
	const presses = [bots.signIn(), bots.signIn()];
	expect(await Promise.all([link("expired"), link("good")])).toEqual([false, true]);
	expect(await Promise.all(presses)).toMatchObject([{ signedIn: true }, { signedIn: true }]);
	await bots.signOut();
	const again = bots.signIn();
	const ended = expect(again).rejects.toThrow("That sign-in took too long");
	await bots.complete(`heygofer://signin?code=expired&state=${states.at(-1)}`);
	await ended;
});

test("the same expired link twice, or a server that fails once, does not end the wait of another tab", async () => {
	const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
	try {
		const refused = (status: number) => Response.json({}, { status });
		const answers = [refused(401), refused(401), refused(502), refused(401), exchanged("one", "acc-1")];
		const { bots, link } = await signedOutApp(() => answers.shift()!);
		const presses = [bots.signIn(), bots.signIn(), bots.signIn()];
		const sent = [];
		for (const code of ["expired", "expired", "unlucky", "unlucky", "good"]) sent.push(await link(code));
		expect(sent).toEqual([false, false, false, false, true]);
		expect(await Promise.all(presses)).toHaveLength(3);
	} finally {
		logged.mockRestore();
	}
});

test("pressing Sign in while a code is checked opens the browser again when that code had expired", async () => {
	const answer = Promise.withResolvers<Response>();
	const { bots, states, link } = await signedOutApp(() => (states.length === 1 ? answer.promise : exchanged("one", "acc-1")));
	const first = expect(bots.signIn()).rejects.toThrow("That sign-in took too long");
	void link("expired");
	const second = bots.signIn();
	answer.resolve(Response.json({}, { status: 401 }));
	await first;
	await expect.poll(() => states.length).toBe(2);
	await bots.complete(`heygofer://signin?code=good&state=${states[1]}`);
	expect(await second).toMatchObject({ signedIn: true });
});

test.each([
	["an account being deleted", true, "is being deleted"],
	["a session that cannot be kept", false, "keychain is not available"],
])("pressing Sign in while a code is checked opens nothing more after %s", async (_case, keychain, said) => {
	const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
	try {
		const answer = Promise.withResolvers<Response>();
		const { bots, states, link } = await signedOutApp(
			(path) => (path === "/auth/desktop/exchange" ? answer.promise : Response.json({ ok: true })),
			keychain,
		);
		const presses = [bots.signIn()];
		void link("good");
		presses.push(bots.signIn());
		const ended = Promise.all(presses.map((press) => expect(press).rejects.toThrow(said)));
		answer.resolve(keychain ? Response.json({}, { status: 409 }) : exchanged("unkept", "acc-1"));
		await ended;
		expect(states).toHaveLength(1);
	} finally {
		logged.mockRestore();
	}
});

test("a browser that does not open again ends only that press", async () => {
	const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
	try {
		const { bots, states, link } = await signedOutApp(() => exchanged("one", "acc-1"));
		const first = bots.signIn();
		const push = states.push;
		states.push = () => {
			throw new Error("no browser");
		};
		await expect(bots.signIn()).rejects.toThrow("Your browser could not be opened.");
		states.push = push;
		await link("good");
		expect(await first).toMatchObject({ signedIn: true });
	} finally {
		logged.mockRestore();
	}
});

test.each([
	["a server that cannot be reached", () => Promise.reject(new TypeError("fetch failed")), "could not be reached"],
	["a server that answers with an error", () => Response.json({}, { status: 502 }), "could not be reached"],
	["an answer that breaks off", () => new Response("{", { status: 200 }), "could not be reached"],
	["an account being deleted", () => Response.json({ error: "closing" }, { status: 409 }), "is being deleted"],
])("%s is told in plain words", async (_case, answer, said) => {
	const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
	try {
		const { bots, link } = await signedOutApp(answer);
		const told = expect(bots.signIn()).rejects.toThrow(said);
		await link("good");
		await told;
	} finally {
		logged.mockRestore();
	}
});

test.each([
	["its file can be removed", undefined],
	["its file cannot be removed", "bots-session"],
])("a session that cannot be kept is ended on the server when %s", async (_case, file) => {
	held.name = file;
	const { bots, calls, link } = await signedOutApp(
		(path) => (path === "/auth/desktop/exchange" ? exchanged("unkept", "acc-1") : Response.json({ ok: true })),
		false,
	);
	const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
	const told = expect(bots.signIn()).rejects.toThrow("The system keychain is not available");
	await link("good");
	await told;
	logged.mockRestore();
	expect(calls).toEqual(["/auth/desktop/exchange null", "/auth/sign-out Bearer unkept"]);
});

test("a sign-in that cannot take away the last account's access ends its session, and says so in plain words", async () => {
	const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
	try {
		const { bots, calls, link } = await signedOutApp((path) =>
			path === "/auth/desktop/exchange" ? exchanged("two", "acc-2") : Response.json({ ok: true }),
		);
		bots.computerLink({ confirm: async () => true, ask: async () => "deny", home: tmpdir() });
		mkdirSync(join(dir!, "bots-computer.json"));
		const told = expect(bots.signIn()).rejects.toThrow("Your sign-in could not be saved on this computer.");
		await link("good");
		await told;
		expect(calls).toEqual(["/auth/desktop/exchange null", "/auth/sign-out Bearer two"]);
		expect(bots.status().signedIn).toBe(false);
	} finally {
		logged.mockRestore();
	}
});

test("signing out while the sign-in is being finished ends the session it would have opened", async () => {
	const answer = Promise.withResolvers<Response>();
	const { bots, calls, link } = await signedOutApp((path) =>
		path === "/auth/desktop/exchange" ? answer.promise : Response.json({ ok: true }),
	);
	const signedIn = bots.signIn();
	void link("good");
	const left = bots.signOut();
	await expect(signedIn).rejects.toThrow("You signed out");
	answer.resolve(exchanged("late", "acc-1"));
	await left;
	expect(bots.status().signedIn).toBe(false);
	expect(calls).toEqual(["/auth/desktop/exchange null", "/auth/sign-out Bearer late"]);
});

test("a provider sign-in left open at sign-out never reaches the next account", async () => {
	let account = "acc-1";
	const { bots, calls, link } = await signedOutApp((path) =>
		path === "/auth/desktop/exchange" ? exchanged(account, account) : Response.json({ ticket: "t", expiresAt: 1 }),
	);
	const signedIn = bots.signIn();
	await link("good");
	await signedIn;
	await bots.connectProvider("github-copilot");
	const ended = expect(bots.providerEnded("github-copilot")).rejects.toThrow("You signed out");
	await Promise.all([ended, bots.signOut()]);
	account = "acc-2";
	expect(calls.filter((call) => call.startsWith("/api/"))).toEqual([]);
	await expect(bots.answerProvider("github-copilot", "")).rejects.toThrow("not waiting for an answer");
});

test("a session ended on the server leaves as a sign-out does, and a late answer for an old one changes nothing", async () => {
	let status = 200;
	const { bots, link } = await signedOutApp((path) =>
		path === "/auth/desktop/exchange" ? exchanged("one", "acc-1") : Response.json({}, { status }),
	);
	const signedIn = bots.signIn();
	await link("good");
	await signedIn;
	writeFileSync(join(dir!, "bots-computer.json"), JSON.stringify({ onFor: "acc-1" }));
	const computer = bots.computerLink({ confirm: async () => true, ask: async () => "deny", home: tmpdir() });
	expect(computer.enabled).toBe(true);
	status = 401;
	const late = bots.ticket("api");
	writeFileSync(join(dir!, "bots-session"), "two");
	await expect(late).rejects.toThrow("The HeyGofer session ended");
	expect(bots.status().signedIn).toBe(true);
	expect(computer.enabled).toBe(true);
	await expect(bots.ticket("api")).rejects.toThrow("The HeyGofer session ended");
	expect(bots.status().signedIn).toBe(false);
	expect(computer.enabled).toBe(false);
	expect(readFileSync(join(dir!, "bots-computer.json"), "utf8")).toBe("{}");
});

test("a session lost while the app runs links its own account again, and never leaves the link to another", async () => {
	let account = "acc-1";
	const { bots, states } = await signedOutApp((path) =>
		path === "/auth/desktop/exchange" ? exchanged(account, account) : Response.json({ ticket: "t", expiresAt: 1 }),
	);
	const signIn = async () => {
		const signedIn = bots.signIn();
		await bots.complete(`heygofer://signin?code=${states.length}&state=${states.at(-1)}`);
		await signedIn;
		await new Promise((resolve) => setTimeout(resolve, 20));
	};
	const links: { account: string; open: boolean }[] = [];
	class Socket {
		#link = { account: "", open: true };
		constructor(url: string) {
			this.#link.account = url.split("/").at(-2)!;
			links.push(this.#link);
		}
		addEventListener() {}
		send() {}
		close() {
			this.#link.open = false;
		}
	}
	vi.stubGlobal("WebSocket", Socket);
	try {
		await signIn();
		const computer = bots.computerLink({ confirm: async () => true, ask: async () => "deny", home: tmpdir() });
		await computer.enable();
		expect(links).toEqual([{ account: "acc-1", open: true }]);
		rmSync(join(dir!, "bots-session"));
		account = "acc-2";
		await signIn();
		expect(computer.enabled).toBe(false);
		expect(links).toEqual([{ account: "acc-1", open: false }]);

		writeFileSync(join(dir!, "bots-computer.json"), JSON.stringify({ onFor: "acc-2" }));
		rmSync(join(dir!, "bots-session"));
		await signIn();
		await expect.poll(() => links.at(-1), { timeout: 10_000 }).toEqual({ account: "acc-2", open: true });
		expect(computer.enabled).toBe(true);
		await computer.start();
		expect(links).toHaveLength(2);
	} finally {
		vi.unstubAllGlobals();
	}
});

test("a command that comes after the session was lost does not run, and the link opens again for its account", async () => {
	const { bots, states } = await signedOutApp((path) =>
		path === "/auth/desktop/exchange" ? exchanged("one", "acc-1") : Response.json({ ticket: "t", expiresAt: 1 }),
	);
	const signIn = async () => {
		const signedIn = bots.signIn();
		await bots.complete(`heygofer://signin?code=${states.length}&state=${states.at(-1)}`);
		await signedIn;
	};
	const sockets: Socket[] = [];
	class Socket {
		open = true;
		readonly sent: string[] = [];
		readonly #listeners = new Map<string, ((event?: unknown) => void)[]>();
		constructor() {
			sockets.push(this);
		}
		addEventListener(type: string, listener: (event?: unknown) => void) {
			this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), listener]);
		}
		emit(type: string, event?: unknown) {
			for (const listener of this.#listeners.get(type) ?? []) listener(event);
		}
		send(data: string) {
			this.sent.push(data);
		}
		close() {
			this.open = false;
			setTimeout(() => this.emit("close"), 0);
		}
	}
	const asked: string[] = [];
	const command = (id: string) => ({
		data: JSON.stringify({ kind: "exec", id, botId: "b", session: "s", command: "node -e 0" }),
	});
	vi.stubGlobal("WebSocket", Socket);
	try {
		await signIn();
		const computer = bots.computerLink({
			confirm: async () => true,
			ask: async (input) => (asked.push(input.command), "allow-on-this-computer"),
			home: tmpdir(),
		});
		await computer.enable();
		sockets[0]!.emit("message", command("1"));
		await expect.poll(() => sockets[0]!.sent.length, { timeout: 10_000 }).toBe(1);
		rmSync(join(dir!, "bots-session"));
		sockets[0]!.emit("message", command("2"));
		expect(sockets[0]!.open).toBe(false);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(sockets[0]!.sent).toHaveLength(1);
		expect(sockets).toHaveLength(1);
		await signIn();
		await expect.poll(() => sockets.map((socket) => socket.open), { timeout: 10_000 }).toEqual([false, true]);
		expect(computer.enabled).toBe(true);
		expect(asked).toEqual(["node -e 0"]);
		sockets[1]!.emit("message", command("3"));
		await expect.poll(() => sockets[1]!.sent.length, { timeout: 10_000 }).toBe(1);
		expect(asked).toEqual(["node -e 0", "node -e 0"]);
	} finally {
		vi.unstubAllGlobals();
	}
});

test.each([
	["a sign-out", "bots-account"],
	["a session the server ended", "bots-account"],
	["a sign-out", "bots-session"],
	["a session the server ended", "bots-session"],
])("%s turns access off, also when %s cannot be removed", async (how, file) => {
	let ended = false;
	const { bots, states, calls } = await signedOutApp((path) => {
		if (path === "/auth/desktop/exchange") return exchanged("one", "acc-1");
		return Response.json({ ticket: "t", expiresAt: 1 }, { status: ended ? 401 : 200 });
	});
	const signIn = async () => {
		const signedIn = bots.signIn();
		await bots.complete(`heygofer://signin?code=${states.length}&state=${states.at(-1)}`);
		await signedIn;
	};
	const closed: boolean[] = [];
	vi.stubGlobal(
		"WebSocket",
		class {
			readonly #index = closed.push(false) - 1;
			addEventListener() {}
			send() {}
			close() {
				closed[this.#index] = true;
			}
		},
	);
	const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
	try {
		await signIn();
		const computer = bots.computerLink({ confirm: async () => true, ask: async () => "deny", home: tmpdir() });
		await computer.enable();
		held.name = file;
		ended = how !== "a sign-out";
		if (ended) await expect(bots.ticket("api")).rejects.toThrow("The HeyGofer session ended; sign in again.");
		else await bots.signOut();
		expect(bots.status().signedIn).toBe(false);
		await expect(bots.ticket("api")).rejects.toThrow("Not signed in to HeyGofer.");
		expect(closed).toEqual([true]);
		if (!ended) expect(calls.at(-1)).toBe("/auth/sign-out Bearer one");
		held.name = undefined;
		ended = false;
		await signIn();
		expect(bots.status().accountId).toBe("acc-1");
		expect(computer.enabled).toBe(false);
		expect(closed).toEqual([true]);
	} finally {
		logged.mockRestore();
		vi.unstubAllGlobals();
	}
});

test("the app is signed out when neither file can be removed, and access stays off when that cannot be saved either", async () => {
	const { bots, states } = await signedOutApp((path) =>
		path === "/auth/desktop/exchange" ? exchanged("one", "acc-1") : Response.json({ ticket: "t", expiresAt: 1 }),
	);
	const signIn = async () => {
		const signedIn = bots.signIn();
		await bots.complete(`heygofer://signin?code=${states.length}&state=${states.at(-1)}`);
		await signedIn;
	};
	const socket = vi.fn(function () {
		return { addEventListener() {}, send() {}, close() {} };
	});
	vi.stubGlobal("WebSocket", socket);
	const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
	try {
		await signIn();
		const computer = bots.computerLink({ confirm: async () => true, ask: async () => "deny", home: tmpdir() });
		await computer.enable();
		const setting = join(dir!, "bots-computer.json");
		const saved = readFileSync(setting);
		rmSync(setting);
		mkdirSync(setting);
		held.name = "bots-";
		await expect(bots.signOut()).rejects.toThrow("could sign you in again");
		expect(bots.status().signedIn).toBe(false);
		held.name = undefined;
		writeFileSync(join(dir!, "bots-session.new"), "left by a crash");
		await bots.signOut();
		for (const file of ["bots-session", "bots-session.new"]) expect(existsSync(join(dir!, file))).toBe(false);
		rmSync(setting, { recursive: true });
		writeFileSync(setting, saved);
		await signIn();
		expect(bots.status().accountId).toBe("acc-1");
		expect(computer.enabled).toBe(false);
		expect(socket).toHaveBeenCalledOnce();
		await computer.enable();
		expect(computer.enabled).toBe(true);
		expect(socket).toHaveBeenCalledTimes(2);
	} finally {
		logged.mockRestore();
		vi.unstubAllGlobals();
	}
});

test("a sign-out removes the second file of a crash also while the session itself is held", async () => {
	const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
	try {
		const { bots, link } = await signedOutApp((path) =>
			path === "/auth/desktop/exchange" ? exchanged("one", "acc-1") : Response.json({ ok: true }),
		);
		const signedIn = bots.signIn();
		await link("good");
		await signedIn;
		writeFileSync(join(dir!, "bots-session.new"), "left by a crash");
		held.only = join(dir!, "bots-session");
		await bots.signOut();
		expect(existsSync(join(dir!, "bots-session.new"))).toBe(false);
	} finally {
		logged.mockRestore();
	}
});

test("a session left on this computer never goes to another server", async () => {
	const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
	const ticket = (path: string) =>
		path === "/auth/desktop/exchange" ? exchanged("one", "acc-1") : Response.json({ ticket: "t", expiresAt: 1 });
	try {
		const { bots, link } = await signedOutApp(ticket);
		const signedIn = bots.signIn();
		await link("good");
		await signedIn;
		held.name = "bots-";
		const other = await signedOutApp(ticket, true, { origin: "https://other.example" });
		expect(other.bots.status().signedIn).toBe(false);
		await expect(other.bots.ticket("api")).rejects.toThrow("Not signed in to HeyGofer.");
		await other.bots.signOut().catch(() => undefined);
		expect(other.calls).toEqual([]);
		expect((await signedOutApp(ticket, true, {})).bots.status().signedIn).toBe(true);
		held.name = undefined;
		expect((await signedOutApp(ticket, true, { origin: "https://other.example" })).bots.status().signedIn).toBe(false);
		expect(existsSync(join(dir!, "bots-session"))).toBe(false);
	} finally {
		logged.mockRestore();
	}
});

test("a session kept by an earlier version goes on at its server, and only there", async () => {
	const ticket = () => Response.json({ ticket: "t", expiresAt: 1 });
	const { bots, calls } = await signedOutApp(ticket);
	writeFileSync(join(dir!, "bots-session"), "kept-before");
	writeFileSync(join(dir!, "bots-account"), "acc-1");
	expect(bots.status()).toMatchObject({ signedIn: true, accountId: "acc-1" });
	await bots.ticket("api");
	expect(calls).toEqual(["/api/tickets Bearer kept-before"]);
	const other = await signedOutApp(ticket, true, { origin: "https://other.example" });
	expect(other.bots.status().signedIn).toBe(false);
	await expect(other.bots.ticket("api")).rejects.toThrow("Not signed in to HeyGofer.");
	expect(other.calls).toEqual([]);
});

test("a sign-out says so when it leaves a session that names no server, and works once the file is free", async () => {
	const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
	try {
		const { bots } = await signedOutApp(() => Response.json({ ok: true }));
		writeFileSync(join(dir!, "bots-session"), "kept-before");
		writeFileSync(join(dir!, "bots-account"), "acc-1");
		held.name = held.unwritable = "bots-session";
		expect(bots.status().signedIn).toBe(true);
		await expect(bots.signOut()).rejects.toThrow("another server could get to see it");
		expect(existsSync(join(dir!, "bots-account"))).toBe(false);
		held.name = held.unwritable = undefined;
		await bots.signOut();
		expect(existsSync(join(dir!, "bots-session"))).toBe(false);
	} finally {
		logged.mockRestore();
	}
});

async function signedInWithAccess() {
	const { bots, link } = await signedOutApp((path) =>
		path === "/auth/desktop/exchange" ? exchanged("one", "acc-1") : Response.json({ ticket: "t", expiresAt: 1 }),
	);
	const signedIn = bots.signIn();
	await link("good");
	await signedIn;
	const computerOf = (of: typeof bots) =>
		of.computerLink({ confirm: async () => true, ask: async () => "deny", home: tmpdir() });
	const computer = computerOf(bots);
	await computer.enable();
	return { bots, computer, computerOf, setting: join(dir!, "bots-computer.json") };
}

const quietly = async (work: () => Promise<void>) => {
	const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
	vi.stubGlobal(
		"WebSocket",
		class {
			addEventListener() {}
			send() {}
			close() {}
		},
	);
	try {
		await work();
	} finally {
		logged.mockRestore();
		vi.unstubAllGlobals();
	}
};

test("Settings shows access on after a sign-out that left every file, because the next start turns it on", () =>
	quietly(async () => {
		const { bots, computer, computerOf } = await signedInWithAccess();
		const shown = () => handleHost("bots/computer", {}, { bots, computerLink: computer });
		held.name = held.unwritable = "bots-";
		await expect(bots.signOut()).rejects.toThrow("could sign you in again");
		expect(computer.enabled).toBe(false);
		const next = async () => (await signedOutApp(() => Response.json({}), true, {})).bots;
		expect(computerOf(await next()).enabled).toBe(true);
		expect(await shown()).toEqual({ enabled: true });
		held.name = held.unwritable = undefined;
		expect(await shown()).toEqual({ enabled: false });
		expect(computerOf(await next()).enabled).toBe(false);
	}));

test("an access setting that could not be written whole keeps what it said", () =>
	quietly(async () => {
		const { computer, setting } = await signedInWithAccess();
		held.full = "bots-computer.json";
		expect(() => computer.disable()).toThrow("ENOSPC");
		expect(JSON.parse(readFileSync(setting, "utf8"))).toEqual({ onFor: "acc-1" });
		expect(existsSync(`${setting}.new`)).toBe(false);
	}));

test.each(["", '{"onFor":"acc', "null", '{"onFor":1}'])("a damaged access setting (%s) is off, and can be turned on", (text) =>
	quietly(async () => {
		const { computer, setting } = await signedInWithAccess();
		vi.mocked(console.error).mockClear();
		writeFileSync(setting, text);
		expect([computer.enabled, computer.onAtNextStart]).toEqual([false, false]);
		await computer.start();
		expect(await computer.enable()).toBe(true);
		expect(JSON.parse(readFileSync(setting, "utf8"))).toEqual({ onFor: "acc-1" });
		expect(console.error).not.toHaveBeenCalled();
	}));

test("an empty account file counts as signed out", () =>
	quietly(async () => {
		const { bots } = await signedInWithAccess();
		writeFileSync(join(dir!, "bots-account"), "");
		expect(bots.status().signedIn).toBe(false);
	}));

test("turning access off is saved without any further step once its file is free", () =>
	quietly(async () => {
		let saved: LinkSettings = {};
		let busy = false;
		const write = vi.fn((next: LinkSettings) => {
			if (busy) throw new Error("EBUSY");
			saved = next;
		});
		const link = new ComputerLink({
			settings: { read: () => saved, write },
			account: () => "a1",
			confirm: async () => true,
			open: async () => ({ close() {} }),
			retryMs: 5,
		});
		await link.enable();
		busy = true;
		expect(() => link.disable()).toThrow("EBUSY");
		await expect.poll(() => write.mock.calls.length).toBeGreaterThan(4);
		expect(saved).toEqual({ onFor: "a1" });
		busy = false;
		await expect.poll(() => saved).toEqual({});
		await link.enable();
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(saved).toEqual({ onFor: "a1" });
	}));

test("Settings shows access as the next start will have it, and turning it off is saved as soon as it can be", async () => {
	const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
	try {
		for (const readable of [true, false]) {
			for (const retry of ["Settings", "quitting", "a sign-in"]) {
				let saved: LinkSettings = {};
				let busy = false;
				const settings = {
					read: () => {
						if (busy && !readable) throw new Error("EBUSY");
						return saved;
					},
					write: (next: LinkSettings) => {
						if (busy) throw new Error("EBUSY");
						saved = next;
					},
				};
				const open = vi.fn(async () => ({ close() {} }));
				const link = new ComputerLink({ settings, account: () => "a1", confirm: async () => true, open });
				const shown = () => handleHost("bots/computer", {}, { bots: undefined as never, computerLink: link });
				const turn = (enabled: boolean) =>
					handleHost("bots/setComputer", { enabled }, { bots: undefined as never, computerLink: link });
				expect(await turn(true)).toEqual({ enabled: true });
				busy = true;
				await expect(turn(false)).rejects.toThrow("EBUSY");
				expect(link.enabled).toBe(false);
				expect(await shown()).toEqual({ enabled: true });
				busy = false;
				if (retry === "quitting") link.saveOff();
				if (retry === "a sign-in") await link.start();
				if (retry === "Settings") expect(await shown()).toEqual({ enabled: false });
				expect(saved).toEqual({});
				expect(await shown()).toEqual({ enabled: false });
				expect(open).toHaveBeenCalledOnce();
			}
		}
	} finally {
		logged.mockRestore();
	}
});

test("access counts as off while its setting cannot be read, also when a dropped link would connect again", async () => {
	const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
	try {
		let read = () => ({ onFor: "a1" });
		let drop = () => {};
		const open = vi.fn(async (dropped: () => void) => {
			drop = dropped;
			return { close() {} };
		});
		const link = new ComputerLink({
			settings: { read: () => read(), write: () => undefined },
			account: () => "a1",
			confirm: async () => true,
			open,
			retryMs: 10,
		});
		await link.start();
		read = () => JSON.parse("");
		drop();
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(link.enabled).toBe(false);
		expect(open).toHaveBeenCalledOnce();
		expect(logged).toHaveBeenCalledWith(expect.stringContaining("could not be read"), expect.any(SyntaxError));
	} finally {
		logged.mockRestore();
	}
});

test("turning access off closes the link and forgets what was allowed, also when it cannot be saved", async () => {
	const { bots, link: finish } = await signedOutApp((path) =>
		path === "/auth/desktop/exchange" ? exchanged("one", "acc-1") : Response.json({ ticket: "t", expiresAt: 1 }),
	);
	const signedIn = bots.signIn();
	await finish("good");
	await signedIn;
	const listeners: ((event: { data: string }) => void)[] = [];
	let closed = false;
	vi.stubGlobal(
		"WebSocket",
		class {
			addEventListener(type: string, listener: (event: { data: string }) => void) {
				if (type === "message") listeners.push(listener);
			}
			send() {}
			close() {
				closed = true;
			}
		},
	);
	const reset = vi.spyOn(LocalComputerPolicy.prototype, "reset");
	try {
		const computer = bots.computerLink({ confirm: async () => true, ask: async () => "deny", home: tmpdir() });
		await computer.enable();
		const file = join(dir!, "bots-computer.json");
		rmSync(file);
		mkdirSync(file);
		expect(() => computer.disable()).toThrow();
		expect(closed).toBe(true);
		expect(reset).toHaveBeenCalledTimes(2);
	} finally {
		reset.mockRestore();
		vi.unstubAllGlobals();
	}
});

test("two openings at once leave one link open, whichever answers last", async () => {
	const opening = [Promise.withResolvers<{ close(): void }>(), Promise.withResolvers<{ close(): void }>()];
	const open = [true, true];
	let asked = 0;
	const link = new ComputerLink({
		settings: { read: () => ({ onFor: "a1" }), write: () => undefined },
		account: () => "a1",
		confirm: async () => true,
		open: () => opening[asked++]!.promise,
	});
	const starts = [link.start(), link.start()];
	for (const index of [1, 0]) {
		opening[index]!.resolve({ close: () => void (open[index] = false) });
		await starts[index];
	}
	expect(open).toEqual([false, true]);
	link.disable();
	expect(open).toEqual([false, false]);
});

test("an account that changed while the owner was asked is not the one that gets the link", async () => {
	let account = "a1";
	const open = vi.fn(async () => ({ close: () => {} }));
	const write = vi.fn();
	const link = new ComputerLink({
		settings: { read: () => ({}), write },
		account: () => account,
		confirm: async () => {
			account = "a2";
			return true;
		},
		open,
	});
	expect(await link.enable()).toBe(false);
	expect(write).not.toHaveBeenCalled();
	expect(open).not.toHaveBeenCalled();
});

test("access turned off while the link opens, or while the owner is asked, stays off", async () => {
	let settings: LinkSettings = { onFor: "a1" };
	const opening = Promise.withResolvers<{ close(): void }>();
	const confirmed = Promise.withResolvers<boolean>();
	const close = vi.fn();
	const link = new ComputerLink({
		settings: { read: () => settings, write: (next) => void (settings = next) },
		account: () => "a1",
		confirm: () => confirmed.promise,
		open: () => opening.promise,
	});
	const started = link.start();
	link.disable();
	opening.resolve({ close });
	await started;
	expect(close).toHaveBeenCalledOnce();
	const turnedOn = link.enable();
	link.disable();
	confirmed.resolve(true);
	expect(await turnedOn).toBe(false);
	expect(link.enabled).toBe(false);
});

test("turning access on twice at once opens one link, and turning it off closes it", async () => {
	let settings: LinkSettings = {};
	const closed: number[] = [];
	let opened = 0;
	const link = new ComputerLink({
		settings: { read: () => settings, write: (next) => void (settings = next) },
		account: () => "a1",
		confirm: async () => true,
		open: async () => {
			const which = ++opened;
			return { close: () => void closed.push(which) };
		},
	});
	expect(await Promise.all([link.enable(), link.enable()])).toEqual([true, true]);
	link.disable();
	expect(opened).toBe(1);
	expect(closed).toEqual([1]);
});

test("access cannot be turned on while signed out, so the next account never finds it on", async () => {
	const confirm = vi.fn(async () => true);
	const write = vi.fn();
	const link = new ComputerLink({
		settings: { read: () => ({}), write },
		account: () => undefined,
		confirm,
		open: () => Promise.reject(new Error("never reached")),
	});
	await expect(link.enable()).rejects.toThrow("Sign in to HeyGofer first.");
	expect(confirm).not.toHaveBeenCalled();
	expect(write).not.toHaveBeenCalled();
});

test("access left on for one account, or by an older version, never connects for another", async () => {
	const settings = [{ onFor: "a1" }, { enabled: true } as LinkSettings];
	for (const left of settings) {
		let account: string | undefined;
		const open = vi.fn(async () => ({ close: () => {} }));
		const link = new ComputerLink({
			settings: { read: () => left, write: () => undefined },
			account: () => account,
			confirm: async () => true,
			retryMs: 5,
			open,
		});
		await link.start();
		account = "a2";
		await link.start();
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(open).not.toHaveBeenCalled();
		expect(link.enabled).toBe(false);
	}
});

test("a link that could not open at first keeps trying, at launch and when it is turned on", async () => {
	const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
	try {
		let settings: LinkSettings = { onFor: "a1" };
		let offline = true;
		const close = vi.fn();
		const link = new ComputerLink({
			settings: { read: () => settings, write: (next) => void (settings = next) },
			account: () => "a1",
			confirm: async () => true,
			retryMs: 5,
			open: async () => {
				if (offline) throw new Error("offline");
				return { close };
			},
		});
		const connects = async () => {
			await new Promise((resolve) => setTimeout(resolve, 20));
			offline = false;
			await new Promise((resolve) => setTimeout(resolve, 40));
			link.disable();
			offline = true;
		};
		await expect(link.start()).rejects.toThrow("offline");
		await connects();
		expect(close).toHaveBeenCalledTimes(1);
		expect(await link.enable()).toBe(true);
		await connects();
		expect(close).toHaveBeenCalledTimes(2);
	} finally {
		logged.mockRestore();
	}
});

test("turning access off closes the question that asks to turn it on", async () => {
	const signals: AbortSignal[] = [];
	const link = new ComputerLink({
		settings: { read: () => ({}), write: () => undefined },
		account: () => "a1",
		confirm: (_message, signal) =>
			new Promise((resolve) => {
				signals.push(signal);
				signal.addEventListener("abort", () => resolve(false));
			}),
		open: () => Promise.reject(new Error("never reached")),
	});
	const asked = link.enable();
	link.disable();
	expect(await asked).toBe(false);
	void link.enable();
	expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
});

test("a command allowed after the link closed does not run, and its Allow is not kept", async () => {
	const answer = Promise.withResolvers<"allow-on-this-computer">();
	const listeners: Record<string, (event: { data: unknown }) => void> = {};
	const policy = new LocalComputerPolicy();
	const run = vi.fn(async () => ({ output: "", exitCode: 0 }));
	const link = await connectComputerLink({
		origin: "https://bots.example",
		accountId: "a1",
		ticket: async () => "tk",
		policy,
		ask: () => answer.promise,
		run,
		socket: () => ({
			send: () => {},
			close: () => {},
			addEventListener: (type: string, listener: (event: { data: unknown }) => void) => void (listeners[type] = listener),
		}),
	});
	const command = { id: "x1", botId: "b1", session: "s1" };
	listeners.message!({ data: JSON.stringify({ kind: "exec", ...command, command: "ls" }) });
	link.close();
	answer.resolve("allow-on-this-computer");
	await new Promise((resolve) => setTimeout(resolve, 20));
	expect(run).not.toHaveBeenCalled();
	expect(policy.decide(command)).toBe("ask");
});

async function linkedTo(input: Partial<Parameters<typeof connectComputerLink>[0]>) {
	const listeners: Record<string, (event: { data: unknown }) => void> = {};
	const sent: { kind: string; id?: string; reason?: string; refused?: boolean; result?: unknown }[] = [];
	const socket = { closed: false };
	const run = vi.fn(async () => ({ output: "", exitCode: 0 }));
	const policy = new LocalComputerPolicy();
	const link = await connectComputerLink({
		origin: "https://bots.example",
		accountId: "a1",
		ticket: async () => "tk",
		policy,
		ask: async () => "allow",
		run,
		socket: () => ({
			send: (data) => void sent.push(JSON.parse(data)),
			close: () => void (socket.closed = true),
			addEventListener: (type: string, listener: (event: { data: unknown }) => void) => void (listeners[type] = listener),
		}),
		...input,
	});
	return { link, sent, socket, run, policy, frame: (value: unknown) => listeners.message!({ data: JSON.stringify(value) }) };
}

test("a command or screen action allowed after the session was lost does not run, and its Allow is not kept", async () => {
	for (const kind of ["exec", "screen"]) {
		let allowed = true;
		const answer = Promise.withResolvers<"allow-on-this-computer">();
		const screenPolicy = new LocalComputerPolicy();
		const ready = vi.fn(async () => undefined);
		const { frame, sent, socket, run, policy } = await linkedTo({
			allowed: () => allowed,
			ask: () => answer.promise,
			screen: { policy: screenPolicy, deps: { os: "windows", ask: () => answer.promise, ready } as never },
		});
		const from = { id: "x1", botId: "b1", session: "s1" };
		frame({ kind, ...from, command: "ls", actions: [], keptOut: [] });
		allowed = false;
		answer.resolve("allow-on-this-computer");
		await expect.poll(() => sent.length).toBe(1);
		expect(sent[0]).toMatchObject(
			kind === "exec" ? { refused: true } : { result: { ok: false, error: "The link to this computer closed." } },
		);
		expect(socket.closed).toBe(true);
		expect(run).not.toHaveBeenCalled();
		expect(ready).not.toHaveBeenCalled();
		expect([policy, screenPolicy].map((each) => each.decide(from))).toEqual(["ask", "ask"]);
	}
});

test("a command runs nothing and the link closes when it cannot be read whether access is on", async () => {
	const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
	try {
		const { frame, socket, run } = await linkedTo({
			allowed: () => {
				throw new SyntaxError("Unexpected end of JSON input");
			},
		});
		expect(() => frame({ kind: "exec", id: "x1", botId: "b1", session: "s1", command: "ls" })).not.toThrow();
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(socket.closed).toBe(true);
		expect(run).not.toHaveBeenCalled();
	} finally {
		logged.mockRestore();
	}
});

test("home routing: an open connection ends soon after the session was lost, with no new frame", async () => {
	const ended = Promise.withResolvers<void>();
	const server = createServer((connection) => {
		connection.on("error", () => undefined);
		connection.on("close", () => ended.resolve());
		connection.write("first");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	let allowed = true;
	const { link, frame, sent, socket } = await linkedTo({
		allowed: () => allowed,
		checkMs: 20,
		egress: { policy: async () => ({ authorizedHosts: [`127.0.0.1:${port}`] }) },
	});
	try {
		frame({ kind: "proxy-open", id: "t1", host: "127.0.0.1", port });
		await expect.poll(() => sent.some((entry) => entry.kind === "proxy-data")).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 60));
		expect(socket.closed).toBe(false);
		allowed = false;
		await ended.promise;
		expect(socket.closed).toBe(true);
	} finally {
		link.close();
		server.close();
	}
});

test("home routing: a connection is refused when the allowed addresses cannot be read", async () => {
	const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
	try {
		const { link, frame, sent } = await linkedTo({
			egress: { policy: () => Promise.reject(new Error("The HeyGofer session ended; sign in again.")) },
		});
		frame({ kind: "proxy-open", id: "t1", host: "127.0.0.1", port: 9 });
		await expect.poll(() => sent).toEqual([
			{ kind: "proxy-close", id: "t1", reason: "this computer could not open the connection" },
		]);
		link.close();
	} finally {
		logged.mockRestore();
	}
});

test("the computer link signs in with a socket ticket, asks once per session, then runs commands in the shell", async () => {
	const sent: unknown[] = [];
	const listeners: Record<string, ((event: { data: unknown }) => void)[]> = {};
	let opened = "";
	const socket: LinkSocket = {
		send: (data) => void sent.push(JSON.parse(data)),
		close: () => {},
		addEventListener: (type: string, listener: (event: { data: unknown }) => void) =>
			void (listeners[type] ??= []).push(listener),
	};
	const asked: string[] = [];
	await connectComputerLink({
		origin: "https://bots.example",
		accountId: "acct 1",
		ticket: () => new Promise((resolve) => setTimeout(() => resolve("tk-1"), 30)),
		policy: new LocalComputerPolicy(),
		ask: async ({ command }) => (asked.push(command), "allow"),
		run: (command) => runInShell(command, { cwd: tmpdir() }),
		socket: (url) => {
			opened = url;
			queueMicrotask(() => {
				for (const listener of listeners.open ?? []) listener({ data: undefined });
			});
			return socket;
		},
	});
	expect(opened).toBe("wss://bots.example/api/desktop/acct%201/link");
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(sent).toEqual([{ kind: "auth", ticket: "tk-1", tls: true }]);
	const exec = async (id: string, command: string) => {
		for (const listener of listeners.message ?? [])
			listener({ data: JSON.stringify({ kind: "exec", id, botId: "b1", session: "s1", command }) });
		const deadline = Date.now() + 10_000;
		while (!sent.some((frame) => (frame as { id?: string }).id === id) && Date.now() < deadline)
			await new Promise((resolve) => setTimeout(resolve, 20));
		return sent.find((frame) => (frame as { id?: string }).id === id) as { output: string; exitCode: number };
	};
	expect(await exec("x1", "echo first")).toMatchObject({
		kind: "exec-result",
		exitCode: 0,
		output: expect.stringContaining("first"),
	});
	expect(await exec("x2", "echo second")).toMatchObject({ exitCode: 0, output: expect.stringContaining("second") });
	expect(asked).toEqual(["echo first"]);
});

test("home routing: the link makes a connection only to an allowed destination and carries its bytes both ways", async () => {
	const server = createServer((connection) => connection.on("data", (chunk) => connection.end(`echo:${chunk}`)));
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	const sent: { kind: string; id?: string; data?: string; reason?: string }[] = [];
	const listeners: Record<string, ((event: { data: unknown }) => void)[]> = {};
	let authorized: string[] = [];
	const link = await connectComputerLink({
		origin: "https://bots.example",
		accountId: "a1",
		ticket: async () => "tk",
		policy: new LocalComputerPolicy(),
		ask: async () => "deny",
		run: async () => ({ output: "", exitCode: 0 }),
		socket: () => ({
			send: (data) => void sent.push(JSON.parse(data)),
			close: () => {},
			addEventListener: (type: string, listener: (event: { data: unknown }) => void) =>
				void (listeners[type] ??= []).push(listener),
		}),
		egress: { policy: async () => ({ authorizedHosts: authorized }) },
	});
	const frame = (value: unknown) => {
		for (const listener of listeners.message ?? []) listener({ data: JSON.stringify(value) });
	};
	const waitFor = async (check: () => boolean) => {
		const deadline = Date.now() + 5_000;
		while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
	};
	try {
		frame({ kind: "proxy-open", id: "t1", host: "127.0.0.1", port });
		await waitFor(() => sent.some((entry) => entry.id === "t1"));
		expect(sent.find((entry) => entry.id === "t1")).toMatchObject({
			kind: "proxy-close",
			reason: expect.stringContaining("refused"),
		});
		authorized = [`127.0.0.1:${port}`];
		frame({ kind: "proxy-open", id: "t2", host: "127.0.0.1", port });
		frame({ kind: "proxy-data", id: "t2", data: Buffer.from("hi").toString("base64") });
		await waitFor(() => sent.some((entry) => entry.id === "t2" && entry.kind === "proxy-close"));
		const back = sent
			.filter((entry) => entry.id === "t2" && entry.kind === "proxy-data")
			.map((entry) => Buffer.from(entry.data!, "base64").toString())
			.join("");
		expect(back).toBe("echo:hi");
		expect(sent.find((entry) => entry.id === "t2" && entry.kind === "proxy-close")?.reason).toBe("end");
		authorized = [`two-addresses.test:${port}`];
		frame({ kind: "proxy-open", id: "t3", host: "two-addresses.test", port });
		frame({ kind: "proxy-data", id: "t3", data: Buffer.from("again").toString("base64") });
		await waitFor(() => sent.some((entry) => entry.id === "t3" && entry.kind === "proxy-close"));
		expect(
			sent
				.filter((entry) => entry.id === "t3" && entry.kind === "proxy-data")
				.map((entry) => Buffer.from(entry.data!, "base64").toString())
				.join(""),
		).toBe("echo:again");
	} finally {
		link.close();
		server.close();
	}
});

test("home routing: an https tunnel speaks TLS to the site with its name, never the request in the clear", async () => {
	const received: Buffer[] = [];
	const server = createServer((connection) =>
		connection.on("data", (chunk) => {
			received.push(chunk);
			connection.end("HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nplain");
		}),
	);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	const sent: { kind: string; id?: string; reason?: string }[] = [];
	const listeners: ((event: { data: unknown }) => void)[] = [];
	const link = await connectComputerLink({
		origin: "https://bots.example",
		accountId: "a1",
		ticket: async () => "tk",
		policy: new LocalComputerPolicy(),
		ask: async () => "deny",
		run: async () => ({ output: "", exitCode: 0 }),
		socket: () => ({
			send: (data) => void sent.push(JSON.parse(data)),
			close: () => {},
			addEventListener: (type: string, listener: (event: { data: unknown }) => void) =>
				void (type === "message" && listeners.push(listener)),
		}),
		egress: { policy: async () => ({ authorizedHosts: [`two-addresses.test:${port}`] }) },
	});
	const frame = (value: unknown) => {
		for (const listener of listeners) listener({ data: JSON.stringify(value) });
	};
	try {
		frame({ kind: "proxy-open", id: "s1", host: "two-addresses.test", port, tls: true });
		frame({ kind: "proxy-data", id: "s1", data: Buffer.from("GET /secret HTTP/1.1\r\n\r\n").toString("base64") });
		await expect.poll(() => sent.find((entry) => entry.id === "s1")?.kind, { timeout: 5_000 }).toBe("proxy-close");
		const hello = Buffer.concat(received);
		expect(hello[0]).toBe(0x16);
		expect(hello.includes("two-addresses.test")).toBe(true);
		expect(hello.includes("/secret")).toBe(false);
		expect(sent.find((entry) => entry.id === "s1")?.reason).not.toBe("end");
		expect(sent.filter((entry) => entry.id === "s1" && entry.kind === "proxy-data")).toEqual([]);
	} finally {
		link.close();
		server.close();
	}
});

test("a command that prints more than a link frame holds sends its start and end, says what was left out, and keeps the link", async () => {
	const { frame, sent, socket } = await linkedTo({
		run: (command) => runInShell(command, { cwd: tmpdir() }),
	});
	const folder = mkdtempSync(join(tmpdir(), "long-output-"));
	onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
	const script = join(folder, "print.js");
	writeFileSync(script, "process.stdout.write('first line\\n' + 'é\"\\\\\\u0001😀'.repeat(400000) + '\\nlast line')");
	frame({ kind: "exec", id: "big", botId: "b1", session: "s1", command: `"${process.execPath}" "${script}"` });
	await expect.poll(() => sent.length, { timeout: 20_000 }).toBeGreaterThan(0);
	const [answer] = sent as { kind: string; output: string; exitCode: number }[];
	expect(Buffer.byteLength(JSON.stringify(answer))).toBeLessThanOrEqual(LINK_FRAME_BYTES);
	expect(answer).toMatchObject({ kind: "exec-result", exitCode: 0 });
	expect(answer!.output.startsWith("first line\n")).toBe(true);
	expect(answer!.output.endsWith("\nlast line")).toBe(true);
	expect(answer!.output).toMatch(/\n\[\d+ bytes of output were left out here, because the whole output is too long to send\]\n/);
	expect(answer!.output).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
	expect(socket.closed).toBe(false);
}, 30_000);

test("a screenshot too large for a link frame drops its control list first, and else says it could not be sent", () => {
	const image = "a".repeat(LINK_FRAME_BYTES - 64 * 1024);
	const shot = { kind: "screen-result" as const, id: "s", result: { ok: true as const, screen: "1x1", shown: "1x1", image } };
	expect(fitted({ ...shot, result: { ...shot.result, tree: "b".repeat(200_000) } })).toEqual(shot);
	expect(fitted({ ...shot, result: { ...shot.result, image: `${image}${image}` } })).toEqual({
		kind: "screen-result",
		id: "s",
		result: { ok: false, error: "The screenshot was too large to send. Close some windows and look again." },
	});
	const small = { kind: "exec-result" as const, id: "x", output: "ok", exitCode: 0 };
	expect(fitted(small)).toBe(small);
});
