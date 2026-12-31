import type { Database } from "@heygofer/ports";
import type { ServerHealth } from "@heygofer/protocol";
import { afterEach, beforeEach, expect, it, type MockInstance, vi } from "vitest";
import { McpServers } from "../src/connectors/index.ts";

const ORIGIN = "https://mcp.example";
const lost = () => Object.assign(new Error("the database did not answer"), { name: "DatabaseUnavailable" });
const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const METADATA = {
	issuer: ORIGIN,
	authorization_endpoint: `${ORIGIN}/authorize`,
	token_endpoint: `${ORIGIN}/token`,
	revocation_endpoint: `${ORIGIN}/revoke`,
	registration_endpoint: `${ORIGIN}/register`,
	response_types_supported: ["code"],
	code_challenge_methods_supported: ["S256"],
};

type Step = (count: number) => Promise<void> | void;

function world(name: string) {
	const oauth = {
		serverUrl: `${ORIGIN}/mcp`,
		codeVerifier: "verifier",
		oauthState: "state-1",
		clientInformation: { client_id: "client-1" },
		tokens: { access_token: "access-1", token_type: "Bearer", refresh_token: "refresh-1" },
	};
	const kept = { key: JSON.stringify({ oauth, signIn: "one" }) };
	const docs: Record<string, unknown> = {
		"mcp-oauth-pending": { "state-1": { id: "mine", at: Date.now() } },
		"mcp-servers": { mine: { url: `${ORIGIN}/mcp`, auth: "oauth" } },
	};
	const count = { reads: 0, writes: 0 };
	const world = {
		renewals: [] as string[],
		revoked: [] as string[],
		revokedBy: {} as Record<string, string | null>,
		registered: 0,
		revocation: 200,
		deleted: false,
		full: false,
		store: (access: string) => {
			const { oauth, signIn } = JSON.parse(kept.key) as { oauth: { tokens: object }; signIn: string };
			kept.key = JSON.stringify({ oauth: { ...oauth, tokens: { ...oauth.tokens, access_token: access } }, signIn });
		},
		asked: 0,
		refresh: "refresh-2",
		beforeRead: (() => undefined) as Step,
		beforeWrite: (() => undefined) as Step,
		beforeTokens: (() => undefined) as Step,
		answer: undefined as ((method: string) => Response | Promise<Response> | undefined) | undefined,
		count,
		firstSignIn: () => {
			const { tokens: _none, ...started } = oauth;
			kept.key = JSON.stringify({ oauth: started });
		},
		signedInElsewhere: () => {
			const { oauthState: _spent, ...finished } = oauth;
			kept.key = JSON.stringify({ oauth: finished, signIn: "two", finished: "state-1" });
		},
		signInAgain: () => {
			kept.key = JSON.stringify({ ...(JSON.parse(kept.key) as object), signIn: "two" });
		},
		storeOther: (signIn: string, refresh: string) => {
			const tokens = { access_token: `${refresh}-access`, token_type: "Bearer", refresh_token: refresh };
			kept.key = JSON.stringify({ oauth: { ...oauth, tokens }, signIn });
		},
		sick: () => {
			Object.assign((docs["mcp-servers"] as { mine: object }).mine, { health: { status: "error", checkedAt: 1 } });
		},
		discover: () => {
			const discovery = { authorizationServerUrl: ORIGIN, authorizationServerMetadata: METADATA };
			kept.key = JSON.stringify({ oauth: { ...oauth, discovery }, signIn: "one" });
		},
		keep: (secret: object) => void (kept.key = JSON.stringify(secret)),
		stored: () => JSON.parse(kept.key) as object,
		tokens: () => (JSON.parse(kept.key) as { oauth: { tokens?: { refresh_token: string } } }).oauth.tokens,
		health: () => (docs["mcp-servers"] as { mine: { health?: ServerHealth } }).mine.health,
	};
	let accepted = "access-2";
	const fetch = async (url: URL, init: RequestInit): Promise<Response> => {
		if (url.pathname.startsWith("/.well-known/oauth-protected-resource"))
			return json({ resource: `${ORIGIN}/mcp`, authorization_servers: [ORIGIN] });
		if (url.pathname.startsWith("/.well-known/")) return json(METADATA);
		if (url.pathname === "/token") {
			const sent = new URLSearchParams(String(init.body)).get("refresh_token") ?? "";
			world.renewals.push(sent);
			await world.beforeTokens(world.renewals.length);
			const refused = await world.answer?.("tokens");
			if (refused) return refused;
			return json({ access_token: accepted, token_type: "Bearer", refresh_token: world.refresh });
		}
		if (url.pathname === "/register") {
			world.registered++;
			return json({ client_id: "client-9", redirect_uris: [] }, 201);
		}
		if (url.pathname === "/revoke") {
			const sent = new URLSearchParams(String(init.body));
			world.revoked.push(sent.get("token") ?? "");
			world.revokedBy[sent.get("token") ?? ""] = sent.get("client_id");
			return new Response(null, { status: world.revocation });
		}
		if (init.method !== "POST") return new Response(null, { status: 405 });
		world.asked++;
		if (new Headers(init.headers).get("authorization") !== `Bearer ${accepted}`)
			return new Response(null, { status: 401 });
		const message = JSON.parse(String(init.body)) as { id?: number; method: string };
		if (message.id === undefined) return new Response(null, { status: 202 });
		const other = await world.answer?.(message.method);
		if (other) return other;
		return json({
			jsonrpc: "2.0",
			id: message.id,
			result:
				message.method === "initialize"
					? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "t", version: "1" } }
					: { tools: [{ name: "whoami", inputSchema: { type: "object" } }] },
		});
	};
	const servers = new McpServers({
		accountId: name,
		database: {
			account: (_id: string, work: (sql: unknown) => Promise<unknown>) =>
				work({
					query: async (text: string, [, key, value]: string[]) => {
						if (text.startsWith("INSERT") && !(text.endsWith("DO NOTHING") && docs[key!]))
							docs[key!] = JSON.parse(value!);
						return { rows: docs[key!] ? [{ value: structuredClone(docs[key!]) }] : [], rowCount: 1 };
					},
				}),
			system: (_why: string, work: (sql: unknown) => Promise<unknown>) =>
				work({ query: async () => ({ rows: world.deleted ? [{}] : [], rowCount: Number(world.deleted) }) }),
		} as unknown as Database,
		credentials: () =>
			({
				read: async () => {
					await world.beforeRead(++count.reads);
					return { type: "api_key", ...kept };
				},
				modify: async (_id: string, change: (current: unknown) => Promise<{ key: string } | undefined>) => {
					await world.beforeWrite(++count.writes);
					const next = await change({ type: "api_key", ...kept });
					if (next) kept.key = next.key;
				},
				delete: async () => {
					if (world.full) throw new Error("no room");
				},
			}) as never,
		redirectUrl: "https://app.example/api/mcp/callback",
		allowPrivate: ["mcp.example"],
		builtin: () => undefined,
		transport: fetch,
		readYaml: () => undefined,
	});
	return Object.assign(world, { servers, accept: (access: string) => void (accepted = access) });
}

