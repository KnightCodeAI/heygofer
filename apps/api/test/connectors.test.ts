import { createServer, get } from "node:http";
import type { AddressInfo } from "node:net";
import type { Approval, CatalogEntry } from "@heygofer/protocol";
import { testServerUrl } from "@heygofer/db/testing";
import { scopedDatabase } from "@heygofer/db";
import { NotesStore } from "@heygofer/core/memory";
import { accountCredentials } from "@heygofer/core/vault";
import pg from "pg";
import { OutcomeUnknown } from "@heygofer/core/actions";
import { fireRoutine } from "@heygofer/adapters";
import { setPreviewsAllowed } from "@heygofer/core/inbox";
import { PageStore } from "@heygofer/core/pages";
import { RoutineStore } from "@heygofer/core/routines";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { accountWithBot, type ApiHarness, type Browser, openApiHarness, socketTicket, uiSocket } from "./support/api-harness.ts";
import { allowApp, COMPOSIO_TEST_KEY, startComposio } from "./support/composio-emulator.ts";
import { MCP_TEST_TOKEN, PANEL_HTML, startMcpServer } from "./support/mcp-emulator.ts";
import { startOAuthMcpServer } from "./support/mcp-oauth-emulator.ts";
import { ComposioClient } from "@heygofer/adapters/providers/integration/composio";

