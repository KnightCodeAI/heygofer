import { checkStuck, fireDue, notifyOwner, ownerPresence, STUCK_STOP_MS, type BotRoutinesConfig, type RunningBot } from "@heygofer/adapters";
import { AccountState } from "@heygofer/core/account";
import { base64url } from "@heygofer/core/auth";
import { setPreviewsAllowed, setPushTransport } from "@heygofer/core/inbox";
import { preparationState, updatePreparationSettings } from "@heygofer/core/nudges";
import { PageStore } from "@heygofer/core/pages";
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
	let held: (botId: string) => RunningBot | undefined;

	beforeAll(async () => {
		harness = await openApiHarness();
		const started = await harness.start({ idleMs: 30_000, push: VAPID });
		front = started.base;
		pool = new pg.Pool({ connectionString: harness.database.runtimeUrl, max: 4 });
		held = (botId) => started.api.runner.held(botId);
		routines = { pool, database: scopedDatabase(pool), runner: () => started.api.runner, jobs: started.composition.jobs };
	}, 180_000);

	afterEach(async () => {
		await harness.models.script({ finishDelayMs: 0 });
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
	const findTool = { tool: "tool_search", args: { query: "my_routines" } };
	const listening = async () => {
		const subscriber = await pushSubscriber();
		const sent: string[] = [];
		setPushTransport((async (_to: RequestInfo | URL, init?: RequestInit) => {
			sent.push(JSON.stringify(await subscriber.decrypt(new Uint8Array(init!.body as Uint8Array))));
			return new Response(null, { status: 201 });
		}) as typeof fetch);
		const subscribe = async (client: Browser, accountId: string, botId: string, quietHours: boolean) => {
			await client.patch(`/api/bots/${botId}`, { notify: "finish" });
			const subscription = { endpoint: `https://push.example/send/${accountId}`, keys: { p256dh: base64url(subscriber.publicRaw), auth: base64url(subscriber.auth) } };
			expect((await client.post("/api/push", { subscription })).status).toBe(200);
			await routines.database.account(accountId, async (sql) => {
				await setPreviewsAllowed(sql, accountId, true);
				const { timeZone } = await preparationState(sql, accountId);
				const at = (ms: number) => new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(Date.now() + ms));
				await updatePreparationSettings(sql, accountId, { quietHours: { enabled: quietHours, start: at(-60_000), end: at(3_600_000) } });
			});
		};
		return { subscribe, pushed: (text: string) => sent.filter((push) => push.includes(text)).length };
	};
	const checked = async (answer: string) =>
		((await (await fetch(`${harness.models.url.replace(/\/v1$/, "")}/__finish`)).json()) as { checks: { input: string }[] }).checks.filter(({ input }) => input.includes(answer)).length;
	const unsettled = async (botId: string) => (await harness.database.query<{ value: string }>("SELECT value FROM bot_meta WHERE bot_id = $1 AND key = 'routine_input'", [botId])).rows[0]?.value;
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
		await expect.poll(() => elsewhere.events, { timeout: 10_000 }).toContainEqual({ kind: "bot-status", botId: bot.id, unread: 0, unreadRev: 3 });
		expect(elsewhere.events).not.toContainEqual(expect.objectContaining({ kind: "bot" }));
		socket.ws.close();
		elsewhere.ws.close();
	}, 90_000);

	it("marks an answer as soon as it is shown, not after the check of it, so a chat read or cleared meanwhile stays clean", async () => {
		const { client, bot } = await accountWithBot(front, "Prompt");
		await harness.models.script({ finishDelayMs: 4_000, forBot: { Prompt: ["The price is 40."] } });
		const socket = await chat(client, { botId: bot.id });
		socket.submit("Look up the price");
		await expect.poll(() => socket.now()?.running === false && socket.messages(bot.id).includes("assistant: The price is 40."), { timeout: 20_000 }).toBe(true);
		await expect.poll(() => unreadOf(client, bot.id), { timeout: 2_000 }).toBe(1);
		await expect.poll(() => checked("The price is 40."), { timeout: 2_000 }).toBe(1);
		expect((await client.post(`/api/bots/${bot.id}/clear`, {})).ok).toBe(true);
		expect(await unreadOf(client, bot.id)).toBe(0);
		await new Promise((resolve) => setTimeout(resolve, 5_500));
		expect(await unreadOf(client, bot.id)).toBe(0);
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
		await expect.poll(async () => (await listOf(client)).bots.find(({ id }) => id === bot.id)?.status, { timeout: 10_000 }).toBe("idle");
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
		const { pushed, subscribe } = await listening();
		for (const [name, quiet] of [["Teller", false], ["Hush", true]] as const) {
			let now = Date.UTC(2026, 0, 5, 10, 58);
			setRoutineClock(() => now);
			const { client, bot, accountId } = await accountWithBot(front, name);
			await subscribe(client, accountId, bot.id, quiet);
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
			await expect.poll(() => pushed(`${name} finished the long job.`), { timeout: 30_000 }).toBe(1);
			expect(pushed(`${name}: the stock is low.`)).toBe(quiet ? 0 : 1);
			expect(await unreadOf(client, bot.id)).toBe(2);
			socket.ws.close();
		}
	}, 120_000);

	it("marks and notifies of the answer to an owner who wrote while a routine ran in the chat, whatever the routine found", async () => {
		const { pushed, subscribe } = await listening();
		const answerOf = (name: string) => `${name}: the plan is ready.`;
		const nothingNew = [findTool, { tool: "my_routines", args: { action: "nothing_new" } }];
		const waits = { tool: "set_status", args: { status: "Looking" }, delayMs: 5_000 };
		for (const [name, steps, marks] of [
			["Passing", [{ text: "PASS", delayMs: 5_000 }, answerOf("Passing")], 1],
			["Reporting", [{ text: "The price fell.", delayMs: 5_000 }, answerOf("Reporting")], 2],
			["Joined", [waits, answerOf("Joined")], 1],
			["Silent", [...nothingNew, waits, answerOf("Silent")], 1],
			["Unasked", [...nothingNew, waits, "PASS"], 0],
		] as const) {
			let now = Date.UTC(2026, 0, 5, 10, 58);
			setRoutineClock(() => now);
			const { client, bot, accountId } = await accountWithBot(front, name);
			await subscribe(client, accountId, bot.id, true);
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
			await expect.poll(() => pushed(answerOf(name)), { timeout: 10_000 }).toBe(marks > 0 ? 1 : 0);
			await new Promise((resolve) => setTimeout(resolve, 1_000));
			expect(await unreadOf(client, bot.id)).toBe(marks);
			expect(pushed(answerOf(name))).toBe(marks > 0 ? 1 : 0);
			socket.ws.close();
		}
	}, 120_000);

	it("keeps the chat's answer and the report of a routine beside it apart when the routine ends last", async () => {
		const { subscribe } = await listening();
		const told: unknown[][] = [];
		const query = pg.Client.prototype.query as (...all: unknown[]) => unknown;
		vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args: unknown[]) {
			if (String(args[0]).startsWith("INSERT INTO held_pushes")) told.push(args[1] as unknown[]);
			return query.apply(this, args) as never;
		} as never);
		const nothingNew = { tool: "my_routines", args: { action: "nothing_new" } };
		for (const [name, found, quiet] of [["Later", "report", false], ["Night", "report", true], ["Nothing", "nothing", false]] as const) {
			let now = Date.UTC(2026, 0, 5, 10, 58);
			setRoutineClock(() => now);
			const { client, bot, accountId } = await accountWithBot(front, name);
			await subscribe(client, accountId, bot.id, quiet);
			const routine = await create(client, bot.id, `${name} stock`, [{ kind: "schedule", cron: "0 11 * * *", timeZone: "UTC" }]);
			const report = `${name}: the stock is low.`;
			await harness.models.script({
				forBot: { [name]: [{ text: `${name}: it is four.`, delayMs: 3_000 }, ...(found === "nothing" ? [nothingNew, report] : [])] },
				forText: { [`Routine "${name} stock" is running now`]: found === "nothing" ? { ...findTool, delayMs: 8_000 } : { text: report, delayMs: 8_000 } },
			});
			const socket = await chat(client, { botId: bot.id });
			socket.submit("What is two plus two?");
			await expect.poll(() => socket.now()?.running, { timeout: 10_000 }).toBe(true);
			now = Date.UTC(2026, 0, 5, 11, 0, 30);
			await ownerPresence({ ...routines, push: VAPID }, accountId, false);
			await fireDue(routines, accountId, bot.id);
			await expect.poll(() => socket.messages(bot.id), { timeout: 15_000 }).toContain(`assistant: ${name}: it is four.`);
			await expect.poll(() => unreadOf(client, bot.id), { timeout: 2_000 }).toBe(1);
			expect(await ended(client, routine.id)()).toBe(0);
			await expect.poll(ended(client, routine.id), { timeout: 20_000 }).toBe(1);
			const pushes = () => told.flatMap(([account, , text, , , kind, topic]) => (account === accountId ? [[text, kind, topic]] : [])).sort();
			const answered = [`${name}: it is four.`, "finish", "replies"];
			const reported = found === "report" && !quiet ? [[report, "finish", "routines"]] : [];
			await expect.poll(pushes, { timeout: 10_000 }).toEqual([answered, ...reported]);
			await new Promise((resolve) => setTimeout(resolve, 1_500));
			expect(pushes()).toEqual([answered, ...reported]);
			expect(await unreadOf(client, bot.id)).toBe(found === "nothing" ? 1 : 2);
			socket.ws.close();
		}
	}, 120_000);

	it("marks and notifies once of an answer the owner asked for before the routine just ended was settled", async () => {
		const { pushed, subscribe } = await listening();
		const { client, bot, accountId } = await accountWithBot(front, "Speedy");
		await subscribe(client, accountId, bot.id, false);
		const routine = await create(client, bot.id, "Speedy check");
		await harness.models.script({ finishDelayMs: 8_000, forBot: { Speedy: ["The price is 40.", "The price fell.", "The plan is ready."] } });
		const socket = await chat(client, { botId: bot.id });
		const shows = (text: string) => expect.poll(() => JSON.stringify(socket.now()), { timeout: 20_000, interval: 20 }).toContain(text);
		const before = await checked("The price is 40.");
		socket.submit("Look up the price");
		await shows("The price is 40.");
		await expect.poll(() => checked("The price is 40."), { timeout: 5_000 }).toBe(before + 1);
		await ownerPresence({ ...routines, push: VAPID }, accountId, false);
		await client.post(`/api/routines/${routine.id}/test`, {});
		await shows("The price fell.");
		expect(await unsettled(bot.id)).toContain(routine.id);
		socket.submit("Is the plan ready?");
		await shows("The plan is ready.");
		expect(await unsettled(bot.id)).toContain(routine.id);
		await expect.poll(() => pushed("The plan is ready."), { timeout: 30_000 }).toBe(1);
		await new Promise((resolve) => setTimeout(resolve, 2_000));
		expect(["The price is 40.", "The price fell.", "The plan is ready."].map(pushed)).toEqual([1, 1, 1]);
		expect(await unreadOf(client, bot.id)).toBe(3);
		socket.ws.close();
	}, 90_000);

	it("marks and notifies of the answer only when the model was busy for a moment in the middle of the turn", async () => {
		const { pushed, subscribe } = await listening();
		const { client, bot, accountId } = await accountWithBot(front, "Retrier");
		await subscribe(client, accountId, bot.id, false);
		await harness.models.script({
			forBot: { Retrier: [{ tool: "set_status", args: { status: "Looking" }, say: "Let me look." }, { error: "Overloaded", status: 529 }, "The plan is ready."] },
		});
		const socket = await chat(client, { botId: bot.id });
		socket.submit("Is the plan ready?");
		await expect.poll(() => JSON.stringify(socket.now()), { timeout: 20_000 }).toContain("Let me look.");
		await ownerPresence({ ...routines, push: VAPID }, accountId, false);
		await expect.poll(() => pushed("The plan is ready."), { timeout: 30_000 }).toBe(1);
		expect(pushed("Let me look.")).toBe(0);
		expect(await unreadOf(client, bot.id)).toBe(1);
		socket.ws.close();
	}, 60_000);

	it("counts no step of the owner's turn that began as a routine ended, when that turn waits for the model or is stopped", async () => {
		const { pushed, subscribe } = await listening();
		const step = { tool: "set_status", args: { status: "Looking" }, say: "Let me look." };
		for (const [name, steps, answers] of [
			["Patient", [step, { error: "Overloaded", status: 529 }, "Patient: the plan is ready."], 1],
			["Halter", [step, { text: "finally", delayMs: 60_000 }], 0],
		] as const) {
			const { client, bot, accountId } = await accountWithBot(front, name);
			await subscribe(client, accountId, bot.id, false);
			const routine = await create(client, bot.id, `${name} check`);
			await harness.models.script({ forBot: { [name]: [{ text: `${name}: the price fell.`, delayMs: 4_000 }, ...steps] } });
			const socket = await chat(client, { botId: bot.id });
			await client.post(`/api/routines/${routine.id}/test`, {});
			await expect.poll(() => socket.now()?.running, { timeout: 10_000 }).toBe(true);
			await ownerPresence({ ...routines, push: VAPID }, accountId, false);
			await new Promise((resolve) => setTimeout(resolve, 1_000));
			socket.submit("Is the plan ready?");
			await expect.poll(() => JSON.stringify(socket.now()), { timeout: 20_000 }).toContain("Let me look.");
			if (answers === 0) {
				await new Promise((resolve) => setTimeout(resolve, 1_000));
				socket.send({ type: "stop", botId: bot.id });
			}
			await expect.poll(() => unsettled(bot.id), { timeout: 20_000 }).toBe("");
			await expect.poll(() => pushed(`${name}: the price fell.`), { timeout: 10_000 }).toBe(1);
			await expect.poll(() => unreadOf(client, bot.id), { timeout: 15_000 }).toBe(1 + answers);
			await new Promise((resolve) => setTimeout(resolve, 1_500));
			expect(await unreadOf(client, bot.id)).toBe(1 + answers);
			expect([pushed("Let me look."), pushed(`${name}: the plan is ready.`)]).toEqual([0, answers]);
			socket.ws.close();
		}
	}, 90_000);

	it("marks an answer that is only a picture, and tells a report and an answer with the same words apart", async () => {
		const { client, bot } = await accountWithBot(front, "Drawer");
		await harness.models.script({ forBot: { Drawer: ["![](https://example.com/chart.png)"] } });
		const socket = await chat(client, { botId: bot.id });
		socket.submit("Draw it");
		await expect.poll(() => unreadOf(client, bot.id), { timeout: 20_000 }).toBe(1);
		const routine = await create(client, bot.id, "Drawer check");
		await harness.models.script({ forBot: { Drawer: [{ text: "Done.", delayMs: 3_000 }, "Done."] } });
		await client.post(`/api/routines/${routine.id}/test`, {});
		await expect.poll(() => socket.now()?.running, { timeout: 10_000 }).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		socket.submit("Are you done?");
		await expect.poll(() => unreadOf(client, bot.id), { timeout: 20_000 }).toBe(3);
		socket.ws.close();
	}, 60_000);

	it("settles a routine whose run cannot be searched for the owner's words", async () => {
		const { client, bot } = await accountWithBot(front, "Settler");
		const routine = await create(client, bot.id, "Settler check");
		const socket = await chat(client, { botId: bot.id });
		const { harness: running } = held(bot.id)!;
		const root = running.root.bind(running);
		vi.spyOn(running, "root").mockImplementation(async (...args) => {
			const chatNow = await root(...args);
			const entries = chatNow.entries.bind(chatNow);
			vi.spyOn(chatNow, "entries").mockImplementation((query, ...rest) => (query.minEntryId === undefined ? entries(query, ...rest) : Promise.reject(new Error("the store is away"))));
			return chatNow;
		});
		await harness.models.script({ forBot: { Settler: ["The price fell to 40."] } });
		await client.post(`/api/routines/${routine.id}/test`, {});
		await expect.poll(ended(client, routine.id), { timeout: 20_000 }).toBe(1);
		await expect.poll(() => unreadOf(client, bot.id), { timeout: 5_000 }).toBe(1);
		await expect.poll(() => unsettled(bot.id), { timeout: 5_000 }).toBe("");
		socket.ws.close();
	}, 60_000);

	it("marks a routine's report before the pages that show it are brought up to date", async () => {
		const { client, bot } = await accountWithBot(front, "Paged");
		const routine = await create(client, bot.id, "Paged check");
		let refreshing = false;
		vi.spyOn(PageStore.prototype, "list").mockImplementation(async () => {
			refreshing = true;
			await new Promise((resolve) => setTimeout(resolve, 3_000));
			return [];
		});
		await harness.models.script({ forBot: { Paged: ["The price fell to 40."] } });
		await client.post(`/api/routines/${routine.id}/test`, {});
		await expect.poll(() => refreshing, { timeout: 20_000 }).toBe(true);
		expect(await unreadOf(client, bot.id)).toBe(1);
		await expect.poll(ended(client, routine.id), { timeout: 10_000 }).toBe(1);
	}, 60_000);

	it("counts a run stopped for making no progress once: its notice, not the words it had begun with", async () => {
		const { client, bot, accountId } = await accountWithBot(front, "Halted");
		await harness.models.script({ forBot: { Halted: [{ tool: "set_status", args: { status: "Looking" }, say: "I am on it." }, { text: "finally", delayMs: 60_000 }] } });
		const socket = await chat(client, { botId: bot.id });
		socket.submit("Look it up");
		await expect.poll(() => JSON.stringify(socket.now()), { timeout: 20_000 }).toContain("I am on it.");
		await new Promise((resolve) => setTimeout(resolve, 1_500));
		await checkStuck(routines, accountId, bot.id, Date.now() + STUCK_STOP_MS + 60_000);
		await expect.poll(() => socket.now()?.running, { timeout: 15_000 }).toBe(false);
		await new Promise((resolve) => setTimeout(resolve, 2_000));
		expect(await unreadOf(client, bot.id)).toBe(1);
		await harness.models.script({ forBot: { Halted: ["Here it is."] } });
		socket.submit("Carry on");
		await expect.poll(() => unreadOf(client, bot.id), { timeout: 20_000 }).toBe(2);
		socket.ws.close();
	}, 60_000);

	it("leaves the number of an archived bot as it is", async () => {
		const { client, bot, accountId } = await accountWithBot(front, "Shelved");
		const raise = () => routines.database.account(accountId, (sql) => new AccountState(sql, accountId).raiseUnread("bots", bot.id));
		expect(await raise()).toMatchObject({ unread: 1 });
		await client.post(`/api/bots/${bot.id}/archive`, {});
		expect(await raise()).toBeUndefined();
		await client.post(`/api/bots/${bot.id}/restore`, {});
		expect(await unreadOf(client, bot.id)).toBe(1);
	}, 60_000);

	it("keeps an answer that comes at the same moment as the owner's Mark unread", async () => {
		const { client, bot, accountId } = await accountWithBot(front, "Shelf");
		await routines.database.account(accountId, (sql) => new AccountState(sql, accountId).raiseUnread("bots", bot.id));
		let marking: Promise<Response> | undefined;
		await routines.database.account(accountId, async (sql) => {
			await new AccountState(sql, accountId).raiseUnread("bots", bot.id);
			marking = client.post(`/api/bots/${bot.id}/unread`, { unread: true });
			await new Promise((resolve) => setTimeout(resolve, 1_500));
		});
		expect((await marking!).status).toBe(200);
		expect(await unreadOf(client, bot.id)).toBe(2);
	}, 60_000);

	it("orders the events of a mark, so one that comes late is known to be older", async () => {
		const { client, bot, accountId } = await accountWithBot(front, "Order");
		const socket = await chat(client, { botId: bot.id });
		await notifyOwner(routines, accountId, bot.id, "finish", "One");
		const query = pg.Client.prototype.query as (...all: unknown[]) => unknown;
		let late = false;
		vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args: unknown[]) {
			const event = String((args[1] as unknown[] | undefined)?.[1]);
			if (late || !String(args[0]).startsWith("INSERT INTO account_events") || !/"unread": ?0,/.test(event)) return query.apply(this, args) as never;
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
		await expect.poll(marks, { timeout: 5_000 }).toEqual([["bot-status", 1, 1], ["bot-status", 1, 3], ["bot-status", 0, 2]]);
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
