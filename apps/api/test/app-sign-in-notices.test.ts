import { accountConnectors } from "@heygofer/adapters";
import { ComposioClient } from "@heygofer/adapters/providers/integration/composio";
import { scopedDatabase } from "@heygofer/db";
import { testServerUrl } from "@heygofer/db/testing";
import type { InboxItem } from "@heygofer/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { accountWithBot, type ApiHarness, type Browser, openApiHarness, socketTicket, uiSocket } from "./support/api-harness.ts";
import { allowApp, COMPOSIO_TEST_KEY, startComposio } from "./support/composio-emulator.ts";
import { MCP_TEST_TOKEN, startMcpServer } from "./support/mcp-emulator.ts";

describe.skipIf(!testServerUrl)("the Inbox item of an app whose sign-in ended", () => {
	let harness: ApiHarness;
	let composio: Awaited<ReturnType<typeof startComposio>>;
	let mcp: Awaited<ReturnType<typeof startMcpServer>>;
	let provider: ComposioClient;
	let front = "";

	beforeAll(async () => {
		harness = await openApiHarness();
		composio = await startComposio();
		mcp = await startMcpServer();
		provider = new ComposioClient({ apiKey: COMPOSIO_TEST_KEY, baseUrl: composio.url });
		const connectors = { integration: provider, allowPrivate: [new URL(mcp.url).host], sandboxOrigin: "http://sandbox.test" };
		front = (await harness.start({ idleMs: 30_000, connectors })).base;
	}, 180_000);

	afterEach(() => {
		vi.restoreAllMocks();
		mcp.setMode("ok");
	});

	afterAll(async () => {
		await harness?.close();
		await composio?.close();
		await mcp?.close();
	});

	const waiting = async (client: Browser) =>
		((await (await client.get("/api/inbox")).json()) as { items: InboxItem[] }).items.filter((item) => !item.done).map(({ title, detail }) => ({ title, detail }));
	const statusOf = async (client: Browser, appId: string) =>
		((await (await client.get(`/api/catalog/${appId}`)).json()) as { connection?: { status: string } }).connection?.status;
	const rows = async (accountId: string) =>
		(await harness.database.query<{ id: string; extra: boolean }>("SELECT connected_account_id AS id, extra FROM integration_accounts WHERE account_id = $1 ORDER BY seq", [accountId])).rows;
	const call = async (client: Browser, botId: string, name: string, tool: string, args: Record<string, unknown>) => {
		await harness.models.script({ reset: true, forBot: { [name]: [{ tool: "tool_search", args: { query: tool } }, { tool, args }, "ok"] } });
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId });
		await expect.poll(() => socket.view(botId), { timeout: 10_000 }).toBeDefined();
		const said = socket.messages(botId).length;
		socket.send({ type: "submit", botId, text: "Go", requestId: `r-${crypto.randomUUID()}` });
		await expect.poll(() => socket.messages(botId).slice(said).at(-1), { timeout: 30_000 }).toBe("assistant: ok");
		await expect.poll(() => socket.view(botId)?.running, { timeout: 30_000 }).toBe(false);
		socket.ws.close();
	};
	const gmail = async (name: string) => {
		const made = await accountWithBot(front, name);
		await allowApp(made.client, ((await (await made.client.post("/api/connections/gmail", { skills: false })).json()) as { authorizeUrl: string }).authorizeUrl);
		await statusOf(made.client, "gmail");
		await made.client.patch(`/api/bots/${made.bot.id}`, { approvals: "never" });
		await made.client.put(`/api/bots/${made.bot.id}/apps`, { appIds: ["gmail"] });
		const profile = (account?: string) => call(made.client, made.bot.id, name, "GMAIL_GET_PROFILE", { user_id: "me", ...(account ? { account } : {}) });
		return { ...made, profile };
	};
	const issues = async (name: string) => {
		const made = await accountWithBot(front, name);
		await made.client.post("/api/connections", { name: "Issues", url: mcp.url, auth: { kind: "token", token: MCP_TEST_TOKEN } });
		await made.client.patch(`/api/bots/${made.bot.id}`, { approvals: "never" });
		await made.client.patch("/api/connections/issues", { permissions: { reads: "auto", writes: "auto", tools: {} } });
		await made.client.put(`/api/bots/${made.bot.id}/apps`, { appIds: ["issues"] });
		return made;
	};

	it("goes away when the worker, which has no page of its own, finds the app connected again", async () => {
		const { client, accountId, profile } = await gmail("Worker");
		const status = vi.spyOn(provider, "connectionStatus").mockRejectedValue(Object.assign(new Error("not found"), { status: 404 }));
		await profile();
		expect(await waiting(client)).toMatchObject([{ title: "Reconnect Gmail" }]);
		status.mockRestore();
		const { composition } = harness.processes[0]!;
		const database = scopedDatabase(composition.database.pool);
		const worker = accountConnectors({ ...composition.connectors, database, storage: composition.storage, appOrigin: harness.origin }, composition.kek, accountId);
		expect((await worker.catalog({ ids: ["gmail"] }))[0]?.connection?.status).toBe("connected");
		expect(await waiting(client)).toEqual([]);
	}, 90_000);

	it("comes for a refused write to an app server too, and goes away with the next call that works", async () => {
		const { client, bot } = await issues("Writer");
		const create = () => call(client, bot.id, "Writer", "issues_create_issue", { repo: "owner/repo", title: "T" });
		mcp.setMode("revoked");
		await create();
		expect(await statusOf(client, "issues")).toBe("reconnect");
		expect(await waiting(client)).toMatchObject([{ title: "Reconnect Issues" }]);
		mcp.setMode("ok");
		await create();
		expect(await statusOf(client, "issues")).toBe("connected");
		expect(await waiting(client)).toEqual([]);
	}, 90_000);

	it("names the second account of an app, and goes away when that account is removed", async () => {
		const { client, accountId, profile } = await gmail("Two");
		await allowApp(client, ((await (await client.post("/api/connections/gmail/accounts", { label: "Personal" })).json()) as { authorizeUrl: string }).authorizeUrl);
		await client.get("/api/connections/gmail/accounts");
		const personal = (await rows(accountId)).find((row) => row.extra)!.id;
		await fetch(`${composio.url}/__expire`, { method: "POST", headers: { "x-api-key": COMPOSIO_TEST_KEY }, body: JSON.stringify({ id: personal }) });
		await profile("Personal");
		expect(await waiting(client)).toEqual([{ title: "Reconnect Gmail: Personal", detail: expect.stringContaining("Your other Gmail accounts still work.") }]);
		await profile();
		expect(await waiting(client)).toHaveLength(1);
		expect((await client.delete(`/api/connections/gmail/accounts/${personal}`)).status).toBe(200);
		expect(await waiting(client)).toEqual([]);
	}, 90_000);

	it("does not come for a sign-in the owner has already replaced", async () => {
		const { client, accountId, profile } = await gmail("Replaced");
		const asked = provider.connectionStatus.bind(provider);
		const status = vi.spyOn(provider, "connectionStatus").mockImplementationOnce(async () => {
			await harness.database.query(
				"INSERT INTO integration_accounts (connected_account_id, account_id, app_id, approved) VALUES ($1, $2, 'gmail', true)",
				[`ca_new_${accountId}`, accountId],
			);
			status.mockImplementation(async (id) => (id === `ca_new_${accountId}` ? "ACTIVE" : asked(id)));
			return "EXPIRED";
		});
		await profile();
		expect(await waiting(client)).toEqual([]);
		expect(await statusOf(client, "gmail")).toBe("connected");
	}, 90_000);
});