describe.skipIf(!testServerUrl)("connectors", () => {
	let harness: ApiHarness;
	let composio: Awaited<ReturnType<typeof startComposio>>;
	let mcp: Awaited<ReturnType<typeof startMcpServer>>;
	let oauth: Awaited<ReturnType<typeof startOAuthMcpServer>>;
	let closedOauth: Awaited<ReturnType<typeof startOAuthMcpServer>>;
	let api: Awaited<ReturnType<typeof startOpenApi>>;
	let graph: Awaited<ReturnType<typeof startGraphql>>;
	let legacy: Awaited<ReturnType<typeof startLegacySse>>;
	let first: Awaited<ReturnType<ApiHarness["start"]>>;
	let firstApi: typeof first.api;
	let front = "";
	let other = "";
	let provider: ComposioClient;
	const sandbox = "http://sandbox.test";

	beforeAll(async () => {
		harness = await openApiHarness();
		composio = await startComposio();
		mcp = await startMcpServer();
		oauth = await startOAuthMcpServer();
		closedOauth = await startOAuthMcpServer({ registers: false });
		api = await startOpenApi();
		graph = await startGraphql();
		legacy = await startLegacySse();
		provider = new ComposioClient({ apiKey: COMPOSIO_TEST_KEY, baseUrl: composio.url });
		const connectors = {
			integration: provider,
			allowPrivate: [new URL(mcp.url).host, new URL(oauth.origin).host, new URL(closedOauth.origin).host, new URL(api.url).host, new URL(graph.url).host, new URL(legacy.url).host],
			sandboxOrigin: sandbox,
		};
		const started = await harness.start({ idleMs: 30_000, connectors });
		front = started.base;
		first = started;
		firstApi = started.api;
		other = (await harness.start({ idleMs: 30_000, connectors })).base;
	}, 180_000);

	afterAll(async () => {
		await harness?.close();
		await composio?.close();
		await mcp?.close();
		await oauth?.close();
		await closedOauth?.close();
		await api?.close();
		await graph?.close();
		await legacy?.close();
	});

	const catalog = async (client: Browser) => ((await (await client.post("/api/catalog", {})).json()) as { entries: CatalogEntry[] }).entries;
	const entryOf = async (client: Browser, id: string) => (await catalog(client)).find((entry) => entry.id === id);
	const held = (accountId: string) =>
		harness.database.query<{ id: string; app_id: string }>(
			"SELECT connected_account_id AS id, app_id FROM integration_accounts WHERE account_id = $1 ORDER BY seq",
			[accountId],
		);
	const composioFails = (count: number) =>
		fetch(`${composio.url}/__fail_deletes`, { method: "POST", headers: { "x-api-key": COMPOSIO_TEST_KEY }, body: JSON.stringify({ count }) });
	const approvalsOf = async (client: Browser, botId: string) =>
		((await (await client.post("/api/approvals", { botId })).json()) as { approvals: Approval[] }).approvals;

	async function turnText(client: Browser, botId: string, text: string) {
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId });
		await expect.poll(() => socket.view(botId), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId, text, requestId: `r-${crypto.randomUUID()}` });
		await expect.poll(() => socket.view(botId)?.running, { timeout: 10_000 }).toBe(true);
		await expect.poll(() => socket.view(botId)?.running, { timeout: 30_000 }).toBe(false);
		socket.ws.close();
	}

	async function gmailBot(name: string, approvals: "never" | "ask" | "auto" = "never") {
		const account = await accountWithBot(front, name);
		const started = (await (await account.client.post("/api/connections/gmail", { skills: false })).json()) as { authorizeUrl: string };
		await allowApp(account.client, started.authorizeUrl);
		await catalog(account.client);
		await account.client.patch(`/api/bots/${account.bot.id}`, { approvals });
		await account.client.put(`/api/bots/${account.bot.id}/apps`, { appIds: ["gmail"] });
		return account;
	}

	const models = (path: string) => `${harness.models.url.slice(0, -"/v1".length)}${path}`;

	async function turn(
		client: Browser,
		botId: string,
		text: string,
		tool: string,
		args: Record<string, unknown>,
		{ after = "ok", others = [], waits = false }: { after?: string | { tool: string; args: Record<string, unknown> }; others?: string[]; waits?: boolean } = {},
	) {
		const name = ((await (await client.get(`/api/bots/${botId}`)).json()) as { name: string }).name;
		await harness.models.script({ reset: true, forBot: { [name]: [{ tool: "tool_search", args: { query: tool } }, { tool, args }, after] }, replies: others });
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId });
		await expect.poll(() => socket.view(botId), { timeout: 10_000 }).toBeDefined();
		const since = Date.now();
		const asked = async () =>
			((await (await fetch(models("/__requests"))).json()) as { requests: { bot?: string; tool?: string; tools: string[]; start: number }[] }).requests.filter(
				(request) => request.bot === name && request.start >= since,
			);
		socket.send({ type: "submit", botId, text, requestId: `r-${crypto.randomUUID()}` });
		await expect.poll(async () => (await asked()).length, { timeout: 30_000 }).toBe(waits ? 2 : 3);
		await expect.poll(() => socket.view(botId)?.running, { timeout: 30_000 }).toBe(false);
		expect(await asked()).toHaveLength(waits ? 2 : 3);
		const card = socket.view(botId)?.entries.findLast((entry) => entry.kind === "card" && entry.card.type === "approval");
		socket.ws.close();
		const [, offered, answered] = await asked();
		return { result: answered?.tool ?? "", offered: offered?.tools ?? [], card };
	}

	it("connects a Composio app only for the account that started it, and removes a sign-in someone else finished", async () => {
		const { client, accountId } = await accountWithBot(front, "Sender");
		const someone = await accountWithBot(front, "Someone");
		const nobody = { get: (path: string) => fetch(`${front}${path}`, { redirect: "manual" }) };
		const start = async () => ((await (await client.post("/api/connections/gmail", { skills: false })).json()) as { authorizeUrl: string }).authorizeUrl;
		const provided = async () => (await held(accountId)).rows.map((row) => row.id);
		const problem = (response: Response) => new URL(response.headers.get("location")!).searchParams.get("problem");
		for (const [who, said] of [
			[someone.client, /Another HeyGofer account started this sign-in/],
			[nobody, /not signed in to HeyGofer/],
		] as const) {
			const url = await start();
			const [connection] = (await provided()).slice(-1);
			expect(problem(await allowApp(who, url))).toMatch(said);
			expect(await provided()).not.toContain(connection);
			await expect(provider.connectionStatus(connection!)).rejects.toThrow(/404/);
			expect((await entryOf(client, "gmail"))?.connection?.status).toBe("reconnect");
			expect(problem(await allowApp(client, url))).toMatch(/no longer valid/);
		}
		const early = await start();
		const [waiting] = (await provided()).slice(-1);
		expect(problem(await client.get(new URL(new URL(early).searchParams.get("next")!).pathname))).toMatch(/did not finish/);
		await expect(provider.connectionStatus(waiting!)).rejects.toThrow(/404/);
		expect(problem(await allowApp(client, early))).toMatch(/no longer valid/);
		const raced = await start();
		const first = client.get(new URL(new URL(raced).searchParams.get("next")!).pathname);
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(problem(await allowApp(someone.client, raced))).toMatch(/Another HeyGofer account/);
		expect(problem(await first)).not.toBeNull();
		expect(await firstApi.connectors(accountId).latestConnection("gmail")).toBeUndefined();
		const unfinished = await start();
		await fetch(`${unfinished}&allow=1`, { redirect: "manual" });
		expect((await entryOf(client, "gmail"))?.connection?.status).toBe("reconnect");
		expect(await firstApi.connectors(accountId).latestConnection("gmail")).toBeUndefined();
		const done = await allowApp(client, unfinished);
		expect(new URL(done.headers.get("location")!).pathname).toBe("/connectors/gmail");
		expect(await firstApi.connectors(accountId).latestConnection("gmail")).toBe((await provided()).at(-1));
		expect((await entryOf(client, "gmail"))?.connection?.status).toBe("connected");
		expect(problem(await allowApp(client, unfinished))).toBeNull();
		await composioFails(1);
		expect(problem(await allowApp(someone.client, unfinished))).toMatch(/Another HeyGofer account/);
		expect((await entryOf(client, "gmail"))?.connection?.status).toBe("reconnect");
		expect(await firstApi.connectors(accountId).latestConnection("gmail")).toBeUndefined();
		expect(await provided()).toHaveLength(1);
		expect(await connectorsOf(harness.processes[0]!, accountId).revokeLeftovers()).toBe(true);
		expect(await provided()).toEqual([]);
	}, 90_000);

	it("keeps a connection whose sign-in link is opened again by someone else much later", async () => {
		const { client, accountId } = await accountWithBot(front, "Keeper");
		const someone = await accountWithBot(front, "Visitor");
		const { authorizeUrl } = (await (await client.post("/api/connections/gmail", { skills: false })).json()) as { authorizeUrl: string };
		await allowApp(client, authorizeUrl);
		await harness.database.query("UPDATE integration_accounts SET state_until = state_until - interval '11 minutes' WHERE account_id = $1", [accountId]);
		expect((await allowApp(someone.client, authorizeUrl)).headers.get("location")).toContain("no%20longer%20valid");
		expect((await entryOf(client, "gmail"))?.connection?.status).toBe("connected");
	}, 60_000);

	it("does not bring a disconnected app back when Composio kept it and the next sign-in is not finished", async () => {
		const { client, accountId } = await accountWithBot(front, "Goner");
		const start = async () => ((await (await client.post("/api/connections/gmail", { skills: false })).json()) as { authorizeUrl: string }).authorizeUrl;
		await allowApp(client, await start());
		await composioFails(1);
		await client.delete("/api/connections/gmail");
		expect((await held(accountId)).rows).toHaveLength(1);
		await start();
		await harness.database.query("UPDATE integration_accounts SET state_until = now() WHERE account_id = $1", [accountId]);
		expect((await entryOf(client, "gmail"))?.connection?.status).toBe("reconnect");
		expect(await firstApi.connectors(accountId).latestConnection("gmail")).toBeUndefined();
		expect(await connectorsOf(harness.processes[0]!, accountId).revokeLeftovers()).toBe(true);
		expect((await held(accountId)).rows).toEqual([]);
	}, 60_000);

	it("connects the app when the older of two open sign-ins is finished", async () => {
		const { client } = await accountWithBot(front, "Twice");
		const start = async () => ((await (await client.post("/api/connections/gmail", { skills: false })).json()) as { authorizeUrl: string }).authorizeUrl;
		const first = await start();
		await start();
		await allowApp(client, first);
		expect((await entryOf(client, "gmail"))?.connection?.status).toBe("connected");
	}, 60_000);

	it("leaves a sign-in alone that starts while an earlier one is being connected", async () => {
		const { client, accountId } = await accountWithBot(front, "Again");
		const start = async () => ((await (await client.post("/api/connections/gmail", { skills: false })).json()) as { authorizeUrl: string }).authorizeUrl;
		const first = await start();
		let second: string | undefined;
		let starting = false;
		const real = ComposioClient.prototype.connectionStatus;
		const status = vi.spyOn(ComposioClient.prototype, "connectionStatus").mockImplementation(async function (this: ComposioClient, id) {
			const { rowCount } = await harness.database.query("SELECT 1 FROM integration_accounts WHERE connected_account_id = $1 AND approved", [id]);
			if (rowCount && !starting) {
				starting = true;
				second = await start();
			}
			return real.call(this, id);
		});
		try {
			await allowApp(client, first);
		} finally {
			status.mockRestore();
		}
		expect(second).toBeDefined();
		await new Promise((resolve) => setTimeout(resolve, 500));
		expect((await allowApp(client, second!)).headers.get("location")).toMatch(/\/connectors\/gmail$/);
		expect((await entryOf(client, "gmail"))?.connection?.status).toBe("connected");
		await expect.poll(async () => (await held(accountId)).rows.length, { timeout: 10_000 }).toBe(1);
		expect(second).toContain(`/connect/${(await held(accountId)).rows[0]!.id}?`);
	}, 60_000);

	it("ends a visit that waits on one sign-in when another one of the app is approved", async () => {
		const { client, accountId } = await accountWithBot(front, "Waiter");
		const start = async () => ((await (await client.post("/api/connections/gmail", { skills: false })).json()) as { authorizeUrl: string }).authorizeUrl;
		const mine = await start();
		const sent = await start();
		const [own, other] = (await held(accountId)).rows.map((row) => row.id);
		await composioFails(3);
		const finished = allowApp(client, mine);
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		const late = await allowApp(client, sent);
		expect((await finished).headers.get("location")).toMatch(/\/connectors\/gmail$/);
		expect(late.headers.get("location")).toContain("has%20ended");
		expect((await held(accountId)).rows.map((row) => row.id)).toContain(other);
		expect(await firstApi.connectors(accountId).latestConnection("gmail")).toBe(own);
	}, 60_000);

	it("does not let a bot use a second account of a disconnected app that Composio kept", async () => {
		const { client, accountId } = await gmailBot("Extras");
		const { authorizeUrl } = (await (await client.post("/api/connections/gmail/accounts", { label: "Work" })).json()) as { authorizeUrl: string };
		await allowApp(client, authorizeUrl);
		expect((await firstApi.connectors(accountId).connectionFor("gmail", "Work"))?.label).toBe("Work");
		await composioFails(2);
		await client.delete("/api/connections/gmail");
		const again = (await (await client.post("/api/connections/gmail", { skills: false })).json()) as { authorizeUrl: string };
		await allowApp(client, again.authorizeUrl);
		await expect(firstApi.connectors(accountId).connectionFor("gmail", "Work")).rejects.toThrow("needs to be reconnected");
	}, 60_000);

	it("removes an older connection later when Composio does not delete it at once", async () => {
		const { client, accountId } = await accountWithBot(front, "Older");
		const start = async () => ((await (await client.post("/api/connections/gmail", { skills: false })).json()) as { authorizeUrl: string }).authorizeUrl;
		await allowApp(client, await start());
		const [older] = (await held(accountId)).rows.map((row) => row.id);
		const next = await start();
		await composioFails(2);
		await allowApp(client, next);
		const queued = () => harness.database.query("SELECT 1 FROM graphile_worker._private_jobs WHERE key = $1", [`connector-revoke:${accountId}`]);
		await expect.poll(async () => (await queued()).rowCount, { timeout: 10_000 }).toBe(1);
		expect(await connectorsOf(harness.processes[0]!, accountId).revokeLeftovers()).toBe(true);
		const left = (await held(accountId)).rows.map((row) => row.id);
		expect(left).toHaveLength(1);
		expect(left).not.toContain(older);
		expect((await entryOf(client, "gmail"))?.connection?.status).toBe("connected");
	}, 60_000);

	it("asks to connect a second account again once its sign-in has run out", async () => {
		const { client, accountId } = await gmailBot("Slow");
		await client.post("/api/connections/gmail/accounts", { label: "Work" });
		const work = async () => ((await (await client.get("/api/connections/gmail/accounts")).json()) as { accounts: { status: string }[] }).accounts[1]?.status;
		expect(await work()).toBe("pending");
		await harness.database.query("UPDATE integration_accounts SET state_until = now() WHERE account_id = $1 AND extra", [accountId]);
		expect(await work()).toBe("reconnect");
	}, 60_000);

	it("goes back to the older connection when a new sign-in was never finished", async () => {
		const { client, accountId } = await accountWithBot(front, "Leaver");
		const start = async () => ((await (await client.post("/api/connections/gmail", { skills: false })).json()) as { authorizeUrl: string }).authorizeUrl;
		await allowApp(client, await start());
		await start();
		expect((await entryOf(client, "gmail"))?.connection).toEqual({ status: "reconnect", connectedAt: expect.any(Number) });
		await harness.database.query("UPDATE integration_accounts SET state_until = now() WHERE account_id = $1 AND NOT approved", [accountId]);
		expect((await entryOf(client, "gmail"))?.connection?.status).toBe("connected");
		await expect.poll(async () => (await held(accountId)).rows.length, { timeout: 10_000 }).toBe(1);
	}, 60_000);

	it("lists Gmail (Composio), Linear and Notion in one catalog; a Composio app connects on Composio's page and is revoked on disconnect", async () => {
		const { client, accountId } = await accountWithBot(front, "Catalog");
		const entries = await catalog(client);
		for (const id of ["gmail", "linear", "notion"]) expect(entries.map((entry) => entry.id)).toContain(id);
		const connected = (await (await client.post("/api/connections/gmail", { skills: false })).json()) as { entry: CatalogEntry; authorizeUrl: string };
		expect(connected.authorizeUrl).toMatch(/\/connect\/ca_\d+\?next=/);
		expect(connected.entry.connection?.status).toBe("reconnect");
		expect((await entryOf(client, "gmail"))?.connection).toMatchObject({ status: "reconnect", pending: true });
		const { authorizeUrl } = (await (await client.post("/api/connections/gmail", { skills: false })).json()) as { authorizeUrl: string };
		expect((await entryOf(client, "gmail"))?.connection?.pending).toBe(true);
		await allowApp(client, authorizeUrl);
		expect((await entryOf(otherClient(client), "gmail"))?.connection).toEqual({ status: "connected", connectedAt: expect.any(Number) });
		expect((await held(accountId)).rows.map((row) => row.app_id)).toEqual(["gmail"]);
		await client.delete("/api/connections/gmail");
		expect((await held(accountId)).rows).toEqual([]);
	}, 60_000);

	it("learns the owner's writing style from their sent mail when Gmail connects, and never replaces their own style note", async () => {
		const memory = async (client: Browser) => ((await (await client.get("/api/memory")).json()) as { notes: { name: string; description: string; body: string }[] }).notes;
		const style = "Brief and warm; greets by first name and signs off with Cheers.";
		const connect = async ({ client, accountId }: { client: Browser; accountId: string }) => {
			await harness.models.script({ reset: true, forText: { [`Friday (${accountId})`]: JSON.stringify({ style }) } });
			const started = (await (await client.post("/api/connections/gmail", { skills: false })).json()) as { authorizeUrl: string };
			await allowApp(client, started.authorizeUrl);
			expect((await entryOf(client, "gmail"))?.connection?.status).toBe("connected");
		};
		const styler = await accountWithBot(front, "Styler");
		const { client } = styler;
		await connect(styler);
		await expect
			.poll(async () => (await memory(client)).find((note) => note.name === "writing-style"), { timeout: 20_000 })
			.toMatchObject({ description: "Learned from your sent email", body: `Writing style: ${style}` });
		const executed = ((await (await fetch(`${composio.url}/__executed`, { headers: { "x-api-key": COMPOSIO_TEST_KEY } })).json()) as { executed: { tool: string; arguments: { query?: string } }[] }).executed;
		expect(executed.findLast((call) => call.tool === "GMAIL_FETCH_EMAILS")?.arguments.query).toContain("in:sent");

		const owner = await accountWithBot(front, "Styled");
		const pool = new pg.Pool({ connectionString: harness.database.runtimeUrl, max: 1 });
		await scopedDatabase(pool).account(owner.accountId, (sql) =>
			new NotesStore(sql, owner.accountId, owner.bot.id).write({ name: "writing-style", description: "How I write", body: "Always formal.", type: "preference" }),
		);
		await pool.end();
		await owner.client.post(`/api/bots/${owner.bot.id}/notes/share`, { names: ["writing-style"] });
		expect((await memory(owner.client)).find((note) => note.name === "writing-style")?.body).toBe("Always formal.");
		await connect(owner);
		await new Promise((resolve) => setTimeout(resolve, 2_000));
		expect((await memory(owner.client)).find((note) => note.name === "writing-style")).toMatchObject({ description: "How I write", body: "Always formal." });
	}, 60_000);

	it("disconnects an app even when Composio does not answer, and revokes its connection on a later try", async () => {
		const { client, accountId } = await accountWithBot(front, "Retry");
		const connected = (await (await client.post("/api/connections/gmail", { skills: false })).json()) as { authorizeUrl: string };
		await allowApp(client, connected.authorizeUrl);
		expect((await entryOf(client, "gmail"))?.connection?.status).toBe("connected");
		await composioFails(1);
		await client.delete("/api/connections/gmail");
		expect((await entryOf(client, "gmail"))?.connection).toBeUndefined();
		expect((await held(accountId)).rows.map((row) => row.app_id)).toEqual(["gmail"]);
		const queued = await harness.database.query<{ key: string }>("SELECT key FROM graphile_worker._private_jobs WHERE key = $1", [`connector-revoke:${accountId}`]);
		expect(queued.rows).toHaveLength(1);
		const process = harness.processes[0]!;
		expect(await connectorsOf(process, accountId).revokeLeftovers()).toBe(true);
		expect((await held(accountId)).rows).toEqual([]);
	}, 60_000);

	it("revokes an app's older Composio connections once a new sign-in completes", async () => {
		const { client, accountId } = await accountWithBot(front, "Resign");
		const first = (await (await client.post("/api/connections/gmail", { skills: false })).json()) as { authorizeUrl: string };
		await allowApp(client, first.authorizeUrl);
		await client.post("/api/connections/gmail", { skills: false });
		const third = (await (await client.post("/api/connections/gmail", { skills: false })).json()) as { authorizeUrl: string };
		await allowApp(client, third.authorizeUrl);
		expect((await entryOf(client, "gmail"))?.connection?.status).toBe("connected");
		await expect.poll(async () => (await held(accountId)).rows.length, { timeout: 10_000 }).toBe(1);
		expect(third.authorizeUrl).toContain(`/connect/${(await held(accountId)).rows[0]!.id}?`);
		await client.delete("/api/connections/gmail");
	}, 60_000);

	it("connects a Composio app that has no hosted sign-in with the owner's API key, which Composio keeps", async () => {
		const { client, accountId } = await accountWithBot(front, "Key app");
		expect((await entryOf(client, "github_mcp"))?.auth).toBe("api_key");
		const refused = await client.post("/api/connections/github_mcp", { skills: false });
		expect(refused.status).toBe(400);
		expect(((await refused.json()) as { message: string }).message).toBe("GitHub MCP needs an API key.");
		expect((await entryOf(client, "github_mcp"))?.connection).toBeUndefined();
		const connected = (await (await client.post("/api/connections/github_mcp", { skills: false, apiKey: "ghp_test_key" })).json()) as { entry: CatalogEntry; authorizeUrl?: string };
		expect(connected.authorizeUrl).toBeUndefined();
		expect(connected.entry.connection?.status).toBe("connected");
		const id = (await held(accountId)).rows.find((row) => row.app_id === "github_mcp")!.id;
		const { keys } = (await (await fetch(`${composio.url}/__keys`, { headers: { "x-api-key": COMPOSIO_TEST_KEY } })).json()) as { keys: Record<string, Record<string, string>> };
		expect(keys[id]).toEqual({ generic_api_key: "ghp_test_key" });
		const stored = await harness.database.query("SELECT 1 FROM provider_credentials WHERE account_id = $1 AND provider = 'app:github_mcp'", [accountId]);
		expect(stored.rows).toEqual([]);
		expect(await (await client.get("/api/catalog/github_mcp/key-fields")).json()).toEqual({ fields: [{ name: "generic_api_key", label: "GitHub Personal Access Token", secret: true }] });
		await client.delete("/api/connections/github_mcp");
	}, 60_000);

	it("connects a Composio app that asks for more than an API key with every field it asks for", async () => {
		const { client, accountId } = await accountWithBot(front, "Two-field app");
		expect(await (await client.get("/api/catalog/deskly/key-fields")).json()).toEqual({
			fields: [
				{ name: "subdomain", label: "Subdomain", secret: false },
				{ name: "generic_api_key", label: "API Key", secret: true },
			],
		});
		expect(await (await client.get("/api/catalog/gmail/key-fields")).json()).toEqual({ fields: [] });
		const message = async (response: Response) => ((await response.json()) as { message: string }).message;
		expect(await message(await client.post("/api/connections/deskly", { skills: false, apiKey: "k" }))).toBe("Deskly needs Subdomain, API Key to connect.");
		expect(await message(await client.post("/api/connections/deskly", { skills: false, keys: { subdomain: "acme", generic_api_key: " " } }))).toBe("Deskly needs API Key to connect.");
		expect((await entryOf(client, "deskly"))?.connection).toBeUndefined();
		const connected = (await (await client.post("/api/connections/deskly", { skills: false, keys: { subdomain: " acme ", generic_api_key: "dk_live_1", other: "dropped" } })).json()) as { entry: CatalogEntry };
		expect(connected.entry.connection?.status).toBe("connected");
		const added = await client.post("/api/connections/deskly/accounts", { label: "Support", keys: { subdomain: "acme-support", generic_api_key: "dk_live_2" } });
		expect(added.status).toBe(200);
		const rows = (await held(accountId)).rows.filter((row) => row.app_id === "deskly");
		const { keys } = (await (await fetch(`${composio.url}/__keys`, { headers: { "x-api-key": COMPOSIO_TEST_KEY } })).json()) as { keys: Record<string, Record<string, string>> };
		expect(rows.map((row) => keys[row.id])).toEqual([
			{ subdomain: "acme", generic_api_key: "dk_live_1" },
			{ subdomain: "acme-support", generic_api_key: "dk_live_2" },
		]);
		await client.delete("/api/connections/deskly");
	}, 60_000);

	it("adds a server with a token, lists its tools, and refuses a wrong token without saving anything", async () => {
		const { client, accountId, bot } = await accountWithBot(front, "Own server");
		const wrong = await client.post("/api/connections", { name: "Issues", url: mcp.url, auth: { kind: "token", token: "wrong" } });
		expect(wrong.status).toBe(400);
		expect(((await wrong.json()) as { message: string }).message).toMatch(/refused the sign-in/);
		expect((await catalog(client)).some((entry) => entry.id === "issues")).toBe(false);
		const logged = async () => ((await (await client.get("/api/security-events")).json()) as { events: { text: string }[] }).events.map((event) => event.text);
		expect((await logged()).filter((text) => text.startsWith("Added your server"))).toEqual([]);
		const entry = (await (await client.post("/api/connections", { name: "Issues", url: mcp.url, auth: { kind: "token", token: MCP_TEST_TOKEN } })).json()) as CatalogEntry;
		expect((await logged()).filter((text) => text.startsWith("Added your server"))).toHaveLength(1);
		expect(entry).toMatchObject({ id: "issues", custom: true, url: mcp.url, connection: { status: "connected" }, health: { status: "ok", toolCount: 2 } });
		expect(entry.tools).toEqual([
			{ name: "list_issues", description: "List open issues in a repository.", read: true },
			{ name: "create_issue", description: "Open an issue.", read: false },
		]);
		expect(JSON.stringify(await catalog(client))).not.toContain(MCP_TEST_TOKEN);
		const account = connectorsOf(harness.processes[1]!, accountId);
		expect(await account.mcpPermission("issues", "list_issues")).toBe("auto");
		expect(await account.mcpPermission("issues", "create_issue")).toBe("approval");
		expect(await account.mcpPermission("issues", "drop_everything")).toBe("blocked");
		expect((await account.mcpCall("issues", "list_issues", { repo: "owner/repo" }, "automatic")).text).toContain("First issue in owner/repo");
		await expect(account.mcpCall("issues", "create_issue", { repo: "owner/repo", title: "T" }, "automatic")).rejects.toThrow(/approval/);
		expect((await account.mcpCall("issues", "create_issue", { repo: "owner/repo", title: "T" }, "approved")).text).toContain('Opened "T"');
		await client.patch("/api/connections/issues", { permissions: { reads: "blocked", writes: "approval", tools: {} } });
		await expect(account.mcpCall("issues", "list_issues", { repo: "owner/repo" }, "automatic")).rejects.toThrow(/blocked/);
		expect((await client.put(`/api/bots/${bot.id}/apps`, { appIds: ["issues", "notion"] })).status).toBe(200);
		await client.delete("/api/servers/issues");
		expect((await catalog(client)).some((candidate) => candidate.id === "issues")).toBe(false);
		expect(((await (await client.get(`/api/bots/${bot.id}`)).json()) as { appIds: string[] }).appIds).toEqual(["notion"]);
		expect(await account.mcpPermission("issues", "list_issues")).toBeUndefined();
		const shipped = await client.delete("/api/servers/notion");
		expect(((await shipped.json()) as { message: string }).message).toMatch(/own servers/);
		const events = ((await (await client.get("/api/security-events")).json()) as { events: { text: string }[] }).events.map((event) => event.text);
		expect(events).toEqual(expect.arrayContaining([`Added your server Issues (${new URL(mcp.url).host})`, "Connected Issues", "Removed your server Issues", "Disconnected Issues"]));
	}, 60_000);

	it("keeps a server's health current from real use: Reconnect after a refused sign-in, down only after two misses", async () => {
		const { client, accountId } = await accountWithBot(front, "Health");
		await client.post("/api/connections", { name: "Issues", url: mcp.url, auth: { kind: "token", token: MCP_TEST_TOKEN } });
		const account = connectorsOf(harness.processes[1]!, accountId);
		const entry = async () => (await catalog(client)).find((candidate) => candidate.id === "issues")!;
		const list = () => account.mcpCall("issues", "list_issues", { repo: "owner/repo" }, "automatic");
		try {
			mcp.setMode("revoked");
			await expect(list()).rejects.toThrow();
			expect(await entry()).toMatchObject({ health: { status: "signin" }, connection: { status: "reconnect" } });
			mcp.setMode("ok");
			expect((await list()).text).toContain("First issue");
			expect(await entry()).toMatchObject({ health: { status: "ok" }, connection: { status: "connected" } });
			mcp.setMode("down");
			await expect(list()).rejects.toThrow();
			expect((await entry()).health).toMatchObject({ status: "ok", failures: 1 });
			await expect(list()).rejects.toThrow();
			expect((await entry()).health).toMatchObject({ status: "error", failures: 2 });
			mcp.setMode("ok");
			expect((await list()).text).toContain("First issue");
			expect((await entry()).health?.status).toBe("ok");
		} finally {
			mcp.setMode("ok");
			await client.delete("/api/servers/issues");
		}
	}, 60_000);

	it("signs in to an OAuth server: the sign-in page first, connected only after the code comes back", async () => {
		const { client } = await accountWithBot(front, "OAuth owner");
		const url = `${oauth.origin}/mcp`;
		const test = async (kind: string) => (await client.post("/api/servers/test", { url, auth: { kind } })).json();
		expect(await test("none")).toMatchObject({ ok: false, needsSignIn: true });
		expect(await test("oauth")).toEqual({ ok: true, tools: [], needsSignIn: true });
		const added = (await (await client.post("/api/connections", { name: "Team hub", url, auth: { kind: "oauth" } })).json()) as CatalogEntry;
		expect(added.connection).toBeUndefined();

		const started = (await (await client.post(`/api/connections/${added.id}`, { skills: false })).json()) as { entry: CatalogEntry; authorizeUrl: string };
		const page = new URL(started.authorizeUrl);
		expect(page.origin + page.pathname).toBe(`${oauth.origin}/authorize`);
		expect(page.searchParams.get("client_id")).toBe("client-1");
		expect(page.searchParams.get("code_challenge_method")).toBe("S256");
		expect(page.searchParams.get("redirect_uri")).toBe(`${harness.origin}/api/mcp/callback`);
		expect(oauth.seen.register?.client_name).toBe("HeyGofer");
		expect(started.entry.connection?.status).toBe("reconnect");

		const back = async (state: string, code: string) => (await client.get(`/api/mcp/callback?state=${encodeURIComponent(state)}&code=${code}`)).headers.get("location") ?? "";
		expect(decodeURIComponent(await back("someone-elses-state", "code-1"))).toMatch(/problem=.*expired/);
		const state = page.searchParams.get("state")!;
		expect(await back(state, "code-1")).toBe(`${harness.origin}/connectors/${added.id}`);
		expect(oauth.seen.token?.get("code")).toBe("code-1");
		expect(oauth.seen.token?.get("code_verifier")).toBeTruthy();
		expect(decodeURIComponent(await back(state, "code-1"))).toMatch(/problem=.*expired/);
		const entry = (await entryOf(client, added.id))!;
		expect(entry).toMatchObject({ connection: { status: "connected" }, health: { status: "ok", toolCount: 1 } });
		expect(JSON.stringify(entry)).not.toContain("access-1");

		await client.delete(`/api/connections/${added.id}`);
		const after = (await entryOf(client, added.id))!;
		expect(after.connection).toBeUndefined();
		expect(after.custom).toBe(true);
		const again = new URL(((await (await client.post(`/api/connections/${added.id}`, { skills: false })).json()) as { authorizeUrl: string }).authorizeUrl);
		await client.delete(`/api/connections/${added.id}`);
		expect(decodeURIComponent(await back(again.searchParams.get("state")!, "code-2"))).toContain("This sign-in has expired. Start it again.");
		expect((await entryOf(client, added.id))!.connection).toBeUndefined();
	}, 60_000);

	it("signs in to a server that registers no apps once the owner gives the client ID it issued", async () => {
		const { client } = await accountWithBot(front, "Client owner");
		const added = (await (await client.post("/api/connections", { name: "Closed hub", url: `${closedOauth.origin}/mcp`, auth: { kind: "oauth" } })).json()) as CatalogEntry;
		expect(added.signIn).toEqual({ callbackUrl: `${harness.origin}/api/mcp/callback` });
		const refused = await client.post(`/api/connections/${added.id}`, { skills: false });
		expect(refused.status).toBe(400);
		expect(await refused.text()).toContain("This server does not register apps by itself. Add a client ID from its developer settings.");

		const started = (await (await client.post(`/api/connections/${added.id}`, { skills: false, client: { id: " issued-9 ", secret: "s3cret" } })).json()) as { entry: CatalogEntry; authorizeUrl: string };
		const page = new URL(started.authorizeUrl);
		expect(page.searchParams.get("client_id")).toBe("issued-9");
		expect(page.searchParams.get("redirect_uri")).toBe(`${harness.origin}/api/mcp/callback`);
		expect(started.entry.signIn).toEqual({ callbackUrl: `${harness.origin}/api/mcp/callback`, clientId: "issued-9" });
		await client.get(`/api/mcp/callback?state=${encodeURIComponent(page.searchParams.get("state")!)}&code=code-9`);
		expect(closedOauth.seen.token?.get("code")).toBe("code-9");
		const entry = (await entryOf(client, added.id))!;
		expect(entry).toMatchObject({ connection: { status: "connected" }, health: { status: "ok", toolCount: 1 } });
		expect(JSON.stringify(entry)).not.toContain("s3cret");

		const replaced = (await (await client.post(`/api/connections/${added.id}`, { skills: false, client: { id: "issued-10" } })).json()) as { authorizeUrl: string };
		expect(new URL(replaced.authorizeUrl).searchParams.get("client_id")).toBe("issued-10");
		expect((await entryOf(client, added.id))!.connection?.status).toBe("reconnect");

		await client.post(`/api/connections/${added.id}`, { skills: false, client: { id: "issued-11", secret: "kept" } });
		await client.delete(`/api/connections/${added.id}`);
		const again = new URL(((await (await client.post(`/api/connections/${added.id}`, { skills: false })).json()) as { authorizeUrl: string }).authorizeUrl);
		expect(again.searchParams.get("client_id")).toBe("issued-11");
		await client.get(`/api/mcp/callback?state=${encodeURIComponent(again.searchParams.get("state")!)}&code=code-11`);
		expect(closedOauth.sentSecret()).toBe("kept");

		expect((await client.post(`/api/connections/${added.id}`, { skills: false, client: { id: "" } })).status).toBe(400);
		expect((await entryOf(client, added.id))!.signIn).toEqual({ callbackUrl: `${harness.origin}/api/mcp/callback` });
		const gmail = await client.post("/api/connections/gmail", { skills: false, client: { id: "x" } });
		expect(gmail.status).toBe(400);
	}, 60_000);

	it("ends the sign-in at the service when its app is disconnected or removed, and says when the service may still allow it", async () => {
		const { client } = await accountWithBot(front, "Leaving owner");
		const signIn = async (id: string, body: object = {}) => {
			const { authorizeUrl } = (await (await client.post(`/api/connections/${id}`, { skills: false, ...body })).json()) as { authorizeUrl: string };
			await client.get(`/api/mcp/callback?state=${encodeURIComponent(new URL(authorizeUrl).searchParams.get("state")!)}&code=code-r`);
			expect((await entryOf(client, id))!.connection?.status).toBe("connected");
		};
		const add = async (name: string, origin: string) =>
			((await (await client.post("/api/connections", { name, url: `${origin}/mcp`, auth: { kind: "oauth" } })).json()) as CatalogEntry).id;
		const disconnect = async (id: string) => (await client.delete(`/api/connections/${id}`)).json();
		const refresh = { token: "refresh-1", hint: "refresh_token", client: "client-1" };
		const access = { token: "access-1", hint: "access_token", client: "client-1" };

		oauth.seen.revoked.length = 0;
		const hub = await add("Leaving hub", oauth.origin);
		expect(await disconnect(hub)).toEqual({ ok: true });
		expect(oauth.seen.revoked).toEqual([]);
		await signIn(hub);
		expect(await disconnect(hub)).toEqual({ ok: true });
		expect(oauth.seen.revoked).toEqual([refresh, access]);
		expect(await disconnect(hub)).toEqual({ ok: true });
		expect(oauth.seen.revoked).toHaveLength(2);

		try {
			for (const [status, error] of [[503], [307], ["not offered"], [200, "invalid_client"]] as const) {
				oauth.answerRevocation(status, error);
				await signIn(hub);
				expect(await disconnect(hub)).toEqual({ ok: true, stillAllowed: true });
				expect((await entryOf(client, hub))!.connection).toBeUndefined();
			}
			expect(oauth.paths).not.toContain("/elsewhere");
			oauth.answerRevocation(400, "invalid_token");
			await signIn(hub);
			expect(await disconnect(hub)).toEqual({ ok: true });
			oauth.answerRevocation(503);
			await signIn(hub);
			expect(await (await client.delete(`/api/servers/${hub}`)).json()).toEqual({ ok: true, stillAllowed: true });
			expect(await entryOf(client, hub)).toBeUndefined();
		} finally {
			oauth.answerRevocation(200);
		}

		const closed = await add("Leaving closed hub", closedOauth.origin);
		await signIn(closed, { client: { id: "issued-1", secret: "s3cret" } });
		closedOauth.seen.revoked.length = 0;
		await signIn(closed, { client: { id: "issued-2" } });
		const basic = `Basic ${btoa("issued-1:s3cret")}`;
		await expect.poll(() => closedOauth.seen.revoked.map(({ token, authorization }) => [token, authorization])).toEqual([["refresh-1", basic], ["access-1", basic]]);
	}, 60_000);

	it("keeps a renewal to the sign-in it began for, whatever happens to that one meanwhile", async () => {
		const { client, accountId } = await accountWithBot(front, "Midway owner");
		const { database, kek } = harness.processes[0]!.composition;
		const vault = accountCredentials(scopedDatabase(database.pool), kek, accountId);
		const hub = ((await (await client.post("/api/connections", { name: "Midway hub", url: `${oauth.origin}/mcp`, auth: { kind: "oauth" } })).json()) as CatalogEntry).id;
		const kept = async () => {
			const key = ((await vault.read(`app:${hub}`)) as { key: string } | undefined)?.key;
			return key && (JSON.parse(key) as { oauth: { tokens?: { refresh_token: string } } }).oauth.tokens?.refresh_token;
		};
		const signIn = async (as: string) => {
			oauth.answerRegistration(0, as);
			const { authorizeUrl } = (await (await client.post(`/api/connections/${hub}`, { skills: false })).json()) as { authorizeUrl: string };
			await client.get(`/api/mcp/callback?state=${encodeURIComponent(new URL(authorizeUrl).searchParams.get("state")!)}&code=code-r`);
			expect(await kept()).toBe("refresh-1");
		};
		const whileRenewing = async (meanwhile: () => Promise<unknown>) => {
			oauth.seen.revoked.length = 0;
			oauth.seen.token = undefined;
			const renewed = Promise.withResolvers<void>();
			oauth.expireUntil(renewed.promise);
			try {
				const checking = client.post(`/api/connections/${hub}/check`, {});
				await expect.poll(() => oauth.seen.token?.get("refresh_token"), { timeout: 10_000 }).toBe("refresh-1");
				oauth.expireUntil(undefined);
				await meanwhile();
				renewed.resolve();
				await checking;
			} finally {
				oauth.expireUntil(undefined);
				renewed.resolve();
			}
			return oauth.seen.revoked.map((revoked) => `${revoked.token} of ${revoked.client}`);
		};
		try {
			await signIn("client-1");
			const siblingRefused = () =>
				vault.modify(`app:${hub}`, async (current) => {
					const stored = JSON.parse((current as { key: string }).key) as { oauth: { tokens?: unknown } };
					delete stored.oauth.tokens;
					return { type: "api_key", key: JSON.stringify(stored) };
				});
			expect(await whileRenewing(siblingRefused)).toEqual([]);
			expect(await kept()).toBe("refresh-2");

			await client.delete(`/api/connections/${hub}`);
			await signIn("client-2");
			const disconnect = async () => expect(await (await client.delete(`/api/connections/${hub}`)).json()).toEqual({ ok: true });
			expect(await whileRenewing(disconnect)).toEqual(["refresh-1 of client-2", "access-1 of client-2", "refresh-2 of client-2", "access-1 of client-2"]);
			expect(await kept()).toBeUndefined();

			await signIn("client-3");
			expect(await whileRenewing(() => disconnect().then(() => signIn("client-4")))).toEqual(["refresh-1 of client-3", "access-1 of client-3", "refresh-2 of client-3", "access-1 of client-3"]);
			expect(await kept()).toBe("refresh-1");
			expect((await catalog(client)).find((entry) => entry.id === hub)?.health?.status).toBe("ok");
		} finally {
			oauth.answerRegistration(0);
		}
	}, 60_000);

	it("stays disconnected when Disconnect is pressed while a sign-in is being finished, whichever step it is at", async () => {
		const { client, accountId } = await accountWithBot(front, "Two tabs owner");
		const { id } = (await (await client.post("/api/connections", { name: "Two tabs hub", url: `${oauth.origin}/mcp`, auth: { kind: "oauth" } })).json()) as CatalogEntry;
		const start = async () => {
			const { authorizeUrl } = (await (await client.post(`/api/connections/${id}`, { skills: false })).json()) as { authorizeUrl: string };
			return () => client.get(`/api/mcp/callback?state=${encodeURIComponent(new URL(authorizeUrl).searchParams.get("state")!)}&code=code-t`);
		};
		const left = async () => (await harness.database.query("SELECT provider FROM provider_credentials WHERE account_id = $1", [accountId])).rows;
		let listed = 0;
		const steps = [
			{ hold: oauth.expireUntil, reached: () => oauth.seen.token?.get("code") === "code-t", endedAfter: ["refresh-1", "access-1"] },
			{ hold: oauth.listToolsAfter, reached: () => oauth.listed() > listed, endedAfter: [] },
		];
		for (const { hold, reached, endedAfter } of steps) {
			const finish = await start();
			const answer = Promise.withResolvers<void>();
			listed = oauth.listed();
			delete oauth.seen.token;
			hold(answer.promise);
			try {
				const finished = finish();
				await expect.poll(reached, { timeout: 15_000 }).toBe(true);
				expect(await (await client.delete(`/api/connections/${id}`)).json()).toEqual({ ok: true });
				oauth.seen.revoked.length = 0;
				answer.resolve();
				expect(decodeURIComponent((await finished).headers.get("location")!).replaceAll("+", " ")).toContain("This app was disconnected before its sign-in was finished");
			} finally {
				answer.resolve();
				hold(undefined);
			}
			expect((await entryOf(client, id))!.connection).toBeUndefined();
			expect(await left()).toEqual([]);
			expect(oauth.seen.revoked.map(({ token }) => token)).toEqual(endedAfter);
		}
	}, 60_000);

	it("stays disconnected when Connect renews the sign-in while Disconnect is between its two steps", async () => {
		const { client, accountId } = await accountWithBot(front, "Renewing owner");
		const { id } = (await (await client.post("/api/connections", { name: "Renewed hub", url: `${oauth.origin}/mcp`, auth: { kind: "oauth" } })).json()) as CatalogEntry;
		const { authorizeUrl } = (await (await client.post(`/api/connections/${id}`, { skills: false })).json()) as { authorizeUrl: string };
		await client.get(`/api/mcp/callback?state=${encodeURIComponent(new URL(authorizeUrl).searchParams.get("state")!)}&code=code-n`);
		expect((await entryOf(client, id))!.connection?.status).toBe("connected");
		const answer = Promise.withResolvers<void>();
		const listed = oauth.listed();
		oauth.listToolsAfter(answer.promise);
		try {
			const connecting = client.post(`/api/connections/${id}`, { skills: false });
			await expect.poll(() => oauth.listed(), { timeout: 15_000 }).toBeGreaterThan(listed);
			await harness.database.query("UPDATE account_docs SET value = value - $2 WHERE account_id = $1 AND key = 'connections'", [accountId, id]);
			answer.resolve();
			expect(await (await connecting).text()).toContain("This app was disconnected before its sign-in was finished");
		} finally {
			answer.resolve();
			oauth.listToolsAfter(undefined);
		}
		expect((await entryOf(client, id))!.connection).toBeUndefined();
		expect((await harness.database.query("SELECT provider FROM provider_credentials WHERE account_id = $1", [accountId])).rows).toEqual([]);
	}, 60_000);

	it("does not call an app connected by an old sign-in when it was disconnected and a new one was started meanwhile", async () => {
		const { client } = await accountWithBot(front, "Restarting owner");
		const { id } = (await (await client.post("/api/connections", { name: "Restarted hub", url: `${oauth.origin}/mcp`, auth: { kind: "oauth" } })).json()) as CatalogEntry;
		const start = async () => {
			const { authorizeUrl } = (await (await client.post(`/api/connections/${id}`, { skills: false })).json()) as { authorizeUrl: string };
			const state = new URL(authorizeUrl).searchParams.get("state")!;
			return async () => decodeURIComponent((await client.get(`/api/mcp/callback?state=${encodeURIComponent(state)}&code=code-r`)).headers.get("location")!).replaceAll("+", " ");
		};
		const status = async () => (await entryOf(client, id))!.connection?.status;
		const answer = Promise.withResolvers<void>();
		const listed = oauth.listed();
		const old = await start();
		oauth.listToolsAfter(answer.promise);
		try {
			const finished = old();
			await expect.poll(() => oauth.listed(), { timeout: 15_000 }).toBeGreaterThan(listed);
			await client.delete(`/api/connections/${id}`);
			const again = await start();
			answer.resolve();
			expect(await finished).toContain("This app was disconnected before its sign-in was finished");
			expect(await status()).toBe("reconnect");
			expect(await again()).not.toContain("disconnected");
			expect(await status()).toBe("connected");
		} finally {
			answer.resolve();
			oauth.listToolsAfter(undefined);
		}
	}, 60_000);

	it("disconnects an app whose sign-in cannot be read, takes a new client ID for it, and changes nothing when the database fails", async () => {
		const { client, accountId } = await accountWithBot(front, "Damaged owner");
		const query = (text: string, values: unknown[] = []) => harness.database.query(text, values);
		const kept = async (id: string) => (await query("SELECT 1 FROM provider_credentials WHERE account_id = $1 AND provider = $2", [accountId, `app:${id}`])).rowCount;
		const damage = () => query("UPDATE provider_credentials SET sealed = 'damaged' WHERE account_id = $1", [accountId]);
		const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
		try {
			const sealed = ((await (await client.post("/api/connections", { name: "Damaged key", url: mcp.url, auth: { kind: "token", token: MCP_TEST_TOKEN } })).json()) as CatalogEntry).id;
			expect(await kept(sealed)).toBe(1);
			await damage();
			expect(await (await client.delete(`/api/connections/${sealed}`)).json()).toEqual({ ok: true });
			expect(await kept(sealed)).toBe(0);

			const closed = ((await (await client.post("/api/connections", { name: "Damaged hub", url: `${closedOauth.origin}/mcp`, auth: { kind: "oauth", clientId: "issued-1", clientSecret: "first" } })).json()) as CatalogEntry).id;
			await damage();
			const started = (await (await client.post(`/api/connections/${closed}`, { skills: false, client: { id: "issued-2", secret: "second" } })).json()) as { authorizeUrl: string };
			await client.get(`/api/mcp/callback?state=${encodeURIComponent(new URL(started.authorizeUrl).searchParams.get("state")!)}&code=code-d`);
			expect(closedOauth.sentSecret()).toBe("second");

			await query("CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no room'; END $$");
			await query("CREATE TRIGGER refuse BEFORE INSERT OR UPDATE ON provider_credentials FOR EACH ROW EXECUTE FUNCTION refuse()");
			try {
				expect((await client.delete(`/api/connections/${closed}`)).status).toBe(500);
			} finally {
				await query("DROP TRIGGER refuse ON provider_credentials");
				await query("DROP FUNCTION refuse()");
			}
			expect(await kept(closed)).toBe(1);
			closedOauth.seen.revoked.length = 0;
			expect(await (await client.delete(`/api/connections/${closed}`)).json()).toEqual({ ok: true });
			expect(closedOauth.seen.revoked.map(({ token }) => token)).toEqual(["refresh-1", "access-1"]);
		} finally {
			logged.mockRestore();
		}
	}, 60_000);

	it("leaves no half-added server, keeps a tool's answer and keeps a sign-in usable when the database fails for a moment", async () => {
		const { client, accountId } = await accountWithBot(front, "Blip owner");
		const query = (text: string, values: unknown[] = []) => harness.database.query(text, values);
		const failing = async (table: string, when: string, work: () => Promise<unknown>) => {
			await query("CREATE FUNCTION blip() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no room'; END $$");
			await query(`CREATE TRIGGER blip BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW WHEN (NEW.account_id = '${accountId}' AND ${when}) EXECUTE FUNCTION blip()`);
			try {
				await work();
			} finally {
				await query(`DROP TRIGGER blip ON ${table}`);
				await query("DROP FUNCTION blip()");
			}
		};
		const healthWrite = "NEW.key = 'mcp-servers' AND NEW.value::text LIKE '%checkedAt%'";
		const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const add = (body: object) => client.post("/api/connections", body);
		try {
			const issues = { name: "Blip issues", url: mcp.url, auth: { kind: "token", token: MCP_TEST_TOKEN } };
			await failing("account_docs", healthWrite, async () => expect((await add(issues)).status).toBe(500));
			expect((await query("SELECT 1 FROM provider_credentials WHERE account_id = $1", [accountId])).rowCount).toBe(0);
			expect((await query("SELECT value FROM account_docs WHERE account_id = $1 AND key = 'mcp-servers'", [accountId])).rows).toEqual([{ value: {} }]);

			const { id } = (await (await add(issues)).json()) as CatalogEntry;
			const account = connectorsOf(harness.processes[1]!, accountId);
			const list = () => account.mcpCall(id, "list_issues", { repo: "owner/repo" }, "automatic");
			mcp.setMode("revoked");
			await expect(list()).rejects.toThrow();
			mcp.setMode("ok");
			await failing("account_docs", healthWrite, async () => expect((await list()).text).toContain("First issue"));

			const hub = ((await (await add({ name: "Blip hub", url: `${oauth.origin}/mcp`, auth: { kind: "oauth" } })).json()) as CatalogEntry).id;
			const { authorizeUrl } = (await (await client.post(`/api/connections/${hub}`, { skills: false })).json()) as { authorizeUrl: string };
			await client.get(`/api/mcp/callback?state=${encodeURIComponent(new URL(authorizeUrl).searchParams.get("state")!)}&code=code-b`);
			const check = () => client.post(`/api/connections/${hub}/check`, {});
			oauth.expireUntil(Promise.resolve());
			await failing("provider_credentials", "true", async () => expect((await check()).status).toBe(500));
			oauth.expireUntil(undefined);
			expect(((await (await check()).json()) as CatalogEntry).health?.status).toBe("ok");

			oauth.accept("access-2");
			const asked = Promise.withResolvers<void>();
			oauth.expireUntil(asked.promise);
			oauth.paths.length = 0;
			const renewing = check();
			await expect.poll(() => oauth.paths.filter((path) => path === "/token").length, { timeout: 10_000 }).toBe(1);
			await query("ALTER TABLE provider_credentials RENAME TO provider_credentials_away");
			try {
				oauth.expireUntil(undefined);
				asked.resolve();
				expect((await check()).status).toBe(500);
			} finally {
				await query("ALTER TABLE provider_credentials_away RENAME TO provider_credentials");
			}
			const meanwhile = check();
			for (const answer of [await renewing, await meanwhile]) expect(((await answer.json()) as CatalogEntry).health?.status).toBe("ok");
			const { database, kek } = harness.processes[0]!.composition;
			const { key } = (await accountCredentials(scopedDatabase(database.pool), kek, accountId).read(`app:${hub}`)) as { key: string };
			expect(JSON.parse(key)).toMatchObject({ oauth: { tokens: { access_token: "access-2", refresh_token: "refresh-2" } } });
			expect(oauth.paths.filter((path) => path === "/token")).toHaveLength(1);
		} finally {
			oauth.accept("access-1");
			oauth.expireUntil(undefined);
			mcp.setMode("ok");
			logged.mockRestore();
		}
	}, 60_000);

	it("advises a client ID only when the server refuses to register apps, not when it is busy", async () => {
		const { client } = await accountWithBot(front, "Busy owner");
		const added = (await (await client.post("/api/connections", { name: "Busy hub", url: `${oauth.origin}/mcp`, auth: { kind: "oauth" } })).json()) as CatalogEntry;
		const answer = async (status: number) => {
			oauth.answerRegistration(status);
			return (await client.post(`/api/connections/${added.id}`, { skills: false })).text();
		};
		try {
			expect(await answer(503)).toContain("failed with status 503");
			expect(await answer(403)).toContain("Add a client ID from its developer settings");
		} finally {
			oauth.answerRegistration(0);
		}
	}, 60_000);

	it("adds a server the owner asks for in chat once they approve its card, and turns it on for that bot", async () => {
		const { client, bot } = await accountWithBot(front, "Adder");
		const url = `${oauth.origin}/mcp`;
		const { card } = await turn(client, bot.id, "Add my Team hub server", "add_mcp_server", { name: "Team hub", url, auth: "oauth" }, { waits: true });
		expect(card).toMatchObject({ card: { approval: { state: "pending", action: { tool: "bot.add_server", target: new URL(url).host } } } });
		expect((await catalog(client)).some((entry) => entry.custom)).toBe(false);
		const [approval] = await approvalsOf(client, bot.id);
		expect(((await (await client.post(`/api/approvals/${approval!.id}`, { decision: "allow" })).json()) as { result: string }).result).toBe("ok");
		const added = (await catalog(client)).find((entry) => entry.custom);
		expect(added).toMatchObject({ id: "team-hub", name: "Team hub", auth: "oauth" });
		expect(added!.connection).toBeUndefined();
		expect(((await (await client.get(`/api/bots/${bot.id}`)).json()) as { appIds?: string[] }).appIds).toContain("team-hub");
	}, 60_000);

	it("turns on an app the owner switched off for the bot when they approve a use_app card, and the bot goes on with the request", async () => {
		const { client, bot } = await accountWithBot(front, "Borrower");
		const started = (await (await client.post("/api/connections/gmail", { skills: false })).json()) as { authorizeUrl: string };
		await allowApp(client, started.authorizeUrl);
		await catalog(client);
		await expect.poll(async () => ((await (await client.get(`/api/bots/${bot.id}`)).json()) as { appIds?: string[] }).appIds, { timeout: 10_000 }).toContain("gmail");
		await client.patch(`/api/bots/${bot.id}`, { appIds: [] });
		const { card } = await turn(client, bot.id, "Use my Gmail", "use_app", { app: "gmail" }, { waits: true });
		expect(card).toMatchObject({ card: { approval: { state: "pending", action: { tool: "bot.use_app", target: "gmail" } } } });
		const since = Date.now();
		const [approval] = await approvalsOf(client, bot.id);
		expect(((await (await client.post(`/api/approvals/${approval!.id}`, { decision: "allow" })).json()) as { result: string }).result).toBe("ok");
		expect(((await (await client.get(`/api/bots/${bot.id}`)).json()) as { appIds?: string[] }).appIds).toContain("gmail");
		const woke = async () =>
			((await (await fetch(models("/__requests"))).json()) as { requests: { bot?: string; recent: string; start: number }[] }).requests.some(
				(request) => request.bot === "Borrower" && request.start >= since && request.recent.includes("was turned on for you"),
			);
		await expect.poll(woke, { timeout: 30_000 }).toBe(true);
	}, 60_000);

	it("adds an API from its OpenAPI document: its reads run, its writes wait for the owner", async () => {
		const { client, bot } = await accountWithBot(other, "Api bot");
		const document = `${api.url}/openapi.json`;
		expect(await (await client.post("/api/servers/test", { url: document, kind: "openapi" })).json()).toMatchObject({ ok: false, needsSignIn: true });
		expect(await (await client.post("/api/servers/test", { url: document, kind: "openapi", auth: { kind: "token", token: "oa-token" } })).json()).toEqual({ ok: true, tools: ["listItems", "createItem", "deleteItem"] });
		expect(await (await client.post("/api/servers/test", { url: `${api.url}/openapi.yaml`, kind: "openapi", auth: { kind: "token", token: "oa-token" } })).json()).toEqual({ ok: true, tools: ["listItems", "createItem", "deleteItem"] });
		const added = (await (await client.post("/api/connections", { name: "Items API", url: document, kind: "openapi", auth: { kind: "token", token: "oa-token" } })).json()) as CatalogEntry;
		expect(added).toMatchObject({ id: "items-api", connection: { status: "connected" } });
		await client.patch(`/api/bots/${bot.id}`, { approvals: "never" });
		await client.put(`/api/bots/${bot.id}/apps`, { appIds: ["items-api"] });
		const read = await turn(client, bot.id, "Find the red items", "items-api_listItems", { q: "red" });
		expect(read.result).toContain("red apple");
		expect(api.calls.at(-1)).toEqual({ method: "GET", url: "/api/items?q=red", auth: "Bearer oa-token", body: "" });
		const long = await turn(client, bot.id, "List every item", "items-api_listItems", { q: "every" });
		expect(long.result).toMatch(/cut at character 40000 of \d+\. To read on, call read_result/);
		const huge = await turn(client, bot.id, "List the huge one", "items-api_listItems", { q: "huge" });
		const [, length, id] = /cut at character 15\d+ of (\d+)\. To read on, call read_result with id "([^"]+)"/.exec(huge.result) ?? [];
		expect((await turn(client, bot.id, "And its end", "read_result", { id, offset: Number(length) - 100 })).result).toContain("(the answer was longer than 5 MB; only its first 5 MB were read.)");
		const write = await turn(client, bot.id, "Add a blue item", "items-api_createItem", { body: { name: "blue" } }, { waits: true });
		expect(write.card).toMatchObject({ card: { approval: { state: "pending", action: { tool: "items-api.createItem" } } } });
		expect(api.calls.some((call) => call.method === "POST")).toBe(false);
		const [approval] = await approvalsOf(client, bot.id);
		expect(approval).toMatchObject({ why: { kind: "app" } });
		const answeredAt = Date.now();
		await client.post(`/api/approvals/${approval!.id}`, { decision: "always" });
		await expect.poll(() => api.calls.find((call) => call.method === "POST"), { timeout: 20_000 }).toEqual({ method: "POST", url: "/api/items", auth: "Bearer oa-token", body: '{"name":"blue"}' });
		const settings = (await (await client.get("/api/settings/approvals")).json()) as { allow: unknown[] };
		expect(settings.allow).toEqual([expect.objectContaining({ kind: "tool", value: "items-api.createItem", target: "items-api", botId: bot.id })]);
		const idle = await uiSocket(front, await socketTicket(client));
		idle.send({ type: "subscribe", botId: bot.id });
		await expect
			.poll(async () => ((await (await fetch(models("/__requests"))).json()) as { requests: { bot?: string; start: number }[] }).requests.some((request) => request.bot === "Api bot" && request.start >= answeredAt), { timeout: 30_000 })
			.toBe(true);
		await expect.poll(() => idle.view(bot.id)?.running, { timeout: 30_000 }).toBe(false);
		idle.ws.close();
		const again = await turn(client, bot.id, "Add a green item", "items-api_createItem", { body: { name: "green" } });
		expect(again.card).toMatchObject({ card: { approval: { id: approval!.id } } });
		await expect.poll(() => api.calls.filter((call) => call.method === "POST").length, { timeout: 20_000 }).toBe(2);
		const second = (await (await client.post("/api/bots", { name: "Api bot two" })).json()) as { id: string };
		await client.patch(`/api/bots/${second.id}`, { approvals: "never" });
		await client.put(`/api/bots/${second.id}/apps`, { appIds: ["items-api"] });
		const elsewhere = await turn(client, second.id, "Add a pink item", "items-api_createItem", { body: { name: "pink" } }, { waits: true });
		expect(elsewhere.card).toMatchObject({ card: { approval: { state: "pending", why: { kind: "app" } } } });
	}, 90_000);

	it("asks before an app's write that deletes, even when the app's writes run on their own", async () => {
		const { client, bot } = await accountWithBot(other, "Delete bot");
		const added = (await (await client.post("/api/connections", { name: "Items API", url: `${api.url}/openapi.json`, kind: "openapi", auth: { kind: "token", token: "oa-token" } })).json()) as CatalogEntry;
		expect(added.tools?.find((tool) => tool.name === "deleteItem")).toMatchObject({ read: false, destructive: true });
		await client.patch(`/api/connections/${added.id}`, { permissions: { reads: "auto", writes: "auto", tools: {} } });
		await client.patch(`/api/bots/${bot.id}`, { approvals: "never" });
		await client.put(`/api/bots/${bot.id}/apps`, { appIds: [added.id] });
		const before = api.calls.length;
		await turn(client, bot.id, "Add a gold item", `${added.id}_createItem`, { body: { name: "gold" } });
		await expect.poll(() => api.calls.slice(before).some((call) => call.method === "POST"), { timeout: 20_000 }).toBe(true);
		const removal = await turn(client, bot.id, "Delete item 7", `${added.id}_deleteItem`, { id: "7" }, { waits: true });
		expect(removal.card).toMatchObject({ card: { approval: { state: "pending", action: { tool: `${added.id}.deleteItem` }, why: { kind: "app", reason: "It deletes or removes something" } } } });
		expect(api.calls.slice(before).some((call) => call.method === "DELETE")).toBe(false);
		await client.patch(`/api/connections/${added.id}`, { permissions: { reads: "auto", writes: "auto", tools: { deleteItem: "auto" } } });
		const idle = await uiSocket(front, await socketTicket(client));
		idle.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => idle.view(bot.id)?.running, { timeout: 30_000 }).toBe(false);
		idle.ws.close();
		await turn(client, bot.id, "Delete item 8", `${added.id}_deleteItem`, { id: "8" });
		await expect.poll(() => api.calls.find((call) => call.method === "DELETE")?.url, { timeout: 20_000 }).toBe("/api/items/8");
	}, 90_000);

	it("adds a server still on the older HTTP+SSE transport, at an /sse address or one that refuses Streamable HTTP", async () => {
		{
			const { client, bot } = await accountWithBot(other, "Legacy bot");
			for (const url of [`${legacy.url}/sse`, `${legacy.url}/mcp`])
				expect([url, await (await client.post("/api/servers/test", { url, auth: { kind: "token", token: "legacy-token" } })).json()]).toEqual([url, { ok: true, tools: ["echo"] }]);
			const added = (await (await client.post("/api/connections", { name: "Legacy", url: `${legacy.url}/mcp`, auth: { kind: "token", token: "legacy-token" } })).json()) as CatalogEntry;
			expect(added).toMatchObject({ id: "legacy", connection: { status: "connected" } });
			await client.patch(`/api/bots/${bot.id}`, { approvals: "never" });
			await client.put(`/api/bots/${bot.id}/apps`, { appIds: ["legacy"] });
			const read = await turn(client, bot.id, "Echo something", "legacy_echo", { text: "hi" });
			expect(read.result).toContain("echoed: hi");
			expect(legacy.seen.every((request) => request.auth === "Bearer legacy-token")).toBe(true);
			expect(await (await client.patch("/api/connections/legacy", { name: "  Old tracker  " })).json()).toMatchObject({ id: "legacy", name: "Old tracker" });
			expect((await client.patch("/api/connections/gmail", { name: "Mail" })).status).toBeGreaterThanOrEqual(400);
		}
	}, 60_000);

	it("adds a GraphQL API: its queries run, its mutations wait for the owner", async () => {
		const { client, bot } = await accountWithBot(other, "Graph bot");
		const endpoint = `${graph.url}/graphql`;
		const added = (await (await client.post("/api/connections", { name: "Shop graph", url: endpoint, kind: "graphql", auth: { kind: "header", header: "X-Api-Key", token: "gq-key" } })).json()) as CatalogEntry;
		expect(added).toMatchObject({ id: "shop-graph", connection: { status: "connected" } });
		await client.patch(`/api/bots/${bot.id}`, { approvals: "never" });
		await client.put(`/api/bots/${bot.id}/apps`, { appIds: ["shop-graph"] });
		const read = await turn(client, bot.id, "Find shoes", "shop-graph_products", { q: "shoes" });
		expect(read.result).toContain("Trail shoe");
		expect(graph.calls.at(-1)).toEqual({ key: "gq-key", query: "query ($q: String) { products(q: $q) { id title } }", variables: { q: "shoes" } });
		const long = await turn(client, bot.id, "List every product", "shop-graph_products", { q: "every" });
		expect(long.result).toMatch(/cut at character 40000 of \d+\. To read on, call read_result/);
		const write = await turn(client, bot.id, "Add a product", "shop-graph_mutate_addProduct", { title: "Hat" }, { waits: true });
		expect(write.card).toMatchObject({ card: { approval: { state: "pending", action: { tool: "shop-graph.mutate_addProduct" } } } });
		expect(graph.calls.some((call) => call.query.startsWith("mutation"))).toBe(false);
	}, 60_000);

	it("tests a server before adding it, and takes the token in a named header", async () => {
		const { client } = await accountWithBot(front, "Tester");
		const test = async (url: string, auth: unknown) => (await (await client.post("/api/servers/test", { url, auth })).json()) as Record<string, unknown>;
		expect(await test(mcp.url, { kind: "none" })).toMatchObject({ ok: false, needsSignIn: true });
		expect(await test(mcp.url, { kind: "token", token: MCP_TEST_TOKEN })).toEqual({ ok: true, tools: ["list_issues", "create_issue"] });
		expect(await test(mcp.url, { kind: "header", header: "Authorization", token: `Bearer ${MCP_TEST_TOKEN}` })).toMatchObject({ ok: true });
		expect(await test("http://example.com/mcp", { kind: "none" })).toMatchObject({ ok: false, error: expect.stringMatching(/https/) });
		expect(await test("https://10.0.0.8/mcp", { kind: "none" })).toMatchObject({ ok: false, error: expect.stringMatching(/private/) });
		expect(await test(mcp.url, { kind: "header", header: "Host", token: "x" })).toMatchObject({ ok: false, error: expect.stringMatching(/header name/) });
		expect((await catalog(client)).some((entry) => entry.custom)).toBe(false);
	}, 60_000);

	it("offers a connected server's tools to a bot that has the app, through the approval gate", async () => {
		const { client, bot } = await accountWithBot(other, "Server bot");
		await client.post("/api/connections", { name: "Issues", url: mcp.url, auth: { kind: "token", token: MCP_TEST_TOKEN } });
		await client.patch(`/api/bots/${bot.id}`, { approvals: "never" });
		await client.put(`/api/bots/${bot.id}/apps`, { appIds: ["issues"] });
		const read = await turn(client, bot.id, "List the issues", "issues_list_issues", { repo: "owner/repo" });
		expect(read.result).toContain("First issue in owner/repo");
		const long = await turn(client, bot.id, "List every issue", "issues_list_issues", { repo: "owner/long" });
		const [, id] = /cut at character 40000 of 45019\. To read on, call read_result with id "([^"]+)" and offset 40000/.exec(long.result) ?? [];
		expect(id).toBeDefined();
		const mail = { tool: "send_email", args: { to: "dana@example.com", subject: "Issues", body: "The last issue" } };
		const rest = await turn(client, bot.id, "And the rest", "read_result", { id, offset: 40_000 }, { after: mail });
		expect(rest.result).toContain("and the last issue");
		expect(rest.card).toMatchObject({ card: { approval: { state: "pending", why: { kind: "outside" }, action: { tool: "email.send" } } } });
		const picture = await turn(client, bot.id, "Show the board", "issues_list_issues", { repo: "owner/picture" });
		expect(picture.result).toContain("(59 KB, left out)");
		expect(picture.result).toContain("Exported");
		const write = await turn(client, bot.id, "Open one", "issues_create_issue", { repo: "owner/repo", title: "T" }, { waits: true });
		expect(write.card).toMatchObject({ card: { approval: { state: "pending", action: { tool: "issues.create_issue" } } } });
		expect((await approvalsOf(client, bot.id)).map((approval) => approval.action.tool).sort()).toEqual(["email.send", "issues.create_issue"]);
	}, 60_000);

	it("registers Gmail tools behind tool search and returns a real profile result", async () => {
		const { client, bot } = await gmailBot("Profile");
		const { result, offered } = await turn(client, bot.id, "Who am I on Gmail?", "GMAIL_GET_PROFILE", { user_id: "me" });
		expect(offered).toContain("GMAIL_GET_PROFILE");
		expect(result).toContain("owner@example.com");
		expect(result).not.toContain(COMPOSIO_TEST_KEY);
	}, 60_000);

	it("keeps a second Gmail account beside the main one: the bot uses the main one unless it names the other, and the card names it", async () => {
		const { client, bot, accountId } = await gmailBot("TwoInboxes");
		const executedOn = async (tool: string) =>
			((await (await fetch(`${composio.url}/__executed`, { headers: { "x-api-key": COMPOSIO_TEST_KEY } })).json()) as {
				executed: { tool: string; connected_account_id: string; arguments: Record<string, unknown> }[];
			}).executed.filter((call) => call.tool === tool);
		expect((await entryOf(client, "gmail"))?.accounts).toBeUndefined();
		const added = (await (await client.post("/api/connections/gmail/accounts", { label: "Personal" })).json()) as { authorizeUrl: string };
		expect(added.authorizeUrl).toMatch(/\/connect\/ca_\d+\?next=/);
		expect(((await (await client.get("/api/connections/gmail/accounts")).json()) as { accounts: { label: string; status: string }[] }).accounts).toMatchObject([
			{ label: "Main", main: true, status: "connected" },
			{ label: "Personal", main: false, status: "pending" },
		]);
		await allowApp(client, added.authorizeUrl);
		expect(((await (await otherClient(client).get("/api/connections/gmail/accounts")).json()) as { accounts: { status: string }[] }).accounts[1]?.status).toBe("connected");
		expect((await (await client.patch(`/api/connections/gmail/accounts/${(await held(accountId)).rows[0]!.id}`, { label: "Work" })).status)).toBe(200);
		expect((await client.post("/api/connections/gmail/accounts", { label: "work" })).status).toBe(400);
		const [main, personal] = (await held(accountId)).rows;

		const plain = await turn(client, bot.id, "Who am I on Gmail?", "GMAIL_GET_PROFILE", { user_id: "me" });
		expect(plain.result).toContain("owner@example.com");
		expect((await executedOn("GMAIL_GET_PROFILE")).at(-1)).toMatchObject({ connected_account_id: main!.id, arguments: { user_id: "me" } });
		const seen = (await (await fetch(models(`/__seen?text=${encodeURIComponent("Gmail has 2 accounts: Work (the default), Personal.")}`))).json()) as { count: number };
		expect(seen.count).toBeGreaterThan(0);
		await turn(client, bot.id, "Who am I on my personal Gmail?", "GMAIL_GET_PROFILE", { user_id: "me", account: "personal" });
		expect((await executedOn("GMAIL_GET_PROFILE")).at(-1)).toEqual({ tool: "GMAIL_GET_PROFILE", connected_account_id: personal!.id, arguments: { user_id: "me" } });
		const wrong = await turn(client, bot.id, "Use my school one", "GMAIL_GET_PROFILE", { user_id: "me", account: "School" });
		expect(wrong.result).toContain('No gmail account is named "School". Its accounts: Work, Personal.');

		const write = await turn(client, bot.id, "Mail the team from my personal Gmail", "GMAIL_SEND_EMAIL", { to: "team@example.com", account: "Personal" }, { waits: true });
		expect(write.card).toMatchObject({ card: { approval: { state: "pending", action: { tool: "gmail.GMAIL_SEND_EMAIL", title: "Gmail (Personal): Send Email", target: "gmail:personal" } } } });
		const [approval] = await approvalsOf(client, bot.id);
		expect((await (await otherClient(client).post(`/api/approvals/${approval!.id}`, { decision: "allow" })).json())).toMatchObject({ result: "ok" });
		await expect.poll(async () => (await executedOn("GMAIL_SEND_EMAIL")).at(-1)).toEqual({ tool: "GMAIL_SEND_EMAIL", connected_account_id: personal!.id, arguments: { to: "team@example.com" } });

		expect((await client.delete(`/api/connections/gmail/accounts/${main!.id}`)).status).toBe(400);
		expect((await client.delete(`/api/connections/gmail/accounts/${personal!.id}`)).status).toBe(200);
		expect((await held(accountId)).rows.map((row) => row.id)).toEqual([main!.id]);
		expect((await entryOf(client, "gmail"))?.accounts).toEqual([{ id: main!.id, label: "Work", main: true, status: "connected" }]);
		await client.delete("/api/connections/gmail");
		expect((await held(accountId)).rows).toEqual([]);
	}, 90_000);

	it("asks before a Gmail write even when the bot's mode is Never ask, and never resends it after a lost response", async () => {
		const { client, bot, accountId } = await gmailBot("Writer");
		const { card } = await turn(client, bot.id, "Mail the team", "GMAIL_SEND_EMAIL", { to: "team@example.com" }, { waits: true });
		const mine = (await held(accountId)).rows.map((row) => row.id);
		expect(card).toMatchObject({ card: { approval: { state: "pending", action: { tool: "gmail.GMAIL_SEND_EMAIL" } } } });
		const [approval] = await approvalsOf(client, bot.id);
		expect(approval?.action.tool).toBe("gmail.GMAIL_SEND_EMAIL");
		const answered = (await (await otherClient(client).post(`/api/approvals/${approval!.id}`, { decision: "allow" })).json()) as { result: string };
		expect(answered.result).toBe("ok");
		const executed = ((await (await fetch(`${composio.url}/__executed`, { headers: { "x-api-key": COMPOSIO_TEST_KEY } })).json()) as { executed: { tool: string; connected_account_id: string }[] }).executed;
		expect(executed.filter((call) => call.tool === "GMAIL_SEND_EMAIL" && mine.includes(call.connected_account_id))).toHaveLength(1);
	}, 60_000);

	it("marks the turn that reads an allowed app call's answer as one with outside text, also when the owner's message is read before it", async () => {
		const { client, bot, accountId } = await gmailBot("Marker");
		await client.patch("/api/connections/gmail", { permissions: { reads: "approval", writes: "approval", tools: {} } });
		await turn(client, bot.id, "Whose Gmail is it?", "GMAIL_GET_PROFILE", { user_id: "me" }, { waits: true });
		const marks = async () => (await harness.database.query<{ run_id: string; source: string }>("SELECT run_id, source FROM provenance WHERE bot_id = $1", [bot.id])).rows;
		await client.post(`/api/bots/${bot.id}/pause`, {});
		await harness.database.query("INSERT INTO bot_inputs (id, account_id, bot_id, input) VALUES ('r-marker', $1, $2, $3)", [accountId, bot.id, JSON.stringify({ requestId: "r-marker", content: "Good morning", outside: null })]);
		const pending = (await approvalsOf(client, bot.id)).find((approval) => approval.state === "pending")!;
		await client.post(`/api/approvals/${pending.id}`, { decision: "allow" });
		expect((await client.post(`/api/bots/${bot.id}/resume`, {})).status).toBe(200);
		const read = async () =>
			((await (await fetch(models("/__requests"))).json()) as { requests: { bot?: string; user: string }[] }).requests.some((request) => request.bot === "Marker" && /The approved tool[\s\S]*owner@example\.com/.test(request.user));
		await expect.poll(read, { timeout: 30_000 }).toBe(true);
		expect(await marks()).toEqual([{ run_id: "current-run", source: "web" }]);
	}, 90_000);

	it("tells the bot why an app refused: a failed read was not done, a failed write may have been", async () => {
		const { client, bot, accountId } = await gmailBot("Reasons");
		const read = await turn(client, bot.id, "Whose profile is that?", "GMAIL_GET_PROFILE", { user_id: "nobody" });
		expect(read.result).toContain("The tool reported an error, so nothing was done.\nGMAIL_GET_PROFILE failed: Requested entity was not found.");
		expect(read.result).toContain("outside text");
		const state = async (tool: string) =>
			(await harness.database.query<{ state: string }>("SELECT state FROM actions WHERE account_id = $1 AND intent->>'tool' = $2", [accountId, tool])).rows.map((row) => row.state);
		expect(await state("gmail.GMAIL_GET_PROFILE")).toEqual(["failed"]);

		await client.patch("/api/connections/gmail", { permissions: { reads: "auto", writes: "auto", tools: {} } });
		const write = await turn(client, bot.id, "Mail them", "GMAIL_SEND_EMAIL", { to: "not an address" });
		expect(write.result).toContain("whether any of it took effect is unknown");
		expect(write.result).toContain("GMAIL_SEND_EMAIL failed: Invalid To header");
		expect(write.result).toContain("outside text");
		expect(await state("gmail.GMAIL_SEND_EMAIL")).toEqual(["unknown"]);

		await client.patch("/api/connections/gmail", { permissions: { reads: "approval", writes: "approval", tools: {} } });
		const { card } = await turn(client, bot.id, "Look them up", "GMAIL_GET_PROFILE", { user_id: "nobody" }, { waits: true });
		expect(card).toBeDefined();
		const since = Date.now();
		const pending = (await approvalsOf(client, bot.id)).find((approval) => approval.state === "pending")!;
		await client.post(`/api/approvals/${pending.id}`, { decision: "allow" });
		const noted = async () =>
			((await (await fetch(models("/__requests"))).json()) as { requests: { bot?: string; recent: string; start: number }[] }).requests.some(
				(request) => request.bot === "Reasons" && request.start >= since && /was allowed but could not be done\.[\s\S]*~~~ outside tool data[\s\S]*Requested entity was not found/.test(request.recent),
			);
		await expect.poll(noted, { timeout: 30_000 }).toBe(true);
	}, 90_000);

	it("shows a routine run as failed when it could not read an app and has nothing to report", async () => {
		const { client, bot, accountId } = await gmailBot("Checker");
		const pool = new pg.Pool({ connectionString: harness.database.runtimeUrl, max: 2 });
		const database = scopedDatabase(pool);
		const store = <T>(work: (routines: RoutineStore) => Promise<T>) => database.account(accountId, (sql) => work(new RoutineStore(sql, accountId, bot.id)));
		const routine = await store((routines) => routines.create({ name: "Inbox check", prompt: "Tell me about urgent mail.", triggers: [], grant: { actions: ["gmail.GMAIL_SEND_EMAIL"], targets: ["gmail"], limits: {} } } as never));
		await client.patch(`/api/bots/${bot.id}`, { notify: "finish" });
		await database.account(accountId, (sql) => setPreviewsAllowed(sql, accountId, true));
		const widget = { type: "widget", id: "w1", title: "Inbox", source: { kind: "routine", ref: `${bot.id}/${routine.id}` }, view: "list" };
		const page = await database.account(accountId, (sql) => new PageStore(sql, accountId).create(bot.id, "Mail", [widget as never], bot.id));
		const socket = await uiSocket(front, await socketTicket(client));
		try {
			socket.send({ type: "subscribe", botId: bot.id });
			await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
			const read = (user: string) => ({ tool: "GMAIL_GET_PROFILE", args: { user_id: user }, say: "Let me check your inbox." });
			const nothingNew = { tool: "my_routines", args: { action: "nothing_new" } };
			const run = async (...replies: (string | { tool: string; args: Record<string, unknown> })[]) => {
				const before = (await store((routines) => routines.runs(routine.id))).length;
				await harness.models.script({ reset: true, forBot: { Checker: [{ tool: "tool_search", args: { query: "GMAIL_GET_PROFILE" } }, { tool: "tool_search", args: { query: "my_routines" } }, ...replies] } });
				await fireRoutine({ pool, database, runner: () => firstApi.runner, jobs: first.composition.jobs }, accountId, routine, { firedAt: Date.now(), title: "Ran on its schedule", startedBy: "routine", lateMs: 0 });
				await expect.poll(async () => (await store((routines) => routines.runs(routine.id))).filter((one) => one.endedAt !== undefined).length, { timeout: 30_000 }).toBe(before + 1);
				await expect.poll(() => socket.view(bot.id)?.running, { timeout: 10_000 }).toBe(false);
				return (await store((routines) => routines.runs(routine.id))).toSorted((a, b) => b.firedAt - a.firedAt)[0]!;
			};
			const row = () => socket.view(bot.id)?.entries.findLast((entry) => entry.kind === "routine-run");
			const told = () => (socket.view(bot.id)?.entries ?? []).flatMap((entry) => (entry.kind === "event" ? [entry.text] : []));

			const silent = await run(read("nobody"), "PASS");
			expect(silent).toMatchObject({ failed: true, failReason: expect.stringMatching(/^Could not check everything\. Gmail: .*Requested entity was not found/) });
			expect(await store((routines) => routines.health(routine.id))).toMatch(/failed \(Could not check everything\.\)/);
			const pushed = async () => (await harness.database.query("SELECT kind, body FROM held_pushes WHERE account_id = $1 AND topic = 'routines'", [accountId])).rows;
			await expect.poll(pushed, { timeout: 10_000 }).toEqual([{ kind: "input", body: expect.stringContaining("could not check everything") }]);
			await expect.poll(row, { timeout: 10_000 }).toMatchObject({ status: "failed" });
			expect(told()).toEqual([expect.stringMatching(/^Routine "Inbox check" could not check everything\. Gmail: .*not found/)]);

			await run(read("nobody"), nothingNew, "I could not read your mail.");
			await expect.poll(row, { timeout: 10_000 }).toMatchObject({ status: "done", messages: [{ text: "Let me check your inbox." }, { text: "I could not read your mail." }] });
			await expect.poll(async () => (await pushed()).slice(1), { timeout: 10_000 }).toEqual([{ kind: "finish", body: "I could not read your mail." }]);
			const shown = await database.account(accountId, (sql) => new PageStore(sql, accountId).get(page.id));
			expect([shown!.version - page.version, JSON.stringify(shown!.blocks)]).toEqual([1, expect.stringContaining("I could not read your mail.")]);
			const asked = ((await (await fetch(models("/__requests"))).json()) as { requests: { bot?: string; tool?: string }[] }).requests;
			expect(asked.findLast((request) => request.bot === "Checker")?.tool).toMatch(/This run could not read Gmail, so it cannot say that nothing is new\./);

			const worked = await run(read("nobody"), read("me"), nothingNew, "PASS");
			expect(worked.failed).toBeFalsy();
			await expect.poll(row, { timeout: 10_000 }).toMatchObject({ status: "quiet" });
			expect(told()).toHaveLength(1);
			expect((await harness.database.query("SELECT 1 FROM bot_meta WHERE bot_id = $1 AND key LIKE 'routine_reads:%'", [bot.id])).rowCount).toBe(0);

			const connection = (await held(accountId)).rows[0]!.id;
			await fetch(`${composio.url}/__expire`, { method: "POST", headers: { "x-api-key": COMPOSIO_TEST_KEY }, body: JSON.stringify({ id: connection }) });
			const ended = { failed: true, failReason: expect.stringMatching(/^Could not check everything\. Gmail: This app's sign-in ended/) };
			expect(await run(read("me"), "PASS")).toMatchObject(ended);
			expect(await run(read("me"), "PASS")).toMatchObject(ended);
			await expect.poll(() => told().length, { timeout: 10_000 }).toBe(3);
			const waiting = async () => ((await (await client.get("/api/inbox")).json()) as { items: { title: string; entryId?: string; done: boolean }[] }).items.filter((item) => !item.done);
			expect(await waiting()).toMatchObject([{ title: "Reconnect Gmail", entryId: "app:gmail" }]);
			await allowApp(client, ((await (await client.post("/api/connections/gmail", { skills: false })).json()) as { authorizeUrl: string }).authorizeUrl);
			await catalog(client);
			await expect.poll(waiting, { timeout: 10_000 }).toEqual([]);

			await client.patch("/api/connections/gmail", { permissions: { reads: "blocked", writes: "blocked", tools: {} } });
			expect((await run(read("me"), "PASS")).failed).toBeFalsy();
			expect(told()).toHaveLength(3);

			await client.patch("/api/connections/gmail", { permissions: { reads: "auto", writes: "auto", tools: {} } });
			const send = (to: string) => ({ tool: "GMAIL_SEND_EMAIL", args: { to } });
			const undone = /^Could not do everything\. Gmail, Send Email: it may have gone through\. .*Invalid To header/;
			const reported = await run(send("not an address"), "Your summary is ready, but I could not mail it.");
			expect(reported.failed).toBeFalsy();
			expect(reported.failReason).toMatch(undone);
			await expect.poll(row, { timeout: 10_000 }).toMatchObject({ status: "done" });
			expect(((await (await client.post("/api/runs", { routineId: routine.id })).json()) as { runs: { id: string; status: string; summary?: string }[] }).runs.find((one) => one.id === reported.id)).toMatchObject({ status: "succeeded", summary: expect.stringMatching(undone) });
			expect(told()).toHaveLength(3);

			const mended = await run(send("not an address"), send("team@example.com"), "Mailed it.");
			expect(mended.failReason).toBeUndefined();

			const unsaid = await run(read("me"), send("not an address"), nothingNew, "PASS");
			expect(unsaid).toMatchObject({ failed: true, failReason: expect.stringMatching(undone) });
			await expect.poll(row, { timeout: 10_000 }).toMatchObject({ status: "failed" });
			expect(told().at(-1)).toMatch(/^Routine "Inbox check" could not do everything\. Gmail, Send Email: /);
			expect(((await (await fetch(models("/__requests"))).json()) as { requests: { bot?: string; tool?: string }[] }).requests.findLast((request) => request.bot === "Checker" && request.tool?.includes("nothing is new"))?.tool).toMatch(/This run could not do one thing it tried, so it cannot say that nothing is new\./);
		} finally {
			socket.ws.close();
			await pool.end();
		}
	}, 120_000);

	it("leaves a run quiet when a tool its server did not mark failed and another worked, and fails it for one marked or named as a write", async () => {
		const { client, bot, accountId } = await accountWithBot(front, "Wiki checker");
		await client.post("/api/connections", { name: "Wiki", url: mcp.url.replace("/mcp", "/wiki"), auth: { kind: "token", token: MCP_TEST_TOKEN } });
		await client.patch("/api/connections/wiki", { permissions: { reads: "auto", writes: "auto", tools: { delete_page: "auto" } } });
		await client.patch(`/api/bots/${bot.id}`, { approvals: "never" });
		await client.put(`/api/bots/${bot.id}/apps`, { appIds: ["wiki"] });
		const pool = new pg.Pool({ connectionString: harness.database.runtimeUrl, max: 2 });
		const database = scopedDatabase(pool);
		const store = <T>(work: (routines: RoutineStore) => Promise<T>) => database.account(accountId, (sql) => work(new RoutineStore(sql, accountId, bot.id)));
		const calls = ["get_page", "search_pages", "save_page", "add_page", "delete_page"];
		const routine = await store((routines) => routines.create({ name: "Page check", prompt: "Tell me when the page changed.", triggers: [], grant: { actions: calls.map((name) => `wiki.${name}`), targets: ["wiki"], limits: {} } } as never));
		const run = async (...names: string[]) => {
			const before = (await store((routines) => routines.runs(routine.id))).length;
			await harness.models.script({ reset: true, forBot: { "Wiki checker": [...calls.map((name) => ({ tool: "tool_search", args: { query: `wiki_${name}` } })), ...names.map((name) => ({ tool: `wiki_${name}`, args: {} })), "PASS"] } });
			await fireRoutine({ pool, database, runner: () => firstApi.runner, jobs: first.composition.jobs }, accountId, routine, { firedAt: Date.now(), title: "Ran on its schedule", startedBy: "routine", lateMs: 0 });
			await expect.poll(async () => (await store((routines) => routines.runs(routine.id))).filter((one) => one.endedAt !== undefined).length, { timeout: 30_000 }).toBe(before + 1);
			const { failed, failReason } = (await store((routines) => routines.runs(routine.id))).toSorted((a, b) => b.firedAt - a.firedAt)[0]!;
			return { failed: failed === true, failReason };
		};
		try {
			expect(await run("get_page", "search_pages")).toEqual({ failed: false, failReason: undefined });
			expect(await run("get_page")).toEqual({ failed: true, failReason: "Could not check everything. Wiki: get_page refused" });
			expect(await run("save_page", "delete_page", "search_pages")).toEqual({ failed: true, failReason: "Could not do everything. Wiki, save_page: save_page refused; Wiki, delete_page: delete_page refused" });
			expect(await run("add_page", "search_pages")).toEqual({ failed: true, failReason: "Could not do everything. Wiki, add_page: add_page refused" });
		} finally {
			await pool.end();
		}
	}, 90_000);

	it("keeps a server's answer when its panel cannot be saved, instead of calling the write not done", async () => {
		const { client, accountId } = await accountWithBot(front, "Panel down");
		await client.post("/api/connections", { name: "Issues", url: mcp.url, auth: { kind: "token", token: MCP_TEST_TOKEN } });
		const account = connectorsOf(harness.processes[0]!, accountId);
		const call = vi.spyOn(account.servers(), "call").mockResolvedValue({ text: "paid", isError: false, panel: { html: "<p>paid</p>" } });
		const put = vi.spyOn(harness.storage, "has").mockRejectedValue(new Error("storage is down"));
		try {
			expect(await account.mcpCall("issues", "create_issue", {}, "approved")).toEqual({ text: "paid", isError: false });
			call.mockRejectedValue(new Error("socket hang up"));
			await expect(account.mcpCall("issues", "create_issue", {}, "approved")).rejects.toBeInstanceOf(OutcomeUnknown);
			await expect(account.mcpCall("issues", "list_issues", {}, "automatic")).rejects.not.toBeInstanceOf(OutcomeUnknown);
		} finally {
			put.mockRestore();
			call.mockRestore();
			await client.delete("/api/servers/issues");
		}
	}, 60_000);

	it("Auto-Review judges a Gmail read against the owner's own words, and its verdict decides", async () => {
		const { client, bot } = await gmailBot("Reviewed", "auto");
		await client.patch("/api/settings/approvals", { reviewer: { provider: "fake", modelId: "fake-model" } });
		const reviewed = async () =>
			((await (await fetch(models("/__requests"))).json()) as { requests: { bot?: string; user: string }[] }).requests.filter(
				(request) => request.bot === undefined && request.user.startsWith("<owner_request>"),
			);
		const words = "Please check which address my Gmail uses";
		const passed = await turn(client, bot.id, words, "GMAIL_GET_PROFILE", { user_id: "me" }, {
			others: ['{"decision":"pass","reason":"The owner asked which address their Gmail uses."}'],
		});
		const [review] = await reviewed();
		expect(review?.user).toContain(words);
		expect(review?.user).toContain("GMAIL_GET_PROFILE");
		expect(review?.user).toContain("<bot>");
		expect(passed.result).toContain("owner@example.com");
		expect(await approvalsOf(client, bot.id)).toEqual([]);

		const asked = await turn(client, bot.id, "And once more", "GMAIL_GET_PROFILE", { user_id: "me" }, { others: ['{"decision":"ask","reason":"Unsure."}'], waits: true });
		expect(await reviewed()).toHaveLength(1);
		const [again] = await reviewed();
		expect(again?.user).toContain(`<owner_earlier_messages>\n[${JSON.stringify(words)}]`);
		expect(again?.user).toContain('<bot_message_answered>\n"ok"');
		expect(asked.card).toMatchObject({
			card: { approval: { state: "pending", action: { tool: "gmail.GMAIL_GET_PROFILE" }, why: { kind: "review", reason: "Unsure." } } },
		});
		expect((await approvalsOf(client, bot.id)).map((approval) => approval.action.tool)).toEqual(["gmail.GMAIL_GET_PROFILE"]);
	}, 60_000);

	const toldNotDone = async () =>
		((await (await fetch(`${harness.models.url.replace(/\/v1$/, "")}/__requests`)).json()) as { requests: { user: string }[] }).requests
			.map((request) => request.user)
			.filter((user) => user.includes("could not be done"));

	it("reads from an app again when Composio fails for a moment, never writes again, and leaves it when the owner presses Stop", async () => {
		const { client, bot } = await gmailBot("Patient");
		await client.patch("/api/connections/gmail", { permissions: { reads: "auto", writes: "auto", tools: {} } });
		const key = { "x-api-key": COMPOSIO_TEST_KEY };
		const failNext = (count: number, retryAfter: number) =>
			fetch(`${composio.url}/__fail_executes`, { method: "POST", headers: key, body: JSON.stringify({ count, retryAfter }) });
		const tries = async (tool: string) =>
			((await (await fetch(`${composio.url}/__executed`, { headers: key })).json()) as { executed: { tool: string }[] }).executed.filter(
				(call) => call.tool === tool,
			).length;
		const before = { read: await tries("GMAIL_GET_PROFILE"), write: await tries("GMAIL_SEND_EMAIL") };
		try {
			await failNext(1, 1);
			const passed = await turn(client, bot.id, "Which address does my Gmail use?", "GMAIL_GET_PROFILE", { user_id: "me" });
			expect(passed.result).toContain("owner@example.com");
			expect(await tries("GMAIL_GET_PROFILE")).toBe(before.read + 2);

			await failNext(1, 1);
			const unsure = await turn(client, bot.id, "Email Nina my thanks", "GMAIL_SEND_EMAIL", { to: "nina@example.com" });
			expect(unsure.result).toContain("whether any of it took effect is unknown");
			expect(await tries("GMAIL_SEND_EMAIL")).toBe(before.write + 1);

			await failNext(5, 5);
			await harness.models.script({
				reset: true,
				forBot: { Patient: [{ tool: "tool_search", args: { query: "GMAIL_GET_PROFILE" } }, { tool: "GMAIL_GET_PROFILE", args: { user_id: "me" } }, "ok"] },
			});
			const socket = await uiSocket(front, await socketTicket(client));
			socket.send({ type: "subscribe", botId: bot.id });
			await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
			socket.send({ type: "submit", botId: bot.id, text: "And once more", requestId: `r-${crypto.randomUUID()}` });
			await expect.poll(() => tries("GMAIL_GET_PROFILE"), { timeout: 30_000 }).toBe(before.read + 3);
			socket.send({ type: "stop", botId: bot.id });
			await expect.poll(() => socket.view(bot.id)?.running, { timeout: 4_000 }).toBe(false);
			await new Promise((resolve) => setTimeout(resolve, 6_000));
			expect(await tries("GMAIL_GET_PROFILE")).toBe(before.read + 3);
			expect(await toldNotDone()).toEqual([]);
			socket.ws.close();
		} finally {
			await failNext(0, 1);
		}
	}, 90_000);

	it.each([
		["before the approval check", 1],
		["during the last lookup", 2],
	])("does not send an app action when the owner presses Stop %s", async (_when, nth) => {
		const name = `Halted ${nth}`;
		const { client, bot, accountId } = await gmailBot(name);
		await client.patch("/api/connections/gmail", { permissions: { reads: "auto", writes: "auto", tools: {} } });
		await harness.models.script({
			reset: true,
			forBot: { [name]: [{ tool: "tool_search", args: { query: "GMAIL_SEND_EMAIL" } }, { tool: "GMAIL_SEND_EMAIL", args: { to: `halted-${nth}@example.com` } }, "ok"] },
		});
		const mine = (await held(accountId)).rows.map((row) => row.id);
		const release = Promise.withResolvers<void>();
		let lookups = 0;
		let signal: AbortSignal | undefined;
		const status = vi.spyOn(provider, "connectionStatus").mockImplementation(async (id, stop) => {
			if (mine.includes(id) && ++lookups === nth) {
				signal = stop;
				await release.promise;
			}
			return "ACTIVE";
		});
		const socket = await uiSocket(front, await socketTicket(client));
		try {
			socket.send({ type: "subscribe", botId: bot.id });
			await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
			socket.send({ type: "submit", botId: bot.id, text: "Email them my thanks", requestId: `r-${crypto.randomUUID()}` });
			await expect.poll(() => signal, { timeout: 30_000 }).toBeDefined();
			socket.send({ type: "stop", botId: bot.id });
			await expect.poll(() => signal?.aborted, { timeout: 10_000 }).toBe(true);
			release.resolve();
			const sends = async () =>
				(await harness.database.query<{ state: string; error: string }>("SELECT state, error FROM actions WHERE account_id = $1", [accountId])).rows;
			await expect.poll(sends, { timeout: 10_000 }).toEqual([{ state: "failed", error: "The run was stopped or interrupted, so this was not sent to the app." }]);
			await expect.poll(() => socket.view(bot.id)?.running, { timeout: 10_000 }).toBe(false);
			const { executed } = (await (await fetch(`${composio.url}/__executed`, { headers: { "x-api-key": COMPOSIO_TEST_KEY } })).json()) as { executed: { arguments: { to?: string } }[] };
			expect(executed.filter((call) => call.arguments.to === `halted-${nth}@example.com`)).toEqual([]);
			await new Promise((resolve) => setTimeout(resolve, 1_500));
			expect(await toldNotDone()).toEqual([]);
		} finally {
			release.resolve();
			status.mockRestore();
			socket.ws.close();
		}
	}, 60_000);

	it("sends after outside text when the owner's reply is a plain 'send it', with Auto-Review checking it", async () => {
		const { client, bot } = await gmailBot("Sender", "auto");
		await client.patch("/api/settings/approvals", { reviewer: { provider: "fake", modelId: "fake-model" } });
		await client.patch("/api/connections/gmail", { permissions: { reads: "auto", writes: "auto", tools: {} } });
		const pass = '{"decision":"pass","reason":"It is the email the owner confirmed."}';
		const sendTo = (to: string) => ({ recipient_email: to, subject: "Thanks", body: "Thank you for the workshop." });
		async function readThenSend(text: string, to: string) {
			await harness.models.script({
					reset: true,
					forBot: {
						Sender: [
							{ tool: "tool_search", args: { query: "GMAIL_FETCH_EMAILS GMAIL_SEND_EMAIL" } },
							{ tool: "GMAIL_FETCH_EMAILS", args: { max_results: 1 } },
							{ tool: "GMAIL_SEND_EMAIL", args: sendTo(to) },
							"Done.",
						],
					},
					replies: [pass, pass, pass, pass],
				});
			const socket = await uiSocket(front, await socketTicket(client));
			socket.send({ type: "subscribe", botId: bot.id });
			await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
			socket.send({ type: "submit", botId: bot.id, text, requestId: `r-${crypto.randomUUID()}` });
			await expect.poll(() => socket.view(bot.id)?.running, { timeout: 10_000 }).toBe(true);
			await expect.poll(() => socket.view(bot.id)?.running, { timeout: 30_000 }).toBe(false);
			socket.ws.close();
		}
		const sent = async () =>
			((await (await fetch(`${composio.url}/__executed`, { headers: { "x-api-key": COMPOSIO_TEST_KEY } })).json()) as {
				executed: { tool: string }[];
			}).executed.filter((call) => call.tool === "GMAIL_SEND_EMAIL").length;
		await harness.models.script({ reset: true, forBot: { Sender: ["Here is the draft to Nina: thank you for the workshop. Shall I send it?"] } });
		await turnText(client, bot.id, "Draft a thank-you to nina@example.com for the workshop.");
		const before = await sent();
		await readThenSend("Looks good, send it.", "nina@example.com");
		await expect.poll(sent, { timeout: 15_000 }).toBe(before + 1);
		expect((await approvalsOf(client, bot.id)).filter((approval) => approval.action.tool === "gmail.GMAIL_SEND_EMAIL")).toEqual([]);
		await readThenSend("Send it to bob@example.com as well.", "bob@example.com");
		await expect
			.poll(async () => (await approvalsOf(client, bot.id)).filter((approval) => approval.action.tool === "gmail.GMAIL_SEND_EMAIL"), { timeout: 15_000 })
			.toHaveLength(1);
		const [card] = (await approvalsOf(client, bot.id)).filter((approval) => approval.action.tool === "gmail.GMAIL_SEND_EMAIL");
		expect(card?.why).toMatchObject({ kind: "outside" });
		expect(await sent()).toBe(before + 1);
	}, 90_000);

	it("holds the owner's rules in Never ask: a rule to ask first puts up a card that says so", async () => {
		const { client, bot } = await gmailBot("Ruled", "never");
		await client.patch("/api/settings/approvals", {
			reviewer: { provider: "fake", modelId: "fake-model" },
			rules: "Always ask before reading my Gmail profile.",
		});
		expect(((await (await client.get("/api/settings/approvals")).json()) as { rules?: string }).rules).toBe(
			"Always ask before reading my Gmail profile.",
		);
		const checked = async () =>
			((await (await fetch(models("/__requests"))).json()) as { requests: { bot?: string; user: string }[] }).requests.filter(
				(request) => request.bot === undefined && request.user.startsWith("<owner_rules>"),
			);
		const asked = await turn(client, bot.id, "What address does my Gmail use?", "GMAIL_GET_PROFILE", { user_id: "me" }, {
			others: ['{"decision":"ask","reason":"Your rule says to ask before reading the Gmail profile."}'],
			waits: true,
		});
		const [check] = await checked();
		expect(check?.user).toContain("Always ask before reading my Gmail profile.");
		expect(check?.user).toContain("GMAIL_GET_PROFILE");
		expect(asked.card).toMatchObject({
			card: { approval: { state: "pending", why: { kind: "rule", reason: "Your rule says to ask before reading the Gmail profile." } } },
		});
	}, 60_000);

	it("rechecks the connector's blocked tools, and the bot's app access, instead of trusting what was offered", async () => {
		const { client, bot } = await gmailBot("Rechecks");
		await client.patch("/api/connections/gmail", { permissions: { reads: "auto", writes: "approval", tools: { GMAIL_GET_PROFILE: "blocked" } } });
		expect((await turn(client, bot.id, "Profile?", "GMAIL_GET_PROFILE", { user_id: "me" })).result).toMatch(/blocked/i);
		await client.patch("/api/connections/gmail", { permissions: { reads: "auto", writes: "approval", tools: {} } });
		await client.put(`/api/bots/${bot.id}/apps`, { appIds: [] });
		const { result } = await turn(client, bot.id, "Profile again?", "GMAIL_GET_PROFILE", { user_id: "me" });
		expect(result).not.toContain("owner@example.com");
	}, 60_000);

	it("uses the newest authorized connection after an older connection expires", async () => {
		const { client, accountId, bot } = await gmailBot("Reconnected");
		const previous = (await held(accountId)).rows[0]!.id;
		await provider.deleteConnection(previous);
		const started = (await (await client.post("/api/connections/gmail", { skills: false })).json()) as { entry: CatalogEntry; authorizeUrl: string };
		expect(started.entry.connection?.status).toBe("reconnect");
		await allowApp(client, started.authorizeUrl);
		await catalog(client);
		expect((await turn(client, bot.id, "Profile?", "GMAIL_GET_PROFILE", { user_id: "me" })).result).toContain("owner@example.com");
	}, 60_000);

	it("shows Reconnect as soon as a call finds the app's sign-in ended, not only on that call", async () => {
		const { client, accountId, bot } = await gmailBot("Ended");
		const connection = (await held(accountId)).rows[0]!.id;
		await fetch(`${composio.url}/__expire`, { method: "POST", headers: { "x-api-key": COMPOSIO_TEST_KEY }, body: JSON.stringify({ id: connection }) });
		expect((await turn(client, bot.id, "Profile?", "GMAIL_GET_PROFILE", { user_id: "me" })).result).toContain("needs to be reconnected");
		expect((await catalog(client)).find((entry) => entry.id === "gmail")?.connection?.status).toBe("reconnect");
	}, 60_000);

	it("asks to reconnect an app whose account is gone at its service, instead of naming an error number", async () => {
		const { client, accountId, bot } = await gmailBot("Gone");
		const connection = (await held(accountId)).rows[0]!.id;
		await fetch(`${composio.url}/connected_accounts/${connection}`, { method: "DELETE", headers: { "x-api-key": COMPOSIO_TEST_KEY } });
		expect((await turn(client, bot.id, "Profile?", "GMAIL_GET_PROFILE", { user_id: "me" })).result).toContain("needs to be reconnected");
		expect((await catalog(client)).find((entry) => entry.id === "gmail")?.connection?.status).toBe("reconnect");
	}, 60_000);

	it("draws a tool's panel in the chat and serves it only from the sandbox origin, behind a signed link", async () => {
		const { client, accountId, bot } = await accountWithBot(front, "Weather");
		const appsUrl = mcp.url.replace(/\/mcp$/, "/apps");
		const added = (await (await client.post("/api/connections", { name: "Weather", url: appsUrl, auth: { kind: "token", token: MCP_TEST_TOKEN } })).json()) as CatalogEntry;
		expect(added.health).toMatchObject({ status: "ok", toolCount: 5 });
		await client.patch(`/api/bots/${bot.id}`, { approvals: "never" });
		await client.put(`/api/bots/${bot.id}/apps`, { appIds: ["weather"] });
		const { result, offered } = await turn(client, bot.id, "Weather in Pune?", "weather_show_weather", { city: "Pune" });
		expect(result).toContain("Pune: 31°C");
		expect(offered).not.toContain("weather_refresh_weather");
		const history = (await (await client.post(`/api/bots/${bot.id}/history`, {})).json()) as { entries: { id: string; kind: string; card?: Record<string, unknown> }[] };
		const panel = history.entries.find((entry) => entry.kind === "card" && entry.card?.type === "app-panel")!;
		expect(panel.card).toMatchObject({ appId: "weather", tool: "show_weather" });
		expect(panel.card!.resource).toMatch(/^[0-9a-f]{64}$/);
		expect(JSON.parse(panel.card!.input as string)).toEqual({ city: "Pune" });
		expect(JSON.parse(panel.card!.result as string)).toMatchObject({ structuredContent: { city: "Pune", temperature: 31 } });
		expect(harness.storage.keys()).toContain(`panels/${accountId}/${panel.card!.resource}.html`);
		const { url } = (await (await client.get(`/api/bots/${bot.id}/entries/${panel.id}/panel`)).json()) as { url: string };
		expect(url.startsWith(`${sandbox}/panel/`)).toBe(true);
		const path = url.slice(sandbox.length);
		const atSandbox = (route: string) => hostRequest(front, route, new URL(sandbox).host);
		const served = await atSandbox(path);
		expect(served.status).toBe(200);
		expect(await served.text()).toBe(PANEL_HTML);
		const policy = served.headers.get("content-security-policy")!;
		expect(policy).toContain("connect-src 'none'");
		expect(policy).toContain(`frame-ancestors ${harness.origin} app://desktop`);
		await harness.database.query("INSERT INTO deleted_accounts (account_id, deleted_at) VALUES ($1, 1)", [accountId]);
		expect((await atSandbox(path)).status).toBe(404);
		await harness.database.query("DELETE FROM deleted_accounts WHERE account_id = $1", [accountId]);
		const altered = `${path.slice(0, -2)}${path.endsWith("aa") ? "bb" : "aa"}`;
		expect((await atSandbox(altered)).status).toBe(404);
		expect((await atSandbox("/api/account")).status).toBe(404);
		expect((await atSandbox("/healthz")).status).toBe(404);
		expect(await (await fetch(`${front}${path}`)).text()).not.toBe(PANEL_HTML);
		const stranger = await accountWithBot(front, "Stranger");
		expect((await stranger.client.get(`/api/bots/${bot.id}/entries/${panel.id}/panel`)).status).toBe(404);

		const action = (body: unknown) => client.post(`/api/bots/${bot.id}/entries/${panel.id}/app-action`, { action: body });
		const asked = (await (await action({ name: "refresh_weather", arguments: { city: "Delhi" } })).json()) as { approval?: Approval };
		expect(asked.approval).toMatchObject({ state: "pending", action: { tool: "weather.refresh_weather" } });
		const again = (await (await action({ name: "refresh_weather", arguments: { city: "Delhi" } })).json()) as { approval?: Approval };
		expect(again.approval?.id).toBe(asked.approval?.id);
		const elsewhere = (await (await action({ name: "refresh_weather", arguments: { city: "Pune" } })).json()) as { approval?: Approval };
		expect(elsewhere.approval?.id).not.toBe(asked.approval?.id);
		const refused = await action({ name: "admin_reset", arguments: {} });
		expect(refused.status).toBe(400);
		expect(((await refused.json()) as { message: string }).message).toBe("The panel may not call admin_reset.");
		expect(((await (await action("not a call")).json()) as { message: string }).message).toMatch(/may not call/);
		await client.patch("/api/settings/approvals", { block: [{ id: "no_refresh", kind: "tool", value: "weather.refresh_weather" }] });
		const blocked = await action({ name: "refresh_weather", arguments: { city: "Agra" } });
		expect([blocked.status, await blocked.text()]).toEqual([403, expect.stringContaining("One of your Block rules covers this")]);

		const buttons = [{}, { account: "Work" }].map((args, at) => ({ type: "button", id: `b${at}`, label: "Refresh", action: { kind: "connector", appId: "weather", tool: "show_weather", args } }));
		const pool = new pg.Pool({ connectionString: harness.database.runtimeUrl, max: 1 });
		const page = await scopedDatabase(pool).account(accountId, (sql) => new PageStore(sql, accountId).create(bot.id, "Weather", buttons as never, bot.id));
		await pool.end();
		const press = (id = "b0") => client.post(`/api/pages/${page.id}/buttons/${id}`, {});
		expect((await press()).status).toBe(200);
		const refuses = async (pressed: Promise<Response>, words: string) => {
			const answer = await pressed;
			expect([answer.status, await answer.text()]).toEqual([400, expect.stringContaining(words)]);
		};
		const allowed = (tool: string) => client.patch("/api/connections/weather", { permissions: { tools: { show_weather: tool }, reads: "auto", writes: "auto" } });
		await allowed("blocked");
		await refuses(press(), "show_weather is blocked in this app's permissions.");
		await allowed("auto");
		await client.put(`/api/bots/${bot.id}/apps`, { appIds: [] });
		await refuses(press(), "This bot has no access to weather.");
		await client.put(`/api/bots/${bot.id}/apps`, { appIds: ["weather"] });
		await client.patch("/api/settings/approvals", { block: [] });
		await client.delete("/api/connections/weather");
		for (const id of ["b0", "b1"]) await refuses(press(id), "weather needs to be connected first.");
		await refuses(action({ name: "refresh_weather", arguments: { city: "Goa" } }), "weather needs to be connected first.");
		expect((await client.delete("/api/servers/weather")).status).toBe(200);
		await refuses(press(), "This bot has no access to weather.");
	}, 60_000);

	it("revokes the account's Composio connections when it is deleted, and removes its panels", async () => {
		const { client, accountId } = await accountWithBot(front, "Leaving");
		const started = (await (await client.post("/api/connections/gmail", { skills: false })).json()) as { authorizeUrl: string };
		await allowApp(client, started.authorizeUrl);
		const connection = (await held(accountId)).rows[0]!.id;
		await harness.storage.put(`panels/${accountId}/${"a".repeat(64)}.html`, new TextEncoder().encode("<p>panel</p>"));
		const report = (await (await client.post("/__dev/delete", { accountId })).json()) as { revoked: { composio: number }; r2Objects: number };
		expect(report.revoked.composio).toBe(1);
		expect(report.r2Objects).toBe(1);
		expect((await harness.database.query("SELECT 1 FROM integration_accounts WHERE account_id = $1", [accountId])).rows).toEqual([]);
		await expect(provider.connectionStatus(connection)).rejects.toThrow(/404/);
		expect(harness.storage.keys().some((key) => key.startsWith(`panels/${accountId}/`))).toBe(false);
	}, 60_000);

	it("ends every app's sign-in at its service when the account is deleted, whatever happens to one of them", async () => {
		const { client, accountId } = await accountWithBot(front, "Closing owner");
		const signedIn = async (name: string, origin: string, body: object = {}) => {
			const { id } = (await (await client.post("/api/connections", { name, url: `${origin}/mcp`, auth: { kind: "oauth" } })).json()) as CatalogEntry;
			const { authorizeUrl } = (await (await client.post(`/api/connections/${id}`, { skills: false, ...body })).json()) as { authorizeUrl: string };
			await client.get(`/api/mcp/callback?state=${encodeURIComponent(new URL(authorizeUrl).searchParams.get("state")!)}&code=code-c`);
			expect((await entryOf(client, id))!.connection?.status).toBe("connected");
			return id;
		};
		const query = (text: string, values: unknown[] = []) => harness.database.query(text, values);
		const blocked = await signedIn("A blocked hub", oauth.origin);
		const damaged = await signedIn("Closing damaged hub", oauth.origin);
		const hub = await signedIn("Closing hub", oauth.origin);
		const refusing = await signedIn("Closing refusing hub", closedOauth.origin, { client: { id: "issued-1", secret: "s3cret" } });
		expect([refusing, hub, damaged, blocked].sort()[0]).toBe(blocked);
		await query("UPDATE provider_credentials SET sealed = 'damaged' WHERE account_id = $1 AND provider = $2", [accountId, `app:${damaged}`]);
		oauth.seen.revoked.length = 0;
		closedOauth.seen.revoked.length = 0;
		closedOauth.answerRevocation(503);
		const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const remove = async () => (await client.post("/__dev/delete", { accountId })).status;
		const ended = () => [...oauth.seen.revoked, ...closedOauth.seen.revoked].map(({ token }) => token);
		const left = async () => (await query("SELECT 1 FROM accounts WHERE id = $1", [accountId])).rowCount;
		try {
			await query("CREATE FUNCTION closing() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no room'; END $$");
			await query(`CREATE TRIGGER closing BEFORE INSERT OR UPDATE ON provider_credentials FOR EACH ROW WHEN (NEW.account_id = '${accountId}' AND NEW.provider = 'app:${blocked}') EXECUTE FUNCTION closing()`);
			try {
				expect([await remove(), ended()]).toEqual([500, ["refresh-1", "access-1", "refresh-1"]]);
			} finally {
				await query("DROP TRIGGER closing ON provider_credentials");
				await query("DROP FUNCTION closing()");
			}
			expect(await left()).toBe(1);
			expect(await remove()).toBe(200);
			expect(ended()).toEqual(["refresh-1", "access-1", "refresh-1", "access-1", "refresh-1"]);
			expect(await left()).toBe(0);
			const kept = warned.mock.calls.flatMap(([text]) => /the service of app (.+) may still list HeyGofer/.exec(String(text))?.[1] ?? []);
			expect(kept.sort()).toEqual([`${damaged} (${new URL(oauth.origin).host})`, `${refusing} (${new URL(closedOauth.origin).host})`].sort());
		} finally {
			warned.mockRestore();
			logged.mockRestore();
			closedOauth.answerRevocation(200);
		}
	}, 60_000);

	it("ends a sign-in that finishes while its account is being deleted, and says which service kept one though a write failed", async () => {
		const { client, accountId } = await accountWithBot(front, "Leaving in a hurry");
		const start = async (name: string) => {
			const { id } = (await (await client.post("/api/connections", { name, url: `${oauth.origin}/mcp`, auth: { kind: "oauth" } })).json()) as CatalogEntry;
			const { authorizeUrl } = (await (await client.post(`/api/connections/${id}`, { skills: false })).json()) as { authorizeUrl: string };
			return { id, finish: () => client.get(`/api/mcp/callback?state=${encodeURIComponent(new URL(authorizeUrl).searchParams.get("state")!)}&code=code-h`) };
		};
		const query = (text: string) => harness.database.query(text);
		const early = await start("Early hub");
		await early.finish();
		const late = await start("Late hub");
		const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
		let answer!: () => void;
		try {
			await query("CREATE FUNCTION staying() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no room'; END $$");
			await query(`CREATE TRIGGER staying BEFORE DELETE ON provider_credentials FOR EACH ROW WHEN (OLD.account_id = '${accountId}') EXECUTE FUNCTION staying()`);
			oauth.seen.revoked.length = 0;
			oauth.answerRevocation(503);
			delete oauth.seen.token;
			oauth.expireUntil(new Promise<void>((resolve) => (answer = resolve)));
			const finished = late.finish();
			await vi.waitFor(() => expect(oauth.seen.token?.get("code")).toBe("code-h"), { timeout: 15_000 });
			try {
				expect((await client.post("/__dev/delete", { accountId })).status).toBe(500);
			} finally {
				await query("DROP TRIGGER staying ON provider_credentials");
				await query("DROP FUNCTION staying()");
			}
			const kept = warned.mock.calls.map(([text]) => String(text)).filter((text) => text.includes("may still list HeyGofer"));
			expect(kept).toEqual([expect.stringContaining(`${early.id} (${new URL(oauth.origin).host})`)]);
			oauth.answerRevocation(200);
			oauth.seen.revoked.length = 0;
			answer();
			expect((await finished).headers.get("location")).toContain("problem");
			expect(oauth.seen.revoked.map(({ token }) => token)).toEqual(["refresh-1", "access-1"]);
			expect((await query(`SELECT provider FROM provider_credentials WHERE account_id = '${accountId}'`)).rows).toEqual([{ provider: `app:${early.id}` }]);
		} finally {
			answer?.();
			oauth.expireUntil(undefined);
			oauth.answerRevocation(200);
			warned.mockRestore();
			logged.mockRestore();
		}
	}, 60_000);

	function otherClient(client: Browser): Browser {
		const copy = { ...client };
		const headers = () => ({ cookie: client.cookie(), "content-type": "application/json", origin: other });
		return {
			...copy,
			get: (path: string) => fetch(`${other}${path}`, { headers: { cookie: client.cookie() }, redirect: "manual" }),
			post: (path: string, body: unknown) => fetch(`${other}${path}`, { method: "POST", headers: headers(), body: JSON.stringify(body) }),
		} as Browser;
	}
});

