import { ComposioClient } from "@heygofer/adapters/providers/integration/composio";
import { PageStore } from "@heygofer/core/pages";
import { hostEntries } from "@heygofer/core/threads";
import { scopedDatabase } from "@heygofer/db";
import { testServerUrl } from "@heygofer/db/testing";
import type { Approval, Page, PageSummary, Routine, Run } from "@heygofer/protocol";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { accountWithBot, type ApiHarness, openApiHarness, socketTicket, uiSocket } from "./support/api-harness.ts";
import { allowApp, COMPOSIO_TEST_KEY, startComposio } from "./support/composio-emulator.ts";
import type { FakeScript } from "./support/fake-model-server.ts";

const grant = { actions: [], targets: [], limits: {} };

describe.skipIf(!testServerUrl)("pages", () => {
	let harness: ApiHarness;
	let composio: Awaited<ReturnType<typeof startComposio>>;
	let front = "";
	let before: ((path: string, stop: AbortSignal) => Promise<void>) | undefined;
	let pool: pg.Pool;

	beforeAll(async () => {
		harness = await openApiHarness();
		composio = await startComposio();
		const throughSwitch = async (input: string | URL | Request, init?: RequestInit) => {
			if (init?.signal) await before?.(String(input).slice(composio.url.length), init.signal);
			return fetch(input, init);
		};
		const integration = new ComposioClient({ apiKey: COMPOSIO_TEST_KEY, baseUrl: composio.url, fetch: throughSwitch as typeof fetch, wait: async () => undefined });
		front = (await harness.start({ idleMs: 30_000, connectors: { integration } })).base;
		pool = new pg.Pool({ connectionString: harness.database.runtimeUrl, max: 2 });
	}, 180_000);

	afterAll(async () => {
		await pool?.end();
		await composio?.close();
		await harness?.close();
	});

	const script = (body: FakeScript) => harness.models.script(body);
	const owner = async (name: string) => {
		await script({ byBot: { [name]: "ok" } });
		return accountWithBot(front, name);
	};
	const inPages = <T>(accountId: string, work: (pages: PageStore) => Promise<T>) => scopedDatabase(pool).account(accountId, (sql) => work(new PageStore(sql, accountId)));
	const json = async <T extends object>(response: Response) => Object.assign((await response.json()) as T, { status: response.status });

	it("keeps versions and lets a bot edit only its own pages", async () => {
		const { client, accountId } = await owner("Versioner");
		const page = await inPages(accountId, (pages) => pages.create("b1", "Weekly report", [{ type: "text", id: "t1", text: "Draft" }], "b1"));
		expect(page.version).toBe(1);
		const edited = await inPages(accountId, (pages) => pages.update(page.id, { kind: "bot", botId: "b1" }, { blocks: [{ type: "text", id: "t1", text: "Final" }] }));
		expect(edited.version).toBe(2);
		await expect(inPages(accountId, (pages) => pages.update(page.id, { kind: "bot", botId: "b2" }, { title: "Mine now" }))).rejects.toThrow(/only pages it created/);
		expect((await json<Page>(await client.patch(`/api/pages/${page.id}`, { title: "Weekly report (user)", baseVersion: 2 }))).version).toBe(3);
		expect(await json(await client.patch(`/api/pages/${page.id}`, { title: "x", baseVersion: 2 }))).toMatchObject({ status: 400, message: expect.stringMatching(/changed since/) });
		expect((await json<{ versions: { version: number; author: string }[] }>(await client.get(`/api/pages/${page.id}/versions`))).versions.map((v) => [v.version, v.author])).toEqual([
			[3, "user"],
			[2, "b1"],
			[1, "b1"],
		]);
		expect(await inPages(accountId, (pages) => pages.markdown(page.id))).toContain("# Weekly report (user)");
		expect((await json<Page>(await client.get(`/api/pages/${page.id}/versions/1`))).blocks).toEqual([{ type: "text", id: "t1", text: "Draft" }]);
		const restored = await json<Page>(await client.post(`/api/pages/${page.id}/versions/1/restore`, {}));
		expect(restored).toMatchObject({ version: 4, title: "Weekly report", blocks: [{ type: "text", id: "t1", text: "Draft" }] });
		const stranger = await accountWithBot(front, "Stranger");
		expect((await stranger.client.get(`/api/pages/${page.id}`)).status).toBe(404);
		expect((await json<{ pages: PageSummary[] }>(await stranger.client.post("/api/pages", {}))).pages).toEqual([]);
	}, 60_000);

	it("pins, shares and deletes a page, as the Library's menu does, and serves the shared page to anyone with the link", async () => {
		const { client, accountId } = await owner("Librarian");
		const page = await inPages(accountId, (pages) =>
			pages.create("b1", "Weekly report", [{ type: "html", id: "page", html: "<h1>Numbers</h1><script>document.title = page.data.n</script>", data: { n: "7" } }], "b1"),
		);
		const shared = await json<{ access: string; url: string }>(await client.put(`/api/pages/${page.id}/share`, { access: "link" }));
		expect(shared).toMatchObject({ access: "link", url: expect.stringMatching(/\/p\/[A-Za-z0-9_-]{16,64}$/) });
		expect((await json<{ url: string }>(await client.put(`/api/pages/${page.id}/share`, { access: "link" }))).url).toBe(shared.url);
		const token = shared.url.slice(shared.url.lastIndexOf("/p/") + 3);
		const opened = await fetch(`${front}/p/${token}`);
		expect(opened.status).toBe(200);
		expect(opened.headers.get("content-security-policy")).toMatch(/^sandbox allow-scripts; .*frame-ancestors 'none'$/);
		const body = await opened.text();
		expect(body).toContain("<title>Weekly report</title>");
		expect(body).toContain("<h1>Numbers</h1>");
		await client.put(`/api/pages/${page.id}/pin`, { pinned: true });
		expect(await json(await client.get(`/api/pages/${page.id}`))).toMatchObject({ pinned: true, version: 1 });
		await client.delete(`/api/pages/${page.id}`);
		expect((await client.get(`/api/pages/${page.id}`)).status).toBe(404);
		expect((await harness.database.query("SELECT 1 FROM shared_pages WHERE page_id = $1", [page.id])).rowCount).toBe(0);
		expect((await fetch(`${front}/p/${token}`)).status).toBe(404);
		expect((await client.delete(`/api/pages/${page.id}`)).status).toBe(404);
		const other = await inPages(accountId, (pages) => pages.create("b1", "Private", [{ type: "text", id: "t", text: "x" }], "b1"));
		await client.put(`/api/pages/${other.id}/share`, { access: "link" });
		expect(await json(await client.put(`/api/pages/${other.id}/share`, { access: "private" }))).toMatchObject({ access: "private" });
	}, 60_000);

	it("save_page writes the bot's page and its card in the chat, read_page reads it back, and the export is a Markdown file", async () => {
		const { client, bot, accountId } = await owner("Builder");
		await script({
			forBot: {
				Builder: [
					{ tool: "save_page", args: { title: "Sales", icon: "📈", html: "<h1>Sales</h1><p>Up 3%</p>", data: '{"total": 42}' } },
					{ tool: "tool_search", args: { query: "read_page" } },
					{ tool: "read_page", args: {} },
					"Your sales page is ready.",
				],
			},
		});
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId: bot.id, text: "Make me a sales page", requestId: "r-sales" });
		const pages = async () => (await json<{ pages: PageSummary[] }>(await client.post("/api/pages", {}))).pages;
		await expect.poll(async () => (await pages()).map((page) => page.title), { timeout: 20_000 }).toEqual(["Sales"]);
		const [summary] = await pages();
		expect(summary).toMatchObject({ icon: "📈", ownerBotId: bot.id });
		expect((await json<Page>(await client.get(`/api/pages/${summary!.id}`))).blocks).toEqual([{ type: "html", id: "page", html: "<h1>Sales</h1><p>Up 3%</p>", data: { total: 42 } }]);
		const cards = async () =>
			(await scopedDatabase(pool).account(accountId, (sql) => hostEntries(sql, bot.id))).flatMap((entry) => (entry.kind === "card" && entry.card.type === "page" ? [entry.card] : []));
		expect(await cards()).toEqual([{ type: "page", pageId: summary!.id, title: "Sales", icon: "📈", version: 1 }]);
		const seen = async () => ((await (await fetch(`${harness.models.url.replace(/\/v1$/, "")}/__seen?text=${encodeURIComponent(summary!.id)}`)).json()) as { count: number }).count;
		await expect.poll(seen, { timeout: 20_000 }).toBeGreaterThan(0);
		const exported = await json<{ fileId: string }>(await client.post(`/api/pages/${summary!.id}/export`, { format: "markdown" }));
		const file = await client.get(`/api/files/${exported.fileId}/content`);
		expect(await file.text()).toBe("# Sales\n\nSales\n Up 3%\n");
		socket.ws.close();
	}, 60_000);

	it("a chart widget refreshes when its routine runs, and a button's app action runs once approved", async () => {
		const { client, bot, accountId } = await owner("Grower");
		const spec = { kind: "bar", title: "Signups", labels: ["Mon", "Tue"], series: [{ name: "Signups", values: [3, 5] }] };
		const routine = await json<Routine>(await client.post("/api/routines", { botId: bot.id, name: "Signups", prompt: "Count this week's signups as a chart.", triggers: [], grant, active: true }));
		const widget = { type: "widget", id: "w1", title: "Signups", source: { kind: "routine", ref: `${bot.id}/${routine.id}` }, view: "chart" };
		const button = { type: "button", id: "b1", label: "Run it", action: { kind: "routine", routineId: routine.id } };
		const page = await inPages(accountId, (pages) => pages.create(bot.id, "Growth", [widget, button], bot.id));
		await script({ forBot: { Grower: [JSON.stringify(spec)] } });
		const pressed = await json<{ runId: string }>(await client.post(`/api/pages/${page.id}/buttons/b1`, {}));
		expect(pressed.runId).toEqual(expect.any(String));
		const chart = async () => (await json<Page>(await client.get(`/api/pages/${page.id}`))).blocks[0] as { data?: unknown };
		await expect.poll(async () => (await chart()).data, { timeout: 20_000 }).toEqual(spec);
		expect((await json<{ runs: Run[] }>(await client.post("/api/runs", { routineId: routine.id }))).runs).toHaveLength(1);

		const started = await json<{ authorizeUrl: string }>(await client.post("/api/connections/gmail", { skills: false }));
		await allowApp(client, started.authorizeUrl);
		await client.post("/api/catalog", {});
		await client.put(`/api/bots/${bot.id}/apps`, { appIds: ["gmail"] });
		const send = { kind: "connector", appId: "gmail", tool: "GMAIL_SEND_EMAIL", args: { to: "team@example.com" } };
		const code = await inPages(accountId, (pages) => pages.create(bot.id, "Report", [{ type: "html", id: "page", html: "<button>Send</button>" }], bot.id));
		await harness.database.query("INSERT INTO provenance (account_id, bot_id, run_id, source, marked_at) VALUES ($1, $2, 'current-run', 'channel', 0)", [accountId, bot.id]);
		const asked = await json<{ approval?: Approval }>(await client.post(`/api/pages/${code.id}/buttons/page`, { action: send, label: "Send the report" }));
		const executed = async () =>
			((await (await fetch(`${composio.url}/__executed`, { headers: { "x-api-key": COMPOSIO_TEST_KEY } })).json()) as { executed: { tool: string; arguments: unknown }[] }).executed;
		expect((await executed()).some((call) => call.tool === "GMAIL_SEND_EMAIL")).toBe(false);
		expect(asked.approval).toMatchObject({ botId: bot.id, state: "pending", action: { tool: "gmail.GMAIL_SEND_EMAIL", title: "Send the report", target: "gmail" } });
		const kept = await harness.database.query<{ value: string }>("SELECT value FROM bot_meta WHERE key = $1", [`card_turn:${asked.approval!.id}`]);
		expect(JSON.parse(kept.rows[0]!.value)).toEqual({ current: false, marks: {} });
		await client.post(`/api/approvals/${asked.approval!.id}`, { decision: "allow" });
		await expect
			.poll(async () => (await executed()).filter((call) => call.tool === "GMAIL_SEND_EMAIL"), { timeout: 20_000 })
			.toEqual([{ tool: "GMAIL_SEND_EMAIL", connected_account_id: expect.any(String), arguments: { to: "team@example.com" } }]);
		const added = await json<{ authorizeUrl: string }>(await client.post("/api/connections/gmail/accounts", { label: "Work" }));
		await allowApp(client, added.authorizeUrl);
		await client.get("/api/connections/gmail/accounts");
		const fromWork = { ...send, args: { to: "client@example.com", account: "Work" } };
		const named = await json<{ approval?: Approval }>(await client.post(`/api/pages/${code.id}/buttons/page`, { action: fromWork, label: "Send from work" }));
		expect(named.approval).toMatchObject({ state: "pending", action: { target: "gmail:work" } });
		await client.patch("/api/settings/approvals", { block: [{ id: "no_work", kind: "tool", value: "gmail.GMAIL_SEND_EMAIL", target: "gmail:work" }] });
		const refused = await client.post(`/api/pages/${code.id}/buttons/page`, { action: fromWork, label: "Send from work" });
		expect([refused.status, await refused.text()]).toEqual([403, expect.stringContaining("One of your Block rules covers this")]);
		await client.patch("/api/settings/approvals", { block: [] });
		const nobody = await client.post(`/api/pages/${code.id}/buttons/page`, { action: { ...send, args: { account: "School" } }, label: "Send" });
		expect([nobody.status, await nobody.text()]).toEqual([400, expect.stringContaining('No gmail account is named')]);
		const refuses = async (words: string) => {
			const pressed = await client.post(`/api/pages/${code.id}/buttons/page`, { action: send, label: "Send" });
			expect([pressed.status, await pressed.text()]).toEqual([400, expect.stringContaining(words)]);
		};
		await client.patch("/api/connections/gmail", { permissions: { tools: { GMAIL_SEND_EMAIL: "blocked" }, reads: "auto", writes: "auto" } });
		await refuses("GMAIL_SEND_EMAIL is blocked in this app's permissions.");
		await client.put(`/api/bots/${bot.id}/apps`, { appIds: [] });
		await refuses("This bot has no access to gmail.");
		await client.put(`/api/bots/${bot.id}/apps`, { appIds: ["gmail"] });
		await client.delete("/api/connections/gmail");
		await refuses("gmail needs to be connected first.");
		expect((await client.post(`/api/pages/${page.id}/buttons/w1`, {})).status).toBe(404);
		const other = await json<{ id: string }>(await client.post("/api/bots", { name: "Other" }));
		const theirs = await json<Routine>(await client.post("/api/routines", { botId: other.id, name: "Theirs", prompt: "x", triggers: [], grant, active: true }));
		expect((await client.post(`/api/pages/${code.id}/buttons/page`, { action: { kind: "routine", routineId: theirs.id } })).status).toBe(404);
	}, 60_000);

	it("says that nothing was sent when Composio does not answer the check before the card, and waits ten seconds for all of it", async () => {
		const { client, bot, accountId } = await owner("Waiter");
		const started = await json<{ authorizeUrl: string }>(await client.post("/api/connections/gmail", { skills: false }));
		await allowApp(client, started.authorizeUrl);
		await client.post("/api/catalog", {});
		await client.put(`/api/bots/${bot.id}/apps`, { appIds: ["gmail"] });
		const added = await json<{ authorizeUrl: string }>(await client.post("/api/connections/gmail/accounts", { label: "Work" }));
		await allowApp(client, added.authorizeUrl);
		await harness.database.query("UPDATE integration_accounts SET status = 'pending' WHERE account_id = $1 AND extra", [accountId]);
		const page = await inPages(accountId, (pages) => pages.create(bot.id, "Report", [{ type: "html", id: "page", html: "<button>Send</button>" }], bot.id));
		const press = async (args: Record<string, string>) => {
			const pressed = await client.post(`/api/pages/${page.id}/buttons/page`, { action: { kind: "connector", appId: "gmail", tool: "GMAIL_SEND_EMAIL", args }, label: "Send" });
			return [pressed.status, ((await pressed.json()) as { message?: string }).message];
		};
		const silent: AbortSignal[] = [];
		const silence = (stop: AbortSignal) => {
			silent.push(stop);
			return new Promise<void>((_, reject) => stop.addEventListener("abort", () => reject(stop.reason as Error)));
		};
		const timeout = AbortSignal.timeout.bind(AbortSignal);
		const hurried = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => timeout(ms >= 10_000 ? ms / 20 : ms));
		const account = (path: string) => path.startsWith("/connected_accounts/");
		const cases: Record<string, [NonNullable<typeof before>, Record<string, string>]> = {
			"a new account whose sign-in is not confirmed yet": [async (path, stop) => (account(path) ? silence(stop) : undefined), { account: "Work" }],
			"no answer": [(_path, stop) => silence(stop), {}],
			"no answer to the second question": [async (path, stop) => (account(path) ? silence(stop) : undefined), {}],
			"two slow answers": [() => new Promise((resolve) => setTimeout(resolve, 350)), {}],
			"a dropped connection": [async () => Promise.reject(new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) })), {}],
			"nothing there": [async () => Promise.reject(new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) })), {}],
		};
		const told: Record<string, unknown> = {};
		const leftWaiting: string[] = [];
		try {
			for (const [name, [trouble, args]] of Object.entries(cases)) {
				before = trouble;
				told[name] = await press(args);
				if (silent.some((stop) => !stop.aborted)) leftWaiting.push(name);
			}
		} finally {
			before = undefined;
			hurried.mockRestore();
		}
		expect(told).toEqual(Object.fromEntries(Object.keys(cases).map((name) => [name, [502, "Composio did not answer, so nothing was sent. Try again in a minute."]])));
		expect(leftWaiting, "no question to Composio goes on after the button was answered").toEqual([]);
		expect((await harness.database.query("SELECT 1 FROM approvals WHERE account_id = $1", [accountId])).rowCount).toBe(0);
		expect((await press({}))[0]).toBe(200);
	}, 60_000);
});

