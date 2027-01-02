import { nudgeAppEvent, resumeObserverCheck, runNudges } from "@heygofer/adapters";
import { fingerprint } from "@heygofer/core/nudges";
import { hostEntries } from "@heygofer/core/threads";
import { scopedDatabase } from "@heygofer/db";
import { testServerUrl } from "@heygofer/db/testing";
import type { InboxItem, PreparedWork, SourceCoverage } from "@heygofer/protocol";
import { ComposioClient } from "@heygofer/adapters/providers/integration/composio";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Reply } from "./support/fake-model-server.ts";
import { accountWithBot, type ApiHarness, openApiHarness, socketTicket, uiSocket } from "./support/api-harness.ts";
import { linkOwnComputer, useOwnModel } from "./support/own-model.ts";
import { allowApp, COMPOSIO_TEST_KEY, startComposio } from "./support/composio-emulator.ts";

const REQUEST_USD = (10 * 5 + 5 * 25) / 1_000_000;

describe.skipIf(!testServerUrl)("nudges", () => {
	let harness: ApiHarness;
	let composio: Awaited<ReturnType<typeof startComposio>>;
	let front = "";
	let provider: ComposioClient;

	beforeAll(async () => {
		harness = await openApiHarness();
		composio = await startComposio();
		provider = new ComposioClient({ apiKey: COMPOSIO_TEST_KEY, baseUrl: composio.url });
		front = (await harness.start({ idleMs: 30_000, modelCost: { input: 5, output: 25 }, connectors: { integration: provider, allowPrivate: [], sandboxOrigin: "http://sandbox.test" } })).base;
	}, 180_000);

	afterAll(async () => {
		await harness?.close();
		await composio?.close();
	});

	const models = (path: string) => `${harness.models.url.slice(0, -"/v1".length)}${path}`;
	const process = () => harness.processes[0]!.api;
	const checks = (botId: string) => harness.database.query<{ status: string }>("SELECT status FROM nudge_checks WHERE bot_id = $1 ORDER BY created_at", [botId]);
	const held = async (botId: string) => (await harness.database.query("SELECT 1 FROM bot_meta WHERE bot_id = $1 AND key LIKE 'observer_held:%'", [botId])).rowCount;
	const spend = async (accountId: string) =>
		(await harness.database.query<{ reserved: number; spent: number }>("SELECT reserved::float8, spent::float8 FROM nudge_spend WHERE account_id = $1", [accountId])).rows[0]!;
	const asked = async (name: string) =>
		((await (await fetch(models("/__requests"))).json()) as { requests: { bot?: string }[] }).requests.filter((request) => request.bot === name).length;
	const nudgeCards = async (accountId: string, botId: string) => {
		const pool = harness.processes[0]!.composition.database.pool;
		return (await scopedDatabase(pool).account(accountId, (sql) => hostEntries(sql, botId))).flatMap((entry) =>
			entry.kind === "card" && entry.card.type === "nudge" ? [{ id: entry.id, ...entry.card }] : [],
		);
	};

	async function watcher(name: string) {
		const account = await accountWithBot(front, name);
		const started = (await (await account.client.post("/api/connections/gmail", { skills: false })).json()) as { authorizeUrl: string };
		await allowApp(account.client, started.authorizeUrl);
		await account.client.post("/api/catalog", {});
		await account.client.put(`/api/bots/${account.bot.id}/apps`, { appIds: ["gmail"] });
		await account.client.patch(`/api/bots/${account.bot.id}`, { preparation: true });
		return account;
	}

	it("reads a changed source before the model, prepares work in a read-only observer and nudges once", async () => {
		const { client, bot, accountId } = await watcher("Watcher");
		const version = fingerprint([["m-204", ["INBOX", "UNREAD"]]]).slice(0, 32);
		const save = {
			action: "save",
			matterKey: "overdue INV-204",
			primary: { sourceId: "mail:gmail", id: "t-204" },
			category: "Overdue invoice",
			title: "Reply about INV-204",
			summary: "Ana asks when overdue invoice INV-204 (EUR 1,400) will be paid. I drafted a reply.",
			benefit: "Ana gets a date and stops chasing.",
			delayCost: "She is waiting on an answer.",
			draft: "Subject: Re: Invoice INV-204\n\nHi Ana,\n\nThanks for the reminder. Payment of EUR 1,400 for INV-204 goes out this week.\n\nBest regards",
			unknowns: ["When the payment will actually go out."],
			sources: [{ sourceId: "mail:gmail", id: "t-204", version }],
			impact: "medium",
			delivery: "offer",
			evidence: "strong",
			deadline: null,
			nextCheck: null,
			materialChange: "none",
		};
		await harness.models.script({ reset: true, forBot: { Watcher: [{ tool: "proactive_issue", args: { input: save } }, "Prepared."] } });
		const since = Date.now();
		await runNudges(process().nudges, accountId, bot.id);
		await expect.poll(async () => (await checks(bot.id)).rows.map((row) => row.status), { timeout: 30_000 }).toEqual(["succeeded"]);

		const [card, ...others] = await nudgeCards(accountId, bot.id);
		expect(others).toEqual([]);
		expect(card).toMatchObject({ title: "Reply about INV-204", summary: save.summary, state: "offered" });
		const items = ((await (await client.get("/api/inbox")).json()) as { items: InboxItem[] }).items;
		expect(items.find((item) => item.kind === "nudge")).toMatchObject({ botId: bot.id, entryId: card!.id, done: false });
		const listed = (await (await client.get(`/api/bots/${bot.id}/prepared`)).json()) as { items: PreparedWork[]; coverage: SourceCoverage[] };
		expect(listed.items).toEqual([expect.objectContaining({ id: card!.matterId, state: "offered", draft: save.draft })]);
		expect(listed.coverage).toEqual([expect.objectContaining({ sourceId: "mail:gmail", status: "ready" })]);

		const requests = ((await (await fetch(models("/__requests"))).json()) as { requests: { bot?: string; tools: string[]; start: number; user: string }[] }).requests.filter(
			(request) => request.bot === "Watcher" && request.start >= since,
		);
		expect(requests.length).toBeGreaterThan(0);
		for (const request of requests) expect([...request.tools].sort()).toEqual(["proactive_issue", "read_source", "start_task"]);
		expect(requests[0]!.user).toContain("sourceReads");

		const observerMeta = async () =>
			(await harness.database.query<{ key: string; value: string }>("SELECT key, value FROM bot_meta WHERE bot_id = $1 AND key LIKE 'observer_%' ORDER BY key", [bot.id])).rows.map((row) => [row.key, JSON.parse(row.value)]);
		expect(await observerMeta()).toEqual([
			["observer_check", { checkId: expect.any(String), submissionId: expect.any(Number) }],
			["observer_conversation", { id: expect.any(Number), at: expect.any(Number) }],
		]);
		await runNudges(process().nudges, accountId, bot.id);
		await new Promise((resolve) => setTimeout(resolve, 1_500));
		expect((await checks(bot.id)).rows).toHaveLength(1);
		expect(await nudgeCards(accountId, bot.id)).toHaveLength(1);
		const used = (await harness.database.query("SELECT helper, routine_id FROM usage WHERE bot_id = $1 AND input > 0", [bot.id])).rows;
		expect(used.length).toBeGreaterThanOrEqual(requests.length);
		for (const row of used) expect(row).toEqual({ helper: true, routine_id: null });
		const { reserved, spent } = await spend(accountId);
		expect(reserved).toBeCloseTo(0);
		expect(spent).toBeCloseTo((requests.length + 1) * REQUEST_USD, 8);

		const dismissed = (await (await client.post(`/api/prepared/${card!.matterId}`, { action: "dismiss" })).json()) as PreparedWork;
		expect(dismissed.state).toBe("dismissed");
		expect((await nudgeCards(accountId, bot.id))[0]).toMatchObject({ state: "dismissed" });
		const after = ((await (await client.get("/api/inbox")).json()) as { items: InboxItem[] }).items;
		expect(after.find((item) => item.entryId === card!.id)?.done ?? true).toBe(true);
		expect((await client.post("/api/prepared/prep_missing", { action: "dismiss" })).status).toBe(404);
	}, 90_000);

	it("stops a running observer check when the bot is stopped", async () => {
		const { client, bot, accountId } = await watcher("Stopwatch");
		await harness.models.script({ reset: true, forBot: { Stopwatch: [{ text: "Nothing to prepare.", delayMs: 20_000 }] } });
		await runNudges(process().nudges, accountId, bot.id);
		await expect.poll(async () => (await harness.database.query("SELECT 1 FROM bot_meta WHERE bot_id = $1 AND key = 'observer_check'", [bot.id])).rowCount, { timeout: 30_000 }).toBe(1);
		await expect.poll(() => held(bot.id), { timeout: 30_000 }).toBe(1);
		await expect.poll(() => asked("Stopwatch"), { timeout: 30_000 }).toBe(1);
		const { reserved } = await spend(accountId);
		for (const owner of ["task:999999", "attention:before-a-restart"])
			await harness.database.query("INSERT INTO bot_meta (account_id, bot_id, key, value) VALUES ($1, $2, $3, $4)", [accountId, bot.id, `observer_held:${owner}`, JSON.stringify({ month: "2000-01", usd: 1, sentUsd: 1 })]);
		await process().runner.wake(bot.id, accountId, (running) => resumeObserverCheck(process().nudges, running));
		expect(await held(bot.id)).toBe(1);
		expect((await spend(accountId)).reserved).toBe(reserved);
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "stop", botId: bot.id });
		await expect.poll(async () => (await checks(bot.id)).rows.map((row) => row.status), { timeout: 10_000 }).toEqual(["failed"]);
		await expect.poll(() => held(bot.id), { timeout: 10_000 }).toBe(0);
		const after = await spend(accountId);
		expect(after.reserved).toBeCloseTo(0);
		expect(after.spent).toBeGreaterThan(0.001);
		expect(after.spent).toBeLessThan(reserved / 4);
		socket.ws.close();
	}, 90_000);

	it.each([
		["Pausedcheck", "preparation is paused"],
		["Usedup", "the allowance has no room for the request"],
	])("sends no request and ends the check when %s: %s", async (name) => {
		const { client, bot, accountId } = await watcher(name);
		await harness.models.script({ reset: true, forBot: { [name]: ["Nothing to prepare."] } });
		const execute = provider.execute.bind(provider);
		const reading = vi.spyOn(provider, "execute").mockImplementation(async (...args) => {
			if ((await checks(bot.id)).rows.some((row) => row.status === "running"))
				await client.patch("/api/settings/preparation", name === "Usedup" ? { allowanceUsd: 0.01 } : { paused: true });
			return execute(...args);
		});
		try {
			await runNudges(process().nudges, accountId, bot.id);
			await expect.poll(async () => (await checks(bot.id)).rows.map((row) => row.status), { timeout: 30_000 }).toEqual(["failed"]);
			expect(await asked(name)).toBe(0);
			expect(await held(bot.id)).toBe(0);
			const screened = name === "Usedup" ? REQUEST_USD : 0;
			expect(await spend(accountId)).toEqual({ reserved: expect.closeTo(0), spent: expect.closeTo(screened, 8) });
		} finally {
			reading.mockRestore();
		}
	}, 90_000);

	it("starts no observer check when the bot is stopped while it still reads the sources", async () => {
		const { client, bot, accountId } = await watcher("Earlystop");
		await harness.models.script({ reset: true, forBot: { Earlystop: ["Nothing to prepare."] } });
		const execute = provider.execute.bind(provider);
		let holding = 0;
		let release = () => {};
		const held = new Promise<void>((resolve) => (release = resolve));
		const reading = vi.spyOn(provider, "execute").mockImplementation(async (...args) => {
			if ((await checks(bot.id)).rows.some((row) => row.status === "running")) {
				holding++;
				await held;
			}
			return execute(...args);
		});
		try {
			await runNudges(process().nudges, accountId, bot.id);
			await expect.poll(() => holding, { timeout: 30_000 }).toBeGreaterThan(0);
			const socket = await uiSocket(front, await socketTicket(client));
			socket.send({ type: "subscribe", botId: bot.id });
			await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
			socket.send({ type: "stop", botId: bot.id });
			await expect.poll(async () => (await harness.database.query("SELECT 1 FROM bot_inputs WHERE bot_id = $1", [bot.id])).rowCount, { timeout: 10_000 }).toBe(0);
			release();
			await expect.poll(async () => (await checks(bot.id)).rows.map((row) => row.status), { timeout: 10_000 }).toEqual(["failed"]);
			const { requests } = (await (await fetch(models("/__requests"))).json()) as { requests: { bot?: string }[] };
			expect(requests.filter((request) => request.bot === "Earlystop")).toEqual([]);
			socket.ws.close();
		} finally {
			release();
			reading.mockRestore();
		}
	}, 90_000);

	const saveFor = (labels: string[], materialChange: string, summary = "Ana asks when overdue invoice INV-204 will be paid.") => ({
		action: "save",
		matterKey: "overdue INV-204",
		primary: { sourceId: "mail:gmail", id: "t-204" },
		category: "Overdue invoice",
		title: "Reply about INV-204",
		summary,
		benefit: "Ana gets a date.",
		delayCost: "She is waiting.",
		draft: "Hi Ana, payment goes out this week.",
		unknowns: [],
		sources: [{ sourceId: "mail:gmail", id: "t-204", version: fingerprint([["m-204", labels]]).slice(0, 32) }],
		impact: "medium",
		delivery: "offer",
		evidence: "strong",
		deadline: null,
		nextCheck: null,
		materialChange,
	});
	const received = (labelIds: string[]) =>
		fetch(`${composio.url}/__received`, { method: "POST", headers: { "x-api-key": COMPOSIO_TEST_KEY }, body: JSON.stringify({ labelIds }) });

	async function check(name: string, accountId: string, botId: string, save: object) {
		const before = (await checks(botId)).rows.length;
		await harness.models.script({ reset: true, forBot: { [name]: [{ tool: "proactive_issue", args: { input: save } }, "Prepared."] } });
		await runNudges(process().nudges, accountId, botId);
		await expect.poll(async () => (await checks(botId)).rows.slice(before).map((row) => row.status), { timeout: 30_000 }).toEqual(["succeeded"]);
	}

	it("keeps a dismissed matter closed on a new version alone, and nudges again when its condition changes", async () => {
		await received(["INBOX", "UNREAD"]);
		const { client, bot, accountId } = await watcher("Closer");
		await check("Closer", accountId, bot.id, saveFor(["INBOX", "UNREAD"], "none"));
		const [first] = await nudgeCards(accountId, bot.id);
		await client.post(`/api/prepared/${first!.matterId}`, { action: "dismiss" });

		await received(["INBOX"]);
		await nudgeAppEvent(process().nudges, accountId, "gmail", "New email from Ana");
		await check("Closer", accountId, bot.id, saveFor(["INBOX"], "none"));
		expect(await nudgeCards(accountId, bot.id)).toHaveLength(1);

		await received(["INBOX", "IMPORTANT"]);
		await nudgeAppEvent(process().nudges, accountId, "gmail", "Ana wrote again: payment is now 30 days late");
		await check("Closer", accountId, bot.id, saveFor(["INBOX", "IMPORTANT"], "condition_changed", "Ana now says the invoice is 30 days late."));
		const cards = await nudgeCards(accountId, bot.id);
		expect(cards).toHaveLength(2);
		expect(cards[1]).toMatchObject({ state: "offered", summary: "Ana now says the invoice is 30 days late." });
		expect(cards[1]!.matterId).not.toBe(first!.matterId);
		await received(["INBOX", "UNREAD"]);
	}, 120_000);

	it.each([
		["Badkey", "the model fails"],
		["Noroom", "the allowance has no room"],
	])("waits longer after each failed check of an open matter when %s: %s", async (name) => {
		await received(["INBOX", "UNREAD"]);
		const { client, bot, accountId } = await watcher(name);
		await check(name, accountId, bot.id, saveFor(["INBOX", "UNREAD"], "none"));
		const { spent } = await spend(accountId);
		const allow = async (usd: number) => {
			const saved = await client.patch("/api/settings/preparation", { allowanceUsd: name === "Noroom" ? spent + usd : 5 + usd });
			expect(saved.status).toBe(200);
		};
		await allow(0.1);
		await harness.models.script({ reset: true, forBot: { [name]: Array.from({ length: 10 }, () => ({ error: "bad key", status: 401 })) } });
		await harness.database.query("UPDATE nudge_matters SET next_check = now() WHERE bot_id = $1", [bot.id]);
		const failedAfter = async (minutes: number) => {
			await harness.database.query("UPDATE nudge_checks SET finished_at = finished_at - $2 * interval '1 minute' WHERE bot_id = $1 AND status = 'failed'", [bot.id, minutes]);
			await harness.database.query("UPDATE account_docs SET value = to_jsonb(value::text::float8 - $2 * 60000) WHERE account_id = $1 AND key = 'preparation_changed'", [accountId, minutes]);
			for (let pass = 0; pass < 2; pass++) await runNudges(process().nudges, accountId, bot.id);
			await expect.poll(async () => (await checks(bot.id)).rows.some((row) => row.status === "running"), { timeout: 30_000 }).toBe(false);
			return (await checks(bot.id)).rows.filter((row) => row.status === "failed").length;
		};
		expect(await failedAfter(0)).toBe(1);
		expect(await failedAfter(4)).toBe(1);
		expect(await failedAfter(2)).toBe(2);
		expect(await failedAfter(9)).toBe(2);
		expect(await failedAfter(2)).toBe(3);
		expect(await failedAfter(19)).toBe(3);
		await allow(0.11);
		expect(await failedAfter(0)).toBe(4);
		expect(await failedAfter(4)).toBe(4);
		await received(["INBOX"]);
		await nudgeAppEvent(process().nudges, accountId, "gmail", "New email from Ana");
		expect(await failedAfter(0)).toBe(5);
		expect(await asked(name)).toBe(name === "Noroom" ? 0 : 5);
		expect((await spend(accountId)).spent).toBeCloseTo(spent, 8);
		await received(["INBOX", "UNREAD"]);
	}, 120_000);

	it("starts the next check in a new conversation when the old one has grown past the allowance", async () => {
		await received(["INBOX", "UNREAD"]);
		const { client, bot, accountId } = await watcher("Grown");
		await client.patch("/api/settings/preparation", { allowanceUsd: 1 });
		const next = async (labels: string[], script: Reply[]) => {
			await received(labels);
			await nudgeAppEvent(process().nudges, accountId, "gmail", `New email from Ana ${labels.join(" ")}`);
			await harness.models.script({ reset: true, forBot: { Grown: script } });
			const before = (await checks(bot.id)).rows.length;
			await runNudges(process().nudges, accountId, bot.id);
			await expect.poll(async () => (await checks(bot.id)).rows.slice(before).some((row) => row.status !== "running"), { timeout: 30_000 }).toBe(true);
			return { status: (await checks(bot.id)).rows.at(-1)!.status, asked: await asked("Grown") };
		};
		expect(await next(["INBOX", "UNREAD"], ["x".repeat(200_000)])).toEqual({ status: "succeeded", asked: 1 });
		expect(await next(["INBOX"], ["Nothing to prepare."])).toEqual({ status: "failed", asked: 0 });
		expect(await next(["INBOX", "IMPORTANT"], ["Nothing to prepare."])).toEqual({ status: "succeeded", asked: 1 });
		await received(["INBOX", "UNREAD"]);
	}, 120_000);

	it("starts a task in the chat only for work the owner's notification rule asks for", async () => {
		await received(["INBOX", "UNREAD"]);
		const { client, bot, accountId } = await watcher("Tasker");
		const startTask = { tool: "start_task", args: { key: "reply INV-204", brief: "Reply to Ana about INV-204 with a payment date." } };
		const started = async () =>
			((await (await fetch(models("/__requests"))).json()) as { requests: { bot?: string; recent: string }[] }).requests.some(
				(request) => request.bot === "Tasker" && request.recent.includes("Your automatic preparation started this task"),
			);
		const checkWith = async (script: Reply[]) => {
			const before = (await checks(bot.id)).rows.length;
			await harness.models.script({ reset: true, forBot: { Tasker: script } });
			await runNudges(process().nudges, accountId, bot.id);
			await expect.poll(async () => (await checks(bot.id)).rows.slice(before).map((row) => row.status), { timeout: 30_000 }).toEqual(["succeeded"]);
		};
		await checkWith([startTask, "Done."]);
		await new Promise((resolve) => setTimeout(resolve, 1_500));
		expect(await started()).toBe(false);
		await client.patch("/api/settings/preparation", { rule: "Reply to clients who ask about invoices." });
		await received(["INBOX"]);
		await nudgeAppEvent(process().nudges, accountId, "gmail", "New email from Ana");
		await checkWith([startTask, "Done."]);
		await expect.poll(started, { timeout: 30_000 }).toBe(true);
		await client.patch("/api/settings/preparation", { rule: "" });
		await received(["INBOX", "UNREAD"]);
	}, 120_000);

	it("holds routine checks during quiet hours without asking the model", async () => {
		const { client, bot, accountId } = await watcher("Sleeper");
		const hhmm = (offset: number) => new Date(Date.now() + offset).toISOString().slice(11, 16);
		await client.patch("/api/settings/preparation", { quietHours: { enabled: true, start: hhmm(-3_600_000), end: hhmm(3_600_000) } });
		const since = Date.now();
		await runNudges(process().nudges, accountId, bot.id);
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		expect((await checks(bot.id)).rows).toEqual([]);
		const requests = ((await (await fetch(models("/__requests"))).json()) as { requests: { bot?: string; start: number }[] }).requests;
		expect(requests.filter((request) => request.bot === "Sleeper" && request.start >= since)).toEqual([]);
		await client.patch("/api/settings/preparation", { quietHours: { enabled: false, start: "22:00", end: "07:00" } });
	}, 60_000);

	it("closes a matter from the owner's own words in the chat", async () => {
		await received(["INBOX", "UNREAD"]);
		const { client, bot, accountId } = await watcher("Listener");
		await check("Listener", accountId, bot.id, saveFor(["INBOX", "UNREAD"], "none"));
		const [card] = await nudgeCards(accountId, bot.id);
		await harness.models.script({
				reset: true,
				forBot: {
					Listener: [
						{ tool: "tool_search", args: { query: "prepared_update" } },
						{ tool: "prepared_update", args: { id: card!.matterId, action: "handled" } },
						"Marked it done.",
					],
				},
			});
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId: bot.id, text: "I already paid Ana, that one is done", requestId: "r-done" });
		await expect.poll(async () => ((await (await client.get(`/api/prepared/${card!.matterId}`)).json()) as PreparedWork).state, { timeout: 30_000 }).toBe("resolved");
		expect((await nudgeCards(accountId, bot.id))[0]).toMatchObject({ state: "resolved" });
		socket.ws.close();
	}, 90_000);

	it("prepares nothing for an archived bot, and starts again once it is restored", async () => {
		const { client, bot, accountId } = await watcher("Archived");
		await client.post(`/api/bots/${bot.id}/archive`, {});
		await runNudges(process().nudges, accountId, bot.id);
		expect((await checks(bot.id)).rows).toEqual([]);
		await client.post(`/api/bots/${bot.id}/restore`, {});
		await runNudges(process().nudges, accountId, bot.id);
		expect((await checks(bot.id)).rows).not.toEqual([]);
	}, 60_000);

	it("prepares nothing while paused or with preparation off, and keeps the allowance", async () => {
		const { client, bot, accountId } = await watcher("Pauser");
		await client.patch("/api/settings/preparation", { paused: true });
		await runNudges(process().nudges, accountId, bot.id);
		expect((await checks(bot.id)).rows).toEqual([]);
		await client.patch("/api/settings/preparation", { paused: false, allowanceUsd: 0 });
		await runNudges(process().nudges, accountId, bot.id);
		expect((await checks(bot.id)).rows).toEqual([]);
		await client.patch("/api/settings/preparation", { allowanceUsd: 5 });
		await client.patch(`/api/bots/${bot.id}`, { preparation: false });
		await runNudges(process().nudges, accountId, bot.id);
		expect((await checks(bot.id)).rows).toEqual([]);
		const settings = (await (await client.get("/api/settings/preparation")).json()) as { settings: { allowanceUsd: number; paused: boolean }; spentUsd: number };
		expect(settings).toMatchObject({ settings: { allowanceUsd: 5, paused: false }, spentUsd: 0 });
	}, 60_000);

	it("checks with a model on the owner's computer while that is online, whatever is left of the allowance", async () => {
		const { client, bot, accountId } = await watcher("Homely");
		await useOwnModel(client, harness.models.url, [bot.id]);
		await harness.database.query("INSERT INTO nudge_spend (account_id, month, spent) VALUES ($1, $2, 9)", [accountId, new Date().toISOString().slice(0, 7)]);
		await runNudges(process().nudges, accountId, bot.id);
		expect((await checks(bot.id)).rows).toEqual([]);
		const computer = await linkOwnComputer(front, client, accountId);
		await harness.models.script({ reset: true, forBot: { Homely: ["Nothing needs you."] } });
		await runNudges(process().nudges, accountId, bot.id);
		await expect.poll(async () => (await checks(bot.id)).rows.map((row) => row.status), { timeout: 30_000 }).toEqual(["succeeded"]);
		expect(computer.asked.length).toBeGreaterThanOrEqual(2);
		const { rows } = await harness.database.query<{ total: string }>("SELECT reserved + spent AS total FROM nudge_spend WHERE account_id = $1", [accountId]);
		expect(rows.map((row) => Number(row.total))).toEqual([9]);
		computer.close();
	}, 90_000);
});