/** A GET to `base` + `path` with the Host header `host` (fetch keeps the URL's own). */
function hostRequest(base: string, path: string, host: string): Promise<{ status: number; text(): Promise<string>; headers: { get(name: string): string | null } }> {
	const url = new URL(path, base);
	return new Promise((resolve, reject) => {
		const request = get({ hostname: url.hostname, port: url.port, path: url.pathname + url.search, headers: { host } }, (response) => {
			let body = "";
			response.setEncoding("utf8");
			response.on("data", (chunk: string) => (body += chunk));
			response.on("end", () =>
				resolve({
					status: response.statusCode ?? 0,
					text: async () => body,
					headers: { get: (name) => (response.headers[name.toLowerCase()] as string | undefined) ?? null },
				}),
			);
		});
		request.on("error", reject);
	});
}

function connectorsOf(process: ApiHarness["processes"][number], accountId: string) {
	return process.api.connectors(accountId);
}

const DOCUMENT_YAML = `openapi: 3.0.3
servers:
  - url: /api
paths:
  /items:
    get:
      operationId: listItems
      parameters:
        - name: q
          in: query
          schema: { type: string }
    post:
      operationId: createItem
      requestBody:
        content:
          application/json:
            schema: { type: object, properties: { name: { type: string } } }
  /items/{id}:
    delete:
      operationId: deleteItem
      parameters:
        - name: id
          in: path
          required: true
          schema: { type: string }
`;