let warned: MockInstance<typeof console.warn>;
const warnings = () => warned.mock.calls.map(([text]) => String(text));

beforeEach(() => {
	warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
	warned.mockRestore();
	vi.useRealTimers();
});

it("uses one refresh token once when a read fails while another request holds the expired sign-in", async () => {
	const app = world("held");
	const firstRead = Promise.withResolvers<void>();
	const renewed = Promise.withResolvers<void>();
	app.beforeTokens = () => renewed.promise;
	app.beforeRead = (read) => (read === 3 ? firstRead.promise : undefined);
	const held = app.servers.check("mine");
	await expect.poll(() => app.count.reads).toBe(3);
	app.beforeRead = (read) => {
		if (read === 6) throw lost();
	};
	await expect(app.servers.check("mine")).rejects.toThrow("the database did not answer");
	expect(app.asked).toBe(0);
	firstRead.resolve();
	const next = app.servers.check("mine");
	await expect.poll(() => app.asked).toBe(2);
	await new Promise((resolve) => setTimeout(resolve, 100));
	renewed.resolve();
	expect([(await held).status, (await next).status]).toEqual(["ok", "ok"]);
	expect(app.renewals).toEqual(["refresh-1"]);
	expect(app.tokens()?.refresh_token).toBe("refresh-2");
});

