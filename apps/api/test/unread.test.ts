import { fireDue, notifyOwner, ownerPresence, type BotRoutinesConfig } from "@heygofer/adapters";
import { AccountState } from "@heygofer/core/account";
import { base64url } from "@heygofer/core/auth";
import { setPreviewsAllowed, setPushTransport } from "@heygofer/core/inbox";
import { preparationState, updatePreparationSettings } from "@heygofer/core/nudges";
import { setRoutineClock } from "@heygofer/core/routines";
import { scopedDatabase } from "@heygofer/db";
import { testServerUrl } from "@heygofer/db/testing";
import type { Bot, Group, InboxItem, Routine, Run } from "@heygofer/protocol";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { accountWithBot, type ApiHarness, type Browser, openApiHarness, socketTicket, uiSocket } from "./support/api-harness.ts";
import { pushSubscriber } from "./support/push-subscriber.ts";

const VAPID = {
	publicKey: "BLtNfT_HbYjlAJeSSN1IjVrICQmZ2Znziz4jjHPJpULIhKlS0_2uTcl_iSQdIerJOcTmWH4658kCIXfzeNvIiWI",
	privateKey: "e_yON4PMcfC5CstZ_Aye7dvjIitnKezFUJ0amJbNK-o",
	subject: "mailto:support@knightcode.dev",
};