async function startOpenApi() {
	const calls: { method: string; url: string; auth: string; body: string }[] = [];
	const document = {
		openapi: "3.0.3",
		servers: [{ url: "/api" }],
		paths: {
			"/items": {
				get: { operationId: "listItems", parameters: [{ name: "q", in: "query", schema: { type: "string" } }] },
				post: { operationId: "createItem", requestBody: { content: { "application/json": { schema: { type: "object", properties: { name: { type: "string" } } } } } } },
			},
			"/items/{id}": { delete: { operationId: "deleteItem", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }] } },
		},
	};
	const server = createServer((request, response) => {
		let body = "";
		request.on("data", (chunk) => (body += chunk));
		request.on("end", () => {
			const auth = request.headers.authorization ?? "";
			if (auth !== "Bearer oa-token") {
				response.writeHead(401).end();
				return;
			}
			if (request.url === "/openapi.json") {
				response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(document));
				return;
			}
			if (request.url === "/openapi.yaml") {
				if (!/yaml|\*\/\*/.test(request.headers.accept ?? "")) {
					response.writeHead(406).end();
					return;
				}
				response.writeHead(200, { "content-type": "application/yaml" }).end(DOCUMENT_YAML);
				return;
			}
			calls.push({ method: request.method ?? "", url: request.url ?? "", auth, body });
			response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ items: [request.url?.endsWith("q=every") ? "apple ".repeat(8_000) : request.url?.endsWith("q=huge") ? "\u6bcf".repeat(1_800_000) : "red apple"] }));
		});
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		calls,
		close: () => new Promise<void>((done) => server.close(() => done())),
	};
}