it("keeps a server's health when storing its renewed tokens took the check's time", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const app = world("slow-store");
	const never = new Promise<void>(() => undefined);
	const storing = () => app.renewals.length > 0;
	let failed = false;
	app.beforeRead = () => {
		if (!storing() || failed) return;
		failed = true;
		throw lost();
	};
	app.beforeWrite = () => (storing() ? never : undefined);
	const checked = app.servers.check("mine").catch((error: unknown) => error);
	await vi.advanceTimersByTimeAsync(30_000);
	expect(await checked).toMatchObject({ name: "DatabaseUnavailable" });
	expect(failed).toBe(true);
	expect(app.health()).toBeUndefined();
});

it("blames a server for its own failure, whatever another request met or the server says", async () => {
	const app = world("own-fault");
	app.accept("access-1");
	const answer = Promise.withResolvers<Response>();
	app.answer = () => answer.promise;
	const checking = app.servers.check("mine");
	await expect.poll(() => app.asked).toBe(1);
	const from = app.count.reads;
	app.beforeRead = (read) => {
		if (read === from + 3) throw lost();
	};
	await expect(app.servers.check("mine")).rejects.toThrow("the database did not answer");
	const message = "MCP response stream failed: the database did not answer: timeout";
	answer.resolve(json({ jsonrpc: "2.0", id: 1, error: { code: -32603, message } }));
	expect((await checking).status).toBe("error");
	expect(app.health()?.status).toBe("error");
});

it("ends every token it knows when a reconnect finishes after the account was deleted, also one handed out again", async () => {
	for (const [access, refresh] of [
		["access-1", "refresh-1"],
		["access-1", "refresh-2"],
		["access-2", "refresh-1"],
		["access-2", "refresh-2"],
	] as const) {
		const app = world(`deleted-${access}-${refresh}`);
		Object.assign(app, { deleted: true, refresh });
		app.accept(access);
		await expect(app.servers.finishSignIn("state-1", "code-1")).rejects.toThrow("This account was deleted");
		expect(new Set(app.revoked)).toEqual(new Set(["access-1", "refresh-1", access, refresh]));
	}
});

it("names the service in the log when it does not end a sign-in that finished after the account was deleted", async () => {
	const app = world("kept");
	Object.assign(app, { deleted: true, revocation: 503 });
	await expect(app.servers.finishSignIn("state-1", "code-1")).rejects.toThrow("This account was deleted");
	expect(warnings()).toContainEqual(expect.stringContaining("app mine (mcp.example) may still list HeyGofer"));
});

it("names the service in the log when Disconnect fails after the tokens were sent to a service that kept them", async () => {
	const app = world("disconnect");
	Object.assign(app, { full: true, revocation: 503 });
	await expect(app.servers.signOut("mine")).rejects.toThrow("no room");
	await vi.waitFor(() =>
		expect(warnings()).toEqual([expect.stringContaining("app mine (mcp.example) may still list HeyGofer")]),
	);
});

it("names the service in the log when another client is set and the old sign-in is not ended", async () => {
	const app = world("another-client");
	app.revocation = 503;
	await app.servers.setClient("mine", { id: "client-2" });
	await vi.waitFor(() =>
		expect(warnings()).toEqual([expect.stringContaining("app mine (mcp.example) may still list HeyGofer")]),
	);
});

it("ends new tokens when the sign-in cannot be read before they are stored", async () => {
	const app = world("unread");
	app.beforeRead = () => {
		if (app.renewals.length > 0) throw lost();
	};
	await expect(app.servers.finishSignIn("state-1", "code-1")).rejects.toThrow("the database did not answer");
	expect([...app.revoked].sort()).toEqual(["access-2", "refresh-2"]);
	expect(app.tokens()?.refresh_token).toBe("refresh-1");
});

it("leaves the stored sign-in working when new tokens that share one with it cannot be stored", async () => {
	for (const [access, refresh] of [
		["access-2", "refresh-1"],
		["access-1", "refresh-2"],
	] as const) {
		const app = world(`shared-${access}-${refresh}`);
		app.refresh = refresh;
		app.accept(access);
		app.beforeWrite = () => {
			if (app.renewals.length > 0) throw lost();
		};
		await expect(app.servers.finishSignIn("state-1", "code-1")).rejects.toThrow("the database did not answer");
		expect([app.renewals.length, app.revoked]).toEqual([1, []]);
		expect(warnings()).toEqual([expect.stringContaining("app mine (mcp.example) may still list HeyGofer")]);
		warned.mockClear();
	}
});

