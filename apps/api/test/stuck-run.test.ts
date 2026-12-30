import { checkStuck, RUN_MAX_MS, STUCK_REMIND_MS, STUCK_STOP_MS } from "@heygofer/adapters";
import { setBotStatus } from "@heygofer/core/bots";
import { scopedDatabase } from "@heygofer/db";
import { testServerUrl } from "@heygofer/db/testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accountWithBot, type ApiHarness, openApiHarness, socketTicket, uiSocket } from "./support/api-harness.ts";

describe.skipIf(!testServerUrl)("stuck runs", () => {
	let harness: ApiHarness;
	let front = "";
	let pool: pg.Pool;

	beforeAll(async () => {
		harness = await openApiHarness();
		front = (await harness.start({ idleMs: 30_000 })).base;
		pool = new pg.Pool({ connectionString: harness.database.runtimeUrl, max: 2 });
	}, 180_000);

	afterAll(async () => {
		await pool?.end();
		await harness?.close();
	});

	const workingSince = async (botId: string) =>
		Number((await harness.database.query<{ value: string }>("SELECT value FROM bot_meta WHERE bot_id = $1 AND key = 'working_since'", [botId])).rows[0]?.value ?? 0);

	it("tells the owner about a run with no progress, then stops it", async () => {
		const { client, accountId, bot } = await accountWithBot(front, "Scout");
		await harness.models.script({ forBot: { Scout: [{ text: "finally", delayMs: 60_000 }] } });
		const config = { pool, database: scopedDatabase(pool), jobs: { add: async () => {}, remove: async () => {} } };
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId: bot.id, text: "do the thing", requestId: "r-stuck" });
		await expect.poll(() => socket.view(bot.id)?.running, { timeout: 30_000 }).toBe(true);
		const events = () => (socket.view(bot.id)?.entries ?? []).flatMap((entry) => (entry.kind === "event" ? [entry.text] : []));

		const start = Date.now();
		await checkStuck(config, accountId, bot.id, start);
		await new Promise((resolve) => setTimeout(resolve, 500));
		expect(events()).toEqual([]);
		await checkStuck(config, accountId, bot.id, start + STUCK_REMIND_MS);
		await expect.poll(events).toEqual(["Scout has made no progress for 15 minutes. It is stopped at 45 minutes; you can stop it now."]);
		await checkStuck(config, accountId, bot.id, start + STUCK_REMIND_MS + 60_000);
		await new Promise((resolve) => setTimeout(resolve, 500));
		expect(events()).toHaveLength(1);
		await checkStuck(config, accountId, bot.id, start + STUCK_STOP_MS);
		const why = async () => (await config.database.account(accountId, (sql) => sql.query<{ value: string }>("SELECT value FROM bot_meta WHERE bot_id = $1 AND key = 'stopped_why'", [bot.id]))).rows[0]?.value;
		await expect.poll(why, { timeout: 15_000 }).toBe("Stopped because the bot made no progress for 45 minutes.");
		await expect.poll(() => events()[1]).toBe("Stopped: Scout made no progress for 45 minutes. Send a message to carry on.");
		await expect.poll(() => socket.view(bot.id)?.running, { timeout: 15_000 }).toBe(false);
		socket.ws.close();
	}, 90_000);

	it("stops a run that has worked for four hours even while it makes progress", async () => {
		const { client, accountId, bot } = await accountWithBot(front, "Marathon");
		await harness.models.script({ forBot: { Marathon: [{ text: "finally", delayMs: 60_000 }] } });
		const config = { pool, database: scopedDatabase(pool), jobs: { add: async () => {}, remove: async () => {} } };
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId: bot.id, text: "keep at it", requestId: "r-marathon" });
		await expect.poll(() => socket.view(bot.id)?.running, { timeout: 30_000 }).toBe(true);
		await expect.poll(() => workingSince(bot.id), { timeout: 10_000 }).toBeGreaterThan(0);
		const events = () => (socket.view(bot.id)?.entries ?? []).flatMap((entry) => (entry.kind === "event" ? [entry.text] : []));
		const later = Date.now() + RUN_MAX_MS;
		await checkStuck(config, accountId, bot.id, later);
		await expect.poll(events).toEqual(["Stopped: Marathon has worked on this for 4 hours. Send a message to carry on."]);
		await expect.poll(() => socket.view(bot.id)?.running, { timeout: 15_000 }).toBe(false);
		socket.ws.close();
	}, 90_000);

	it("keeps counting the four hours while a refused model call waits for its next try", async () => {
		const { client, bot } = await accountWithBot(front, "Flaky");
		await harness.models.script({
			forBot: { Flaky: [{ tool: "set_status", args: { status: "Starting" } }, { error: "overloaded", status: 503 }, { text: "finally", delayMs: 5_000 }] },
		});
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
		const calls = async () =>
			((await (await fetch(`${harness.models.url.replace(/\/v1$/, "")}/__requests`)).json()) as { requests: { bot?: string }[] }).requests.filter((request) => request.bot === "Flaky").length;
		socket.send({ type: "submit", botId: bot.id, text: "keep at it", requestId: "r-flaky" });
		await expect.poll(() => workingSince(bot.id), { timeout: 30_000 }).toBeGreaterThan(0);
		const started = await workingSince(bot.id);
		await expect.poll(calls, { timeout: 30_000 }).toBe(3);
		expect(await workingSince(bot.id)).toBe(started);
		await expect.poll(() => socket.view(bot.id)?.running, { timeout: 15_000 }).toBe(false);
		await expect.poll(() => workingSince(bot.id), { timeout: 10_000 }).toBe(0);
		socket.ws.close();
	}, 90_000);

	it("keeps the clock while the bot waits to try again, and clears it once the bot has nothing left to do", async () => {
		const { accountId, bot } = await accountWithBot(front, "Waiter");
		const set = (status: "working" | "idle", retrying = false) => scopedDatabase(pool).account(accountId, (sql) => setBotStatus(sql, accountId, bot.id, status, retrying));
		await set("working");
		const started = await workingSince(bot.id);
		expect(started).toBeGreaterThan(0);
		await new Promise((resolve) => setTimeout(resolve, 5));
		await set("idle", true);
		expect(await workingSince(bot.id)).toBe(started);
		await set("working");
		expect(await workingSince(bot.id)).toBe(started);
		await set("idle");
		expect(await workingSince(bot.id)).toBe(0);
	}, 60_000);

	it("clears the clock when a run ends while its start is still being written", async () => {
		const { accountId, bot } = await accountWithBot(front, "Quickend");
		const database = scopedDatabase(pool);
		await database.account(accountId, (sql) => setBotStatus(sql, accountId, bot.id, "idle"));
		let ended: Promise<boolean> | undefined;
		await database.account(accountId, async (sql) => {
			await setBotStatus(sql, accountId, bot.id, "working");
			ended = database.account(accountId, (other) => setBotStatus(other, accountId, bot.id, "idle"));
			await new Promise((resolve) => setTimeout(resolve, 300));
		});
		expect(await ended).toBe(true);
		expect(await workingSince(bot.id)).toBe(0);
	}, 60_000);

	it("counts the four hours again from the owner's latest message", async () => {
		const { client, accountId, bot } = await accountWithBot(front, "Supervised");
		await harness.models.script({ forBot: { Supervised: [{ text: "finally", delayMs: 60_000 }] } });
		const config = { pool, database: scopedDatabase(pool), jobs: { add: async () => {}, remove: async () => {} } };
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId: bot.id, text: "keep at it", requestId: "r-supervised" });
		await expect.poll(() => workingSince(bot.id), { timeout: 30_000 }).toBeGreaterThan(0);
		const started = await workingSince(bot.id);
		await new Promise((resolve) => setTimeout(resolve, 50));
		socket.send({ type: "submit", botId: bot.id, text: "also check the totals", later: true, requestId: "r-supervised-2" });
		await expect.poll(() => workingSince(bot.id), { timeout: 10_000 }).toBeGreaterThan(started);
		await checkStuck(config, accountId, bot.id, started + RUN_MAX_MS);
		await new Promise((resolve) => setTimeout(resolve, 500));
		expect((socket.view(bot.id)?.entries ?? []).filter((entry) => entry.kind === "event")).toEqual([]);
		expect(socket.view(bot.id)?.running).toBe(true);
		socket.ws.close();
	}, 90_000);
});