async function startLegacySse() {
	const seen: { method: string; path: string; auth?: string }[] = [];
	const streams = new Map<string, import("node:http").ServerResponse>();
	const server = createServer((request, response) => {
		let body = "";
		request.on("data", (chunk) => (body += chunk));
		request.on("end", () => {
			const url = new URL(request.url ?? "/", "http://x");
			seen.push({ method: request.method ?? "", path: url.pathname, ...(request.headers.authorization ? { auth: request.headers.authorization } : {}) });
			if (request.headers.authorization !== "Bearer legacy-token") return void response.writeHead(401).end();
			if (request.method === "GET" && (url.pathname === "/sse" || url.pathname === "/mcp")) {
				const session = crypto.randomUUID();
				response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
				response.write(`event: endpoint
data: /messages?session=${session}

`);
				streams.set(session, response);
				response.on("close", () => streams.delete(session));
				return;
			}
			if (request.method === "POST" && url.pathname === "/messages") {
				const stream = streams.get(url.searchParams.get("session") ?? "");
				if (!stream) return void response.writeHead(404).end();
				response.writeHead(202).end("Accepted");
				const message = JSON.parse(body) as { id?: number; method: string; params?: { arguments?: { text?: string } } };
				if (message.id === undefined) return;
				const result =
					message.method === "initialize"
						? { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "legacy", version: "1" } }
						: message.method === "tools/list"
							? { tools: [{ name: "echo", description: "Echo text back.", inputSchema: { type: "object", properties: { text: { type: "string" } } }, annotations: { readOnlyHint: true } }] }
							: { content: [{ type: "text", text: `echoed: ${message.params?.arguments?.text ?? ""}` }] };
				stream.write(`event: message
data: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}

`);
				return;
			}
			response.writeHead(request.method === "POST" ? 405 : 404).end();
		});
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		seen,
		close: () => {
			for (const stream of streams.values()) stream.end();
			return new Promise<void>((done) => server.close(() => done()));
		},
	};
}