it("ends every token it knows when new ones cannot be stored because the account was deleted", async () => {
	const app = world("shared-deleted");
	Object.assign(app, { deleted: true, refresh: "refresh-1" });
	app.beforeWrite = () => {
		if (app.renewals.length > 0) throw lost();
	};
	await expect(app.servers.finishSignIn("state-1", "code-1")).rejects.toThrow("the database did not answer");
	expect(new Set(app.revoked)).toEqual(new Set(["access-1", "refresh-1", "access-2"]));
});

it("stays disconnected when Disconnect is pressed while a reconnect waits for its tokens, and ends those", async () => {
	for (const refresh of ["refresh-1", "refresh-2"]) {
		const app = world(`disconnected-${refresh}`);
		app.refresh = refresh;
		app.beforeTokens = async () => {
			await (
				await app.servers.signOut("mine")
			).ended;
		};
		await expect(app.servers.finishSignIn("state-1", "code-1")).rejects.toThrow("This app was disconnected");
		expect(app.stored()).toEqual({});
		expect(new Set(app.revoked)).toEqual(new Set(["access-1", "refresh-1", "access-2", refresh]));
	}
});

it("says that the app was disconnected when that happened before the code was exchanged", async () => {
	const app = world("disconnected-early");
	app.beforeRead = async (read) => {
		if (read === 1) await app.servers.signOut("mine");
	};
	await expect(app.servers.finishSignIn("state-1", "code-1")).rejects.toThrow("This app was disconnected");
	expect(app.renewals).toEqual([]);
});

it("finishes a second sign-in that was started while the first one waited for its tokens", async () => {
	const app = world("two-tabs");
	app.firstSignIn();
	let second: string | undefined;
	app.beforeTokens = async (count) => {
		if (count === 1) second = await app.servers.startSignIn("mine");
	};
	expect(await app.servers.finishSignIn("state-1", "code-1")).toBe("mine");
	const state = new URL(second!).searchParams.get("state")!;
	app.refresh = "refresh-3";
	expect(await app.servers.finishSignIn(state, "code-2")).toBe("mine");
	expect([app.tokens()?.refresh_token, app.revoked]).toEqual(["refresh-3", []]);
});

it("ends what a sign-in without an id renews when the owner disconnected and pressed Connect again meanwhile", async () => {
	for (const ask of ["check", "startSignIn"] as const) {
		const app = world(`old-sign-in-${ask}`);
		app.discover();
		const { oauth } = app.stored() as { oauth: object };
		app.keep({ oauth });
		app.beforeTokens = async () => {
			await app.servers.signOut("mine");
			expect(await app.servers.startSignIn("mine")).toContain("/authorize");
		};
		const asked = app.servers[ask]("mine");
		if (ask === "startSignIn") await expect(asked).rejects.toThrow("This app was disconnected");
		await asked.catch(() => undefined);
		expect([app.renewals, app.tokens()]).toEqual([["refresh-1"], undefined]);
		expect(app.revoked).toEqual(expect.arrayContaining(["refresh-1", "access-2", "refresh-2"]));
	}
});

it("ends late tokens as the client they were given to, also when a new Connect registered another one", async () => {
	for (const ask of ["check", "startSignIn", "finishSignIn"] as const) {
		const app = world(`late-client-${ask}`);
		app.discover();
		app.beforeTokens = async () => {
			await app.servers.signOut("mine");
			expect(await app.servers.startSignIn("mine")).toContain("client_id=client-9");
		};
		const asked = ask === "finishSignIn" ? app.servers.finishSignIn("state-1", "code-1") : app.servers[ask]("mine");
		if (ask !== "check") await expect(asked).rejects.toThrow("This app was disconnected");
		await asked.catch(() => undefined);
		expect(app.revokedBy).toEqual({
			"access-1": "client-1",
			"refresh-1": "client-1",
			"access-2": "client-1",
			"refresh-2": "client-1",
		});
	}
});

