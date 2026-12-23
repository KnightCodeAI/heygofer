import type { Database } from "@heygofer/ports";
import type { ServerHealth } from "@heygofer/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { McpServers } from "../src/connectors/index.ts";

const ORIGIN = "https://mcp.example";
const lost = () => Object.assign(new Error("the database did not answer"), { name: "DatabaseUnavailable" });
const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

type Step = (count: number) => Promise<void> | void;

function world(name: string) {
	const oauth = {
		serverUrl: `${ORIGIN}/mcp`,
		clientInformation: { client_id: "client-1" },
		tokens: { access_token: "access-1", token_type: "Bearer", refresh_token: "refresh-1" },
	};
	const kept = { key: JSON.stringify({ oauth, signIn: "one" }) };
	const docs: Record<string, unknown> = { "mcp-servers": { mine: { url: `${ORIGIN}/mcp`, auth: "oauth" } } };
	const count = { reads: 0, writes: 0 };
	const world = {
		renewals: [] as string[],
		asked: 0,
		beforeRead: (() => undefined) as Step,
		beforeWrite: (() => undefined) as Step,
		beforeTokens: (() => undefined) as Step,
		answer: undefined as ((method: string) => Response | Promise<Response> | undefined) | undefined,
		count,
		tokens: () => (JSON.parse(kept.key) as { oauth: { tokens?: { refresh_token: string } } }).oauth.tokens,
		health: () => (docs["mcp-servers"] as { mine: { health?: ServerHealth } }).mine.health,
	};
	let accepted = "access-2";
	const fetch = async (url: URL, init: RequestInit): Promise<Response> => {
		if (url.pathname.startsWith("/.well-known/oauth-protected-resource"))
			return json({ resource: `${ORIGIN}/mcp`, authorization_servers: [ORIGIN] });
		if (url.pathname.startsWith("/.well-known/"))
			return json({
				issuer: ORIGIN,
				authorization_endpoint: `${ORIGIN}/authorize`,
				token_endpoint: `${ORIGIN}/token`,
				response_types_supported: ["code"],
				code_challenge_methods_supported: ["S256"],
			});
		if (url.pathname === "/token") {
			const sent = new URLSearchParams(String(init.body)).get("refresh_token") ?? "";
			world.renewals.push(sent);
			await world.beforeTokens(world.renewals.length);
			return json({ access_token: accepted, token_type: "Bearer", refresh_token: "refresh-2" });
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
			}) as never,
		redirectUrl: "https://app.example/api/mcp/callback",
		allowPrivate: ["mcp.example"],
		builtin: () => undefined,
		transport: fetch,
		readYaml: () => undefined,
	});
	return Object.assign(world, { servers, accept: (access: string) => void (accepted = access) });
}

afterEach(() => vi.useRealTimers());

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