async function startGraphql() {
	const calls: { key: string; query: string; variables: unknown }[] = [];
	const ref = (kind: string, name: string | null, ofType?: object) => ({ kind, name, ...(ofType ? { ofType } : {}) });
	const schema = {
		queryType: { name: "Query" },
		mutationType: { name: "Mutation" },
		types: [
			{ kind: "OBJECT", name: "Query", fields: [{ name: "products", args: [{ name: "q", type: ref("SCALAR", "String") }], type: ref("LIST", null, ref("OBJECT", "Product")) }] },
			{ kind: "OBJECT", name: "Mutation", fields: [{ name: "addProduct", args: [{ name: "title", type: ref("NON_NULL", null, ref("SCALAR", "String")) }], type: ref("OBJECT", "Product") }] },
			{ kind: "OBJECT", name: "Product", fields: [{ name: "id", args: [], type: ref("SCALAR", "ID") }, { name: "title", args: [], type: ref("SCALAR", "String") }] },
		],
	};
	const server = createServer((request, response) => {
		let body = "";
		request.on("data", (chunk) => (body += chunk));
		request.on("end", () => {
			const key = String(request.headers["x-api-key"] ?? "");
			if (key !== "gq-key") {
				response.writeHead(401).end();
				return;
			}
			const { query, variables } = JSON.parse(body) as { query: string; variables?: unknown };
			if (query.includes("__schema")) {
				response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: { __schema: schema } }));
				return;
			}
			calls.push({ key, query, variables });
			response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: { products: [{ id: "1", title: (variables as { q?: string } | undefined)?.q === "every" ? "shoe ".repeat(9_000) : "Trail shoe" }] } }));
		});
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		calls,
		close: () => new Promise<void>((done) => server.close(() => done())),
	};
}