it("keeps tokens that another tab stored while a sign-in is started", async () => {
	const app = world("started-beside");
	app.firstSignIn();
	app.beforeWrite = (write) => {
		if (write === 2) app.signedInElsewhere();
	};
	expect(await app.servers.startSignIn("mine")).toContain("/authorize");
	expect(app.tokens()?.refresh_token).toBe("refresh-1");
});

it("stays disconnected when Disconnect is pressed while Connect renews the stored sign-in", async () => {
	const app = world("connect-renews");
	app.beforeTokens = async () => {
		await (
			await app.servers.signOut("mine")
		).ended;
	};
	await expect(app.servers.startSignIn("mine")).rejects.toThrow("This app was disconnected");
	expect(app.stored()).toEqual({});
	expect(app.revoked).toEqual(expect.arrayContaining(["access-2", "refresh-2"]));
});

it("compares new tokens that cannot be stored with the ones a renewal has stored meanwhile", async () => {
	const app = world("renewed-then-failed");
	app.beforeTokens = () => app.store("access-2");
	app.beforeWrite = () => {
		if (app.renewals.length > 0) throw lost();
	};
	await expect(app.servers.finishSignIn("state-1", "code-1")).rejects.toThrow("the database did not answer");
	expect([app.renewals.length, app.revoked]).toEqual([1, []]);
});

it("leaves a newer sign-in alone that shares its refresh token with a renewal that came too late", async () => {
	const app = world("late-renewal");
	app.refresh = "refresh-1";
	app.discover();
	app.beforeTokens = () => {
		app.store("access-9");
		app.signInAgain();
	};
	await app.servers.check("mine");
	expect(app.revoked).toEqual([]);
	expect(warnings()).toEqual([expect.stringContaining("app mine (mcp.example) may still list HeyGofer")]);
});

it("keeps a renewal's tokens when the reconnect that ran beside it fails", async () => {
	const app = world("renewed-beside");
	const exchanging = Promise.withResolvers<void>();
	app.beforeTokens = async (count) => {
		if (count === 1) return exchanging.promise;
		exchanging.resolve();
		expect((await renewing).status).toBe("ok");
		app.answer = (asked) => (asked === "tokens" ? json({ error: "server_error" }, 500) : undefined);
	};
	const renewing = app.servers.check("mine");
	await expect.poll(() => app.renewals).toEqual(["refresh-1"]);
	await expect(app.servers.finishSignIn("state-1", "code-1")).rejects.toThrow();
	expect([app.tokens()?.refresh_token, app.revoked]).toEqual(["refresh-2", []]);
});

it("names the service in the log when it keeps a sign-in that ended while it was renewed", async () => {
	const app = world("ended-meanwhile");
	app.revocation = 503;
	app.beforeTokens = () => app.signInAgain();
	await app.servers.check("mine");
	expect(warnings()).toEqual([expect.stringContaining("app mine (mcp.example) may still list HeyGofer")]);
});

it("leaves the tokens a renewal stored meanwhile alone when a reconnect fails", async () => {
	const app = world("renewed-meanwhile");
	app.beforeRead = (read) => {
		if (read === 2) app.store("access-2");
	};
	app.answer = (asked) => (asked === "tokens" ? json({ error: "server_error" }, 500) : undefined);
	await expect(app.servers.finishSignIn("state-1", "code-1")).rejects.toThrow();
	expect([app.count.writes > 0, app.renewals.length, app.revoked]).toEqual([true, 1, []]);
});

it("stores what Connect renewed under the sign-in whose tokens it used, when another tab finished one meanwhile", async () => {
	const app = world("connect-beside-callback");
	app.beforeRead = (read) => {
		if (read === 2) app.storeOther("two", "refresh-b");
	};
	expect(await app.servers.startSignIn("mine")).toBeUndefined();
	expect(app.renewals).toEqual(["refresh-b"]);
	expect(app.stored()).toMatchObject({ signIn: "two", oauth: { tokens: { refresh_token: "refresh-2" } } });
	expect(app.revoked).toEqual([]);
});

it("ends the tokens Connect renewed when they cannot be stored", async () => {
	const app = world("connect-not-stored");
	app.beforeWrite = () => {
		if (app.renewals.length > 0) throw lost();
	};
	await expect(app.servers.startSignIn("mine")).rejects.toThrow("the database did not answer");
	expect([...app.revoked].sort()).toEqual(["access-2", "refresh-2"]);
});