describe.skipIf(!testServerUrl)("unread marks", () => {
	let harness: ApiHarness;
	let front = "";
	let pool: pg.Pool;
	let routines: BotRoutinesConfig;

	beforeAll(async () => {
		harness = await openApiHarness();
		const started = await harness.start({ idleMs: 30_000, push: VAPID });
		front = started.base;
		pool = new pg.Pool({ connectionString: harness.database.runtimeUrl, max: 4 });
		routines = { pool, database: scopedDatabase(pool), runner: () => started.api.runner, jobs: started.composition.jobs };
	}, 180_000);

	afterEach(() => {
		setRoutineClock(undefined);
		setPushTransport(undefined);
		vi.restoreAllMocks();
	});

	afterAll(async () => {
		await pool?.end();
		await harness?.close();
	});

	const listOf = async (client: Browser) => (await (await client.post("/api/bots/query", {})).json()) as { bots: Bot[]; groups: Group[] };
	const unreadOf = async (client: Browser, id: string) => {
		const { bots, groups } = await listOf(client);
		return [...bots, ...groups].find((item) => item.id === id)?.unread;
	};
	const chat = async (client: Browser, target: { botId: string } | { groupId: string }) => {
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", ...target });
		const view = () => ("botId" in target ? socket.view(target.botId) : socket.groupView(target.groupId));
		await expect.poll(view, { timeout: 10_000 }).toBeDefined();
		const submit = (text: string) => socket.send({ type: "submit", ...target, text, requestId: `r-${crypto.randomUUID()}` });
		return { ...socket, now: view, submit };
	};
	const create = async (client: Browser, botId: string, name: string, triggers: Routine["triggers"] = []) =>
		(await (await client.post("/api/routines", { botId, name, prompt: `Do ${name}.`, active: true, triggers, grant: { actions: [], targets: [], limits: {} } })).json()) as Routine;
	const ended = (client: Browser, routineId: string) => async () => ((await (await client.post("/api/runs", { routineId })).json()) as { runs: Run[] }).runs.filter((run) => run.status !== "running").length;

	it("marks a chat for each finished answer, not for the steps before it, and one screen clears it for all", async () => {
		const { client, bot } = await accountWithBot(front, "Marker");
		await harness.models.script({
			forBot: { Marker: [{ tool: "set_status", args: { status: "Looking" } }, { tool: "set_status", args: { status: "Still looking" }, delayMs: 2_000 }, "First answer.", "Second answer."] },
		});
		const socket = await chat(client, { botId: bot.id });
		const elsewhere = await uiSocket(front, await socketTicket(client));
		socket.submit("Look it up");
		await expect.poll(() => socket.now()?.running, { timeout: 10_000 }).toBe(true);
		expect(await unreadOf(client, bot.id)).toBe(0);
		await expect.poll(() => unreadOf(client, bot.id), { timeout: 20_000 }).toBe(1);
		expect(socket.messages(bot.id)).toContain("assistant: First answer.");
		await expect.poll(() => elsewhere.events, { timeout: 10_000 }).toContainEqual({ kind: "bot-status", botId: bot.id, unread: 1, unreadRev: 1 });
		socket.submit("And again");
		await expect.poll(() => unreadOf(client, bot.id), { timeout: 20_000 }).toBe(2);
		await client.post(`/api/bots/${bot.id}/unread`, { unread: false });
		expect(await unreadOf(client, bot.id)).toBe(0);
		await expect.poll(() => elsewhere.events, { timeout: 10_000 }).toContainEqual(expect.objectContaining({ kind: "bot", bot: expect.objectContaining({ id: bot.id, unread: 0 }) }));
		socket.ws.close();
		elsewhere.ws.close();
	}, 90_000);

	it("marks an answer as soon as it is shown, not after the check of it, so a chat read or cleared meanwhile stays clean", async () => {
		const { client, bot } = await accountWithBot(front, "Prompt");
		const checked = async () =>
			((await (await fetch(`${harness.models.url.replace(/\/v1$/, "")}/__finish`)).json()) as { checks: { input: string }[] }).checks.filter(({ input }) => input.includes("The price is 40.")).length;
		await harness.models.script({ finishDelayMs: 4_000, forBot: { Prompt: ["The price is 40."] } });
		const socket = await chat(client, { botId: bot.id });
		socket.submit("Look up the price");
		await expect.poll(() => socket.now()?.running === false && socket.messages(bot.id).includes("assistant: The price is 40."), { timeout: 20_000 }).toBe(true);
		await expect.poll(() => unreadOf(client, bot.id), { timeout: 2_000 }).toBe(1);
		await expect.poll(checked, { timeout: 2_000 }).toBe(1);
		expect((await client.post(`/api/bots/${bot.id}/clear`, {})).ok).toBe(true);
		expect(await unreadOf(client, bot.id)).toBe(0);
		await new Promise((resolve) => setTimeout(resolve, 5_500));
		expect(await unreadOf(client, bot.id)).toBe(0);
		await harness.models.script({ finishDelayMs: 0 });
		socket.ws.close();
	}, 60_000);

	it("marks a chat whose card waits for the owner, and clearing the chat takes the mark away", async () => {
		const { client, bot } = await accountWithBot(front, "Waiter");
		await harness.models.script({ forBot: { Waiter: [{ tool: "send_email", args: { to: "jo@example.com", subject: "Hi", body: "Hello" } }, "Asked."] } });
		const socket = await chat(client, { botId: bot.id });
		socket.submit("Email Jo");
		await expect
			.poll(async () => ((await (await client.get("/api/inbox")).json()) as { items: InboxItem[] }).items.some((item) => item.kind === "approval" && item.botId === bot.id), { timeout: 20_000 })
			.toBe(true);
		await expect.poll(() => unreadOf(client, bot.id), { timeout: 10_000 }).toBe(1);
		await expect.poll(() => socket.now()?.running, { timeout: 10_000 }).toBe(false);
		expect((await client.post(`/api/bots/${bot.id}/clear`, {})).ok).toBe(true);
		expect(await unreadOf(client, bot.id)).toBe(0);
		socket.ws.close();
	}, 60_000);

	it("marks a chat for a routine's report and not for a run that found nothing new", async () => {
		const { client, bot } = await accountWithBot(front, "Watcher");
		const quiet = await create(client, bot.id, "Quiet check");
		const loud = await create(client, bot.id, "Loud check");
		await harness.models.script({ forBot: { Watcher: ["PASS", "The price fell to 40."] } });
		await client.post(`/api/routines/${quiet.id}/test`, {});
		await expect.poll(ended(client, quiet.id), { timeout: 20_000 }).toBe(1);
		await client.post(`/api/routines/${loud.id}/test`, {});
		await expect.poll(ended(client, loud.id), { timeout: 20_000 }).toBe(1);
		await expect.poll(() => unreadOf(client, bot.id), { timeout: 10_000 }).toBe(1);
	}, 60_000);

	it("marks a chat for the report of a routine that ran beside it, and not for one that found nothing new", async () => {
		for (const [name, answer, marks] of [["Stocker", "The stock is low.", 2], ["Passer", "PASS", 1]] as const) {
			let now = Date.UTC(2026, 0, 5, 10, 58);
			setRoutineClock(() => now);
			const { client, bot, accountId } = await accountWithBot(front, name);
			const routine = await create(client, bot.id, `${name} stock`, [{ kind: "schedule", cron: "0 11 * * *", timeZone: "UTC" }]);
			await harness.models.script({
				forBot: { [name]: [{ tool: "set_status", args: { status: "Starting" } }, { tool: "set_status", args: { status: "Still on it" }, delayMs: 6_000 }, "Finished the long job."] },
				forText: { [`Routine "${name} stock" is running now`]: answer },
			});
			const socket = await chat(client, { botId: bot.id });
			socket.submit("Do the long job");
			await expect.poll(() => socket.now()?.running, { timeout: 10_000 }).toBe(true);
			now = Date.UTC(2026, 0, 5, 11, 0, 30);
			await fireDue(routines, accountId, bot.id);
			await expect.poll(ended(client, routine.id), { timeout: 20_000 }).toBe(1);
			await expect.poll(() => socket.messages(bot.id), { timeout: 30_000 }).toContain("assistant: Finished the long job.");
			await expect.poll(() => socket.now()?.running, { timeout: 30_000 }).toBe(false);
			await expect.poll(() => unreadOf(client, bot.id), { timeout: 10_000 }).toBe(marks);
			socket.ws.close();
		}
	}, 120_000);

	it("notifies of a report from beside the chat as a routine's report, which quiet hours hold back", async () => {
		const subscriber = await pushSubscriber();
		const sent: string[] = [];
		setPushTransport((async (_to: RequestInfo | URL, init?: RequestInit) => {
			sent.push(JSON.stringify(await subscriber.decrypt(new Uint8Array(init!.body as Uint8Array))));
			return new Response(null, { status: 201 });
		}) as typeof fetch);
		for (const [name, quiet] of [["Teller", false], ["Hush", true]] as const) {
			let now = Date.UTC(2026, 0, 5, 10, 58);
			setRoutineClock(() => now);
			const { client, bot, accountId } = await accountWithBot(front, name);
			await client.patch(`/api/bots/${bot.id}`, { notify: "finish" });
			const subscription = { endpoint: `https://push.example/send/${accountId}`, keys: { p256dh: base64url(subscriber.publicRaw), auth: base64url(subscriber.auth) } };
			expect((await client.post("/api/push", { subscription })).status).toBe(200);
			await routines.database.account(accountId, async (sql) => {
				await setPreviewsAllowed(sql, accountId, true);
				const { timeZone } = await preparationState(sql, accountId);
				const at = (ms: number) => new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(Date.now() + ms));
				await updatePreparationSettings(sql, accountId, { quietHours: { enabled: quiet, start: at(-60_000), end: at(3_600_000) } });
			});
			const routine = await create(client, bot.id, `${name} stock`, [{ kind: "schedule", cron: "0 11 * * *", timeZone: "UTC" }]);
			await harness.models.script({
				forBot: { [name]: [{ tool: "set_status", args: { status: "Starting" } }, { tool: "set_status", args: { status: "Still on it" }, delayMs: 6_000 }, `${name} finished the long job.`] },
				forText: { [`Routine "${name} stock" is running now`]: `${name}: the stock is low.` },
			});
			const socket = await chat(client, { botId: bot.id });
			socket.submit("Do the long job");
			await expect.poll(() => socket.now()?.running, { timeout: 10_000 }).toBe(true);
			await ownerPresence({ ...routines, push: VAPID }, accountId, false);
			now = Date.UTC(2026, 0, 5, 11, 0, 30);
			await fireDue(routines, accountId, bot.id);
			await expect.poll(ended(client, routine.id), { timeout: 20_000 }).toBe(1);
			await expect.poll(() => sent.filter((push) => push.includes(`${name} finished the long job.`)).length, { timeout: 30_000 }).toBe(1);
			expect(sent.filter((push) => push.includes(`${name}: the stock is low.`))).toHaveLength(quiet ? 0 : 1);
			expect(await unreadOf(client, bot.id)).toBe(2);
			socket.ws.close();
		}
	}, 120_000);

	it("marks and notifies of the answer to an owner who wrote while a routine ran in the chat, whatever the routine found", async () => {
		const subscriber = await pushSubscriber();
		const sent: string[] = [];
		setPushTransport((async (_to: RequestInfo | URL, init?: RequestInit) => {
			sent.push(JSON.stringify(await subscriber.decrypt(new Uint8Array(init!.body as Uint8Array))));
			return new Response(null, { status: 201 });
		}) as typeof fetch);
		const answerOf = (name: string) => `${name}: the plan is ready.`;
		const nothingNew = { tool: "my_routines", args: { action: "nothing_new" } };
		const waits = { tool: "set_status", args: { status: "Looking" }, delayMs: 5_000 };
		for (const [name, steps, marks] of [
			["Passing", [{ text: "PASS", delayMs: 5_000 }, answerOf("Passing")], 1],
			["Reporting", [{ text: "The price fell.", delayMs: 5_000 }, answerOf("Reporting")], 2],
			["Silent", [nothingNew, waits, answerOf("Silent")], 1],
			["Unasked", [nothingNew, waits, "PASS"], 0],
		] as const) {
			let now = Date.UTC(2026, 0, 5, 10, 58);
			setRoutineClock(() => now);
			const { client, bot, accountId } = await accountWithBot(front, name);
			await client.patch(`/api/bots/${bot.id}`, { notify: "finish" });
			const subscription = { endpoint: `https://push.example/send/${accountId}`, keys: { p256dh: base64url(subscriber.publicRaw), auth: base64url(subscriber.auth) } };
			expect((await client.post("/api/push", { subscription })).status).toBe(200);
			await routines.database.account(accountId, (sql) => setPreviewsAllowed(sql, accountId, true));
			const routine = await create(client, bot.id, `${name} check`, [{ kind: "schedule", cron: "0 11 * * *", timeZone: "UTC" }]);
			await harness.models.script({ forBot: { [name]: [...steps] } });
			const socket = await chat(client, { botId: bot.id });
			now = Date.UTC(2026, 0, 5, 11, 0, 30);
			await fireDue(routines, accountId, bot.id);
			await expect.poll(() => socket.now()?.running, { timeout: 10_000 }).toBe(true);
			await new Promise((resolve) => setTimeout(resolve, 1_500));
			if (marks > 0) socket.submit("Is the plan ready?");
			await expect.poll(ended(client, routine.id), { timeout: 20_000 }).toBe(1);
			if (marks > 0) await expect.poll(() => socket.messages(bot.id), { timeout: 20_000 }).toContain(`assistant: ${answerOf(name)}`);
			await ownerPresence({ ...routines, push: VAPID }, accountId, false);
			await expect.poll(() => unreadOf(client, bot.id), { timeout: 5_000 }).toBe(marks);
			await expect.poll(() => sent.filter((push) => push.includes(answerOf(name))).length, { timeout: 10_000 }).toBe(marks > 0 ? 1 : 0);
			await new Promise((resolve) => setTimeout(resolve, 1_000));
			expect(await unreadOf(client, bot.id)).toBe(marks);
			socket.ws.close();
		}
	}, 120_000);

	it("orders the events of a mark, so one that comes late is known to be older", async () => {
		const { client, bot, accountId } = await accountWithBot(front, "Order");
		const socket = await chat(client, { botId: bot.id });
		await notifyOwner(routines, accountId, bot.id, "finish", "One");
		const query = pg.Client.prototype.query as (...all: unknown[]) => unknown;
		let late = false;
		vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args: unknown[]) {
			const event = String((args[1] as unknown[] | undefined)?.[1]);
			if (late || !String(args[0]).startsWith("INSERT INTO account_events") || !/"kind": ?"bot",/.test(event)) return query.apply(this, args) as never;
			late = true;
			return new Promise((resolve) => setTimeout(resolve, 800)).then(() => query.apply(this, args)) as never;
		} as never);
		const clearing = client.post(`/api/bots/${bot.id}/unread`, { unread: false, seen: 1 });
		await expect.poll(() => late, { timeout: 5_000 }).toBe(true);
		await notifyOwner(routines, accountId, bot.id, "finish", "Two");
		await clearing;
		const marks = () =>
			(socket.events as { kind: string; unread?: number; unreadRev?: number; bot?: Bot }[]).flatMap((event) => {
				const { unread, unreadRev } = event.bot ?? event;
				return unread === undefined ? [] : [[event.kind, unread, unreadRev]];
			});
		await expect.poll(marks, { timeout: 5_000 }).toEqual([["bot-status", 1, 1], ["bot-status", 1, 3], ["bot", 0, 2]]);
		expect((await listOf(client)).bots.find(({ id }) => id === bot.id)).toMatchObject({ unread: 1, unreadRev: 3 });
		socket.ws.close();
	}, 60_000);

	it("goes on with a group's next member when the mark cannot be raised", async () => {
		await harness.models.script({ byBot: { Orla: "ok", Pim: "ok" } });
		const { client, bot } = await accountWithBot(front, "Orla");
		const second = (await (await client.post("/api/bots", { name: "Pim" })).json()) as Bot;
		const group = (await (await client.post("/api/groups", { name: "Plan", memberIds: [bot.id, second.id], leadId: bot.id })).json()) as Group;
		await harness.models.script({ forBot: { Orla: ["The plan is ready.\nHANDOFF: Pim"], Pim: ["The plan holds."] } });
		vi.spyOn(AccountState.prototype, "raiseUnread").mockRejectedValue(new Error("the database is away"));
		const socket = await chat(client, { groupId: group.id });
		socket.submit("Draft the plan");
		await expect.poll(() => JSON.stringify(socket.now()), { timeout: 20_000 }).toContain("The plan holds.");
		expect(await unreadOf(client, group.id)).toBe(0);
		socket.ws.close();
	}, 60_000);

	it("takes off only the marks a screen had seen, so a slow screen leaves a newer answer marked", async () => {
		await harness.models.script({ byBot: { Ines: "ok", Jory: "ok" } });
		const { client, bot, accountId } = await accountWithBot(front, "Ines");
		const second = (await (await client.post("/api/bots", { name: "Jory" })).json()) as Bot;
		const group = (await (await client.post("/api/groups", { name: "Trip", memberIds: [bot.id, second.id], leadId: bot.id })).json()) as Group;
		for (const [kind, id, path, body] of [["bots", bot.id, `/api/bots/${bot.id}/unread`, { unread: false }], ["groups", group.id, `/api/groups/${group.id}/read`, {}]] as const) {
			const raise = () => routines.database.account(accountId, (sql) => new AccountState(sql, accountId).raiseUnread(kind, id));
			await raise();
			await raise();
			expect((await (await client.post(path, { ...body, seen: 1 })).json()) as Bot | Group).toMatchObject({ id, unread: 1 });
			expect(await unreadOf(client, id)).toBe(1);
			await client.post(path, { ...body, seen: 5 });
			expect(await unreadOf(client, id)).toBe(0);
			await raise();
			await raise();
			await client.post(path, body);
			expect(await unreadOf(client, id)).toBe(0);
		}
	}, 60_000);

	it("marks a group for each member's answer, clears it when read, and refuses another account", async () => {
		await harness.models.script({ byBot: { Mara: "ok", Nils: "ok" } });
		const { client, bot } = await accountWithBot(front, "Mara");
		const second = (await (await client.post("/api/bots", { name: "Nils" })).json()) as Bot;
		const group = (await (await client.post("/api/groups", { name: "Launch", memberIds: [bot.id, second.id], leadId: bot.id })).json()) as Group;
		await harness.models.script({ forBot: { Mara: ["Draft is ready.\nHANDOFF: Nils"], Nils: ["The dates match."] } });
		const socket = await chat(client, { groupId: group.id });
		socket.submit("Draft the post");
		await expect.poll(() => unreadOf(client, group.id), { timeout: 30_000 }).toBe(2);
		await expect.poll(() => socket.events, { timeout: 10_000 }).toContainEqual(expect.objectContaining({ kind: "group", group: expect.objectContaining({ id: group.id, unread: 2 }) }));
		expect([await unreadOf(client, bot.id), await unreadOf(client, second.id)]).toEqual([0, 0]);
		const stranger = await accountWithBot(front, "Outsider");
		expect((await stranger.client.post(`/api/groups/${group.id}/read`, {})).status).toBe(404);
		expect(await unreadOf(client, group.id)).toBe(2);
		expect((await client.post(`/api/groups/${group.id}/read`, {})).status).toBe(200);
		expect(await unreadOf(client, group.id)).toBe(0);
		socket.ws.close();
	}, 90_000);
});