it("keeps the tokens another process renewed while a renewal looks the service up", async () => {
	const app = world("renewed-elsewhere");
	app.beforeWrite = (write) => {
		if (write === 1) app.storeOther("one", "refresh-9");
	};
	expect((await app.servers.check("mine")).status).toBe("ok");
	expect([app.renewals, app.tokens()?.refresh_token]).toEqual([["refresh-9"], "refresh-2"]);
});

it("ends nothing when a renewal finds a new sign-in before it has any new tokens", async () => {
	const app = world("replaced-early");
	app.beforeWrite = (write) => {
		if (write === 1) app.storeOther("two", "refresh-b");
	};
	await app.servers.check("mine");
	expect([app.renewals, app.revoked, app.tokens()?.refresh_token]).toEqual([[], [], "refresh-b"]);
});

it("keeps the old sign-in when the service does not know the client of a reconnect any more", async () => {
	const app = world("client-gone");
	app.answer = (asked) => (asked === "tokens" ? json({ error: "invalid_client" }, 401) : undefined);
	await expect(app.servers.finishSignIn("state-1", "code-1")).rejects.toThrow();
	expect([app.tokens()?.refresh_token, app.revoked]).toEqual(["refresh-1", []]);
});

it("registers no new client at the service when Disconnect came before a renewal", async () => {
	const app = world("disconnected-renewal");
	app.beforeRead = async () => {
		if (app.asked !== 1) return;
		app.beforeRead = () => undefined;
		await app.servers.signOut("mine");
	};
	await app.servers.check("mine");
	expect([app.asked, app.registered, app.stored()]).toEqual([1, 0, {}]);
});

it("leaves the health of an app alone that was disconnected while a bot called it", async () => {
	const app = world("called-beside");
	app.accept("access-1");
	app.sick();
	const signOut = () =>
		app.servers.signOut("mine").then(() => json({ jsonrpc: "2.0", id: 2, result: { content: [] } }));
	app.answer = (asked) => (asked === "tools/call" ? signOut() : undefined);
	await app.servers.call("mine", "whoami", {});
	expect(app.health()).toBeUndefined();
});

it("keeps the tokens another process stored just before a refused renewal drops the spent ones", async () => {
	for (const [signIn, ask] of [
		["one", "check"],
		["two", "startSignIn"],
	] as const) {
		const app = world(`refused-beside-${ask}`);
		app.answer = (asked) =>
			asked === "tokens" && app.renewals.at(-1) === "refresh-1" ? json({ error: "invalid_grant" }, 400) : undefined;
		app.beforeWrite = () => {
			if (app.renewals.length === 1 && app.tokens()?.refresh_token === "refresh-1") app.storeOther(signIn, "refresh-9");
		};
		await app.servers[ask]("mine");
		expect([app.renewals, app.tokens()?.refresh_token]).toEqual([["refresh-1", "refresh-9"], "refresh-2"]);
	}
});

it("lets the owner finish a sign-in when a bot called the app while they were at the service", async () => {
	const app = world("called-while-away");
	const { tokens, ...oauth } = (app.stored() as { oauth: { tokens: { refresh_token?: string } } }).oauth;
	app.keep({ oauth: { ...oauth, tokens: { ...tokens, refresh_token: undefined } }, signIn: "one" });
	const url = new URL((await app.servers.startSignIn("mine"))!);
	expect((await app.servers.check("mine")).status).toBe("signin");
	const { codeVerifier } = (app.stored() as { oauth: { codeVerifier: string } }).oauth;
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(codeVerifier));
	expect(url.searchParams.get("code_challenge")).toBe(Buffer.from(digest).toString("base64url"));
	expect(await app.servers.finishSignIn(url.searchParams.get("state")!, "code-1")).toBe("mine");
});

it("stores what Connect renewed when the database fails once", async () => {
	const app = world("connect-one-failure");
	let failed = false;
	app.beforeWrite = () => {
		if (app.renewals.length === 0 || failed) return;
		failed = true;
		throw lost();
	};
	expect(await app.servers.startSignIn("mine")).toBeUndefined();
	expect([failed, app.tokens()?.refresh_token, app.revoked]).toEqual([true, "refresh-2", []]);
});
