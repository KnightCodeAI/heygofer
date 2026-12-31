import type { ActionRecord, WriteAdapter } from "@heygofer/core/actions";
import { type BotRoutinesConfig, fireRoutine } from "@heygofer/adapters";
import { noteAnswered, noteSpokeUp, ownersChat } from "@heygofer/core/channels";
import { hostEntries } from "@heygofer/core/threads";
import { scopedDatabase } from "@heygofer/db";
import { testServerUrl } from "@heygofer/db/testing";
import type { Approval, Routine, Run } from "@heygofer/protocol";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accountWithBot, type ApiHarness, type Browser, openApiHarness, socketTicket, uiSocket } from "./support/api-harness.ts";
import { startTelegram, TELEGRAM_TEST_SECRET, TELEGRAM_TEST_TOKEN } from "./support/telegram-emulator.ts";

const noGrant = { actions: [], targets: [], limits: {} };
const asks = { tool: "send_email", args: { to: "dana@example.com", subject: "Hi", body: "hello" } };

describe.skipIf(!testServerUrl)("a routine's results in the owner's chat app", () => {
	let harness: ApiHarness;
	let telegram: Awaited<ReturnType<typeof startTelegram>>;
	let front = "";
	let pool: pg.Pool;
	let routines: BotRoutinesConfig;
	let failing: Server;
	let chats = 9100;
	const mailed: string[] = [];

	beforeAll(async () => {
		harness = await openApiHarness();
		telegram = await startTelegram();
		const mail: WriteAdapter = { id: "email.send", kind: "neither", send: async (action: ActionRecord) => (action.intent.args as { to: string }).to.startsWith("refused@") ? { ok: false, error: "that mailbox does not exist", retryable: false } : (mailed.push((action.intent.args as { to: string }).to), { ok: true }) };
		const channels = { telegram: { token: TELEGRAM_TEST_TOKEN, webhookSecret: TELEGRAM_TEST_SECRET, apiUrl: telegram.url }, slack: {} };
		const started = await harness.start({ idleMs: 30_000, channels, adapters: new Map([["email.send", mail]]) });
		front = started.base;
		pool = new pg.Pool({ connectionString: harness.database.runtimeUrl, max: 4 });
		routines = { pool, database: scopedDatabase(pool), runner: () => started.api.runner, jobs: started.composition.jobs };
		failing = createServer((_request, response) => response.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "401 Unauthorized: invalid api key" } })));
		await new Promise<void>((resolve) => failing.listen(0, "127.0.0.1", resolve));
	}, 180_000);

	afterAll(async () => {
		failing?.close();
		await pool?.end();
		await telegram?.close();
		await harness?.close();
	});

	const sent = async (chat: number) =>
		((await (await fetch(`${telegram.url}/test/sent`)).json()) as { chat_id: string | number; text: string; reply_markup?: { inline_keyboard: { text: string }[][] } }[]).flatMap((message) => (String(message.chat_id) === String(chat) ? [{ ...message, text: message.text.replace(/<\/?b>/g, "") }] : []));
	const texts = async (chat: number) => (await sent(chat)).map((message) => message.text);
	const write = async (chat: number, text: string, base = front) =>
		expect(
			(
				await fetch(`${base}/hooks/telegram`, {
					method: "POST",
					headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": TELEGRAM_TEST_SECRET },
					body: JSON.stringify({ update_id: 1, message: { message_id: Math.floor(Math.random() * 1e6), chat: { id: chat, type: "private" }, from: { id: chat }, text } }),
				})
			).status,
		).toBe(200);
	const script = (bot: string, replies: (string | { tool: string; args: Record<string, unknown>; delayMs?: number } | { text: string; delayMs: number })[]) => harness.models.script({ forBot: { [bot]: replies } });
	const owner = async (name: string, others: string[] = [], base = front) => {
		const made = await accountWithBot(base, name);
		for (const other of others) await made.client.post("/api/bots", { name: other });
		return made;
	};
	const linked = async (client: Browser, base = front) => {
		const chat = chats++;
		const { code } = (await (await client.post("/api/channels/telegram/code", {})).json()) as { code: string };
		await write(chat, code, base);
		expect((await texts(chat)).at(-1)).toMatch(/^Linked/);
		return chat;
	};
	const routineOf = async (client: Browser, botId: string, name: string) =>
		(await (await client.post("/api/routines", { botId, active: true, name, prompt: "Do it.", triggers: [], grant: noGrant })).json()) as Routine;
	const run = (accountId: string, routine: Routine, config = routines) => fireRoutine(config, accountId, routine, { firedAt: Date.now(), title: "Ran", startedBy: "routine", lateMs: 0 });
	const ended = (client: Browser, routine: Routine, count: number) =>
		expect.poll(async () => ((await (await client.post("/api/runs", { routineId: routine.id })).json()) as { runs: Run[] }).runs.filter((one) => one.endedAt).length, { timeout: 30_000 }).toBe(count);
	const events = async (accountId: string, botId: string) =>
		(await scopedDatabase(pool).account(accountId, (sql) => hostEntries(sql, botId))).flatMap((entry) => (entry.kind === "event" ? [entry.text] : []));

	it("sends a routine's report to the direct chat the owner wrote from last, under the bot's name, and their next words go to that bot", async () => {
		const { client, bot, accountId } = await owner("Cleo", ["Ada"]);
		const older = await linked(client);
		const newer = await linked(client);
		await write(older, "/status");
		await expect.poll(async () => (await texts(older)).length, { timeout: 20_000 }).toBe(2);
		await harness.database.query("INSERT INTO channel_links (channel, external_chat, account_id, mode, created_at, last_heard_at) VALUES ('telegram', '-91', $1, 'listen', 1, $2)", [accountId, Date.now() + 60_000]);
		await harness.database.query("UPDATE channel_links SET last_routed_at = 1 WHERE account_id = $1", [accountId]);
		const routine = await routineOf(client, bot.id, "Price watch");
		await script("Cleo", ["The flight is $412 now."]);
		await run(accountId, routine);
		await expect.poll(async () => (await texts(older)).at(-1), { timeout: 30_000 }).toBe("Cleo: The flight is $412 now.");
		await ended(client, routine, 1);
		expect([(await texts(older)).length, (await texts(newer)).length, (await texts(-91)).length]).toEqual([3, 1, 0]);
		await expect.poll(async () => (await harness.database.query("SELECT last_bot_id FROM channel_links WHERE external_chat = $1", [String(older)])).rows, { timeout: 10_000 }).toEqual([{ last_bot_id: bot.id }]);
	}, 90_000);

	it("sends nothing for a quiet run, a Test run, or once the owner turned it off", async () => {
		const { client, bot, accountId } = await owner("Hush");
		const chat = await linked(client);
		const routine = await routineOf(client, bot.id, "Quiet watch");
		await script("Hush", ["PASS"]);
		await run(accountId, routine);
		await ended(client, routine, 1);
		await script("Hush", ["This is the test's report."]);
		expect((await client.post(`/api/routines/${routine.id}/test`, {})).status).toBe(200);
		await ended(client, routine, 2);
		expect(((await (await client.patch("/api/account", { routinesInChat: false })).json()) as { routinesInChat?: boolean }).routinesInChat).toBe(false);
		await script("Hush", ["The price fell."]);
		await run(accountId, routine);
		await ended(client, routine, 3);
		await client.patch("/api/account", { routinesInChat: true });
		await script("Hush", ["The price rose."]);
		await run(accountId, routine);
		await expect.poll(async () => (await texts(chat)).slice(1), { timeout: 30_000 }).toEqual(["The price rose."]);
	}, 90_000);

	it("sends the report of a routine that ran beside the chat, and answers the owner's own message as before", async () => {
		const { client, bot, accountId } = await owner("Sidekick");
		const chat = await linked(client);
		const routine = await routineOf(client, bot.id, "Side watch");
		await script("Sidekick", [{ tool: "set_status", args: { status: "Working" } }, { text: "Finished the long job.", delayMs: 6_000 }]);
		await harness.models.script({ forText: { 'Routine "Side watch" is running now': "The parcel is here." } });
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
		await write(chat, "Do the long job");
		await expect.poll(() => socket.view(bot.id)?.running, { timeout: 10_000 }).toBe(true);
		await run(accountId, routine);
		await expect.poll(async () => (await texts(chat)).filter((text) => text !== "Working").slice(1), { timeout: 30_000 }).toEqual(["The parcel is here.", "Finished the long job."]);
		socket.ws.close();
	}, 90_000);

	it("keeps an answer to what the owner wrote there during a routine's turn from the report, the next routine and the bot it hands to", async () => {
		const { client, bot, accountId } = await owner("Inboxer");
		const reader = (await (await client.post("/api/bots", { name: "Reader" })).json()) as { id: string };
		const chat = await linked(client);
		const made = async (name: string, chain: object) =>
			(await (await client.post("/api/routines", { botId: bot.id, active: true, name, prompt: "Do it.", triggers: [], grant: noGrant, chain })).json()) as Routine;
		const routine = await made("Mail watch", { handTo: { botId: reader.id } });
		const next = await made("After mail", { after: [routine.id] });
		const runs = async (one: Routine) => ((await (await client.post("/api/runs", { routineId: one.id })).json()) as { runs: Run[] }).runs;
		const report = async () => (await harness.database.query<{ report: string | null }>("SELECT report FROM routine_runs WHERE routine_id = $1 ORDER BY fired_at", [routine.id])).rows.map((row) => row.report);
		const handed = async () => (await harness.database.query("SELECT 1 FROM bot_requests WHERE bot_id = $1", [reader.id])).rowCount;
		const working = async () => (await harness.database.query("SELECT value FROM bot_meta WHERE bot_id = $1 AND key = 'status'", [bot.id])).rows[0]?.value;
		await script("Inboxer", [{ tool: "set_status", args: { status: "Reading the inbox" }, delayMs: 4_000 }, "A dentist appointment at 3."]);
		await run(accountId, routine);
		await expect.poll(working, { timeout: 15_000 }).toBe("working");
		await write(chat, "What is on at 3?");
		await ended(client, routine, 1);
		await expect.poll(async () => (await texts(chat)).filter((text) => text.includes("dentist")), { timeout: 20_000 }).toEqual([expect.stringMatching(/^(Inboxer: )?A dentist appointment at 3\.$/)]);
		expect([await report(), await handed(), await runs(next)]).toEqual([[null], 0, []]);
	}, 90_000);

	it("says there what a routine could not send, in the chat and beside it, and not that all is quiet", async () => {
		const { client, bot, accountId } = await owner("Postie");
		await client.patch(`/api/bots/${bot.id}`, { approvals: "never" });
		const chat = await linked(client);
		const routine = (await (await client.post("/api/routines", { botId: bot.id, active: true, name: "Morning mail", prompt: "Mail the team.", triggers: [], grant: { ...noGrant, actions: ["email.send"] } })).json()) as Routine;
		const refused = { tool: "send_email", args: { to: "refused@example.com", subject: "Hi", body: "Report" } };
		const notice = 'Routine "Morning mail" could not do everything. Email refused@example.com: Hi: that mailbox does not exist';
		await script("Postie", [refused, "PASS"]);
		await run(accountId, routine);
		await expect.poll(async () => (await texts(chat)).slice(1), { timeout: 30_000 }).toEqual([notice]);
		await ended(client, routine, 1);
		await script("Postie", [{ tool: "set_status", args: { status: "Working" } }, { text: "Finished the long job.", delayMs: 8_000 }]);
		await harness.models.script({ forText: { 'Routine "Morning mail" is running now': refused, '"Morning mail" is running now': "PASS" } });
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
		await write(chat, "Do the long job");
		await expect.poll(() => socket.view(bot.id)?.running, { timeout: 10_000 }).toBe(true);
		await run(accountId, routine);
		await expect.poll(async () => (await texts(chat)).filter((text) => text !== "Working").slice(2), { timeout: 30_000 }).toEqual([notice, "Finished the long job."]);
		socket.ws.close();
	}, 90_000);

	it("asks there for the yes a routine needs, takes it with the bot's name, and sends what the bot says after it", async () => {
		const { client, bot, accountId } = await owner("Mia", ["Noor"]);
		const chat = await linked(client);
		const routine = await routineOf(client, bot.id, "Weekly mail");
		await script("Mia", [asks, "", "The mail to Dana is out."]);
		await run(accountId, routine);
		await expect.poll(async () => (await sent(chat)).length, { timeout: 30_000 }).toBe(2);
		const [, notice] = await sent(chat);
		expect(notice!.text).toMatch(/^Mia: Email dana@example\.com[\s\S]*\nReply "Mia, yes" or "Mia, no" here, or answer in HeyGofer: /);
		expect(notice!.reply_markup?.inline_keyboard.flat().map((button) => button.text)).toEqual(["Mia, Yes", "Mia, No"]);
		await ended(client, routine, 1);
		await write(chat, "Mia, yes");
		await expect.poll(async () => (await texts(chat)).slice(2), { timeout: 30_000 }).toEqual([expect.stringMatching(/^Mia: Allowed: /), "Mia: The mail to Dana is out."]);
		expect(mailed).toEqual(["dana@example.com"]);
		await expect.poll(async () => (await harness.database.query("SELECT 1 FROM channel_replies WHERE bot_id = $1", [bot.id])).rowCount, { timeout: 10_000 }).toBe(0);
	}, 90_000);

	it("lets the chat go when the owner declines a routine's card in the app", async () => {
		const { client, bot, accountId } = await owner("Decliner");
		const chat = await linked(client);
		await script("Decliner", [asks, ""]);
		await run(accountId, await routineOf(client, bot.id, "Weekly mail"));
		await expect.poll(async () => (await texts(chat)).at(-1), { timeout: 30_000 }).toMatch(/\nReply yes or no here, or answer in HeyGofer: /);
		const rows = async () => (await harness.database.query("SELECT 1 FROM channel_replies WHERE bot_id = $1", [bot.id])).rowCount;
		expect(await rows()).toBe(1);
		const [approval] = ((await (await client.post("/api/approvals", { botId: bot.id })).json()) as { approvals: Approval[] }).approvals;
		expect((await client.post(`/api/approvals/${approval!.id}`, { decision: "deny" })).status).toBe(200);
		expect(await rows()).toBe(0);
	}, 60_000);

	it("holds a report back until quiet hours end, and says once in the app when one did not arrive", async () => {
		const { client, bot, accountId } = await owner("Nightly");
		const chat = await linked(client);
		const routine = await routineOf(client, bot.id, "Night watch");
		const clock = (offset: number) => new Date(Date.now() + offset).toISOString().slice(11, 16);
		await client.patch("/api/settings/preparation", { quietHours: { enabled: true, start: clock(-3_600_000), end: clock(3_600_000) } });
		await script("Nightly", ["The river rose."]);
		await run(accountId, routine);
		const jobs = async () => (await harness.database.query<{ text: string; later: boolean }>("SELECT payload->'reply'->>'text' AS text, run_at > now() + interval '50 minutes' AS later FROM graphile_worker._private_jobs WHERE payload->>'botId' = $1 AND payload->'reply' IS NOT NULL", [bot.id])).rows;
		await expect.poll(jobs, { timeout: 30_000 }).toEqual([{ text: "The river rose.", later: true }]);
		expect(await texts(chat)).toHaveLength(1);
		await client.patch("/api/settings/preparation", { quietHours: { enabled: false, start: "22:00", end: "07:00" } });
		await fetch(`${telegram.url}/test/refuse`, { method: "POST", body: JSON.stringify([403]) });
		await script("Nightly", ["The river fell."]);
		await run(accountId, routine);
		const missed = async () => (await events(accountId, bot.id)).filter((text) => text.includes("did not reach"));
		await expect.poll(missed, { timeout: 30_000 }).toEqual(["An answer did not reach Telegram: Telegram answered 403. It is only here."]);
		expect(await texts(chat)).toHaveLength(1);
	}, 90_000);

	it("tells the chat that a routine is paused after three failures", async () => {
		const broken = await harness.start({ idleMs: 30_000, modelUrl: `http://127.0.0.1:${(failing.address() as AddressInfo).port}/v1`, channels: { telegram: { token: TELEGRAM_TEST_TOKEN, webhookSecret: TELEGRAM_TEST_SECRET, apiUrl: telegram.url }, slack: {} } });
		const { client, bot, accountId } = await owner("Faulty", [], broken.base);
		const chat = await linked(client, broken.base);
		const routine = await routineOf(client, bot.id, "Digest");
		for (const count of [1, 2, 3]) {
			await run(accountId, routine, { ...routines, runner: () => broken.api.runner, jobs: broken.composition.jobs });
			await ended(client, routine, count);
		}
		await expect.poll(async () => (await texts(chat)).slice(1), { timeout: 20_000 }).toEqual(['Routine "Digest" is paused after 3 failures.']);
	}, 90_000);

	it("tells the chat that a routine is paused after three failures beside it, once", async () => {
		const { client, bot, accountId } = await owner("Sidefault");
		const chat = await linked(client);
		const routine = await routineOf(client, bot.id, "Side digest");
		await script("Sidefault", [{ tool: "set_status", args: { status: "Working" } }, { text: "Finished the long job.", delayMs: 15_000 }]);
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
		await write(chat, "Do the long job");
		await expect.poll(() => socket.view(bot.id)?.running, { timeout: 10_000 }).toBe(true);
		for (const count of [1, 2, 3]) {
			await harness.models.script({ forText: { 'Routine "Side digest" is running now': { error: "401 Unauthorized: invalid api key", status: 401 } } });
			await run(accountId, routine);
			await ended(client, routine, count);
			await expect.poll(async () => (await harness.database.query("SELECT 1 FROM bot_meta WHERE bot_id = $1 AND key = 'alongside_routine' AND value <> ''", [bot.id])).rowCount, { timeout: 10_000 }).toBe(0);
		}
		await expect.poll(async () => (await texts(chat)).filter((text) => text !== "Working").slice(1), { timeout: 30_000 }).toEqual(['Routine "Side digest" is paused after 3 failures.', "Finished the long job."]);
		socket.ws.close();
	}, 90_000);

	it("picks a chat of that bot or of no single bot, WhatsApp only within a day of the owner's last message, and none the owner never wrote from", async () => {
		const { client, bot, accountId } = await owner("Picker");
		const other = (await (await client.post("/api/bots", { name: "Other" })).json()) as { id: string };
		const now = Date.now();
		const day = 24 * 3_600_000;
		const add = (channel: string, botId: string | null, heard: number | null) =>
			harness.database.query("INSERT INTO channel_links (channel, external_chat, account_id, bot_id, mode, created_at, last_heard_at) VALUES ($1, $2, $3, $4, 'direct', 1, $5)", [channel, `${bot.id}:${channel}`, accountId, botId, heard]);
		const picked = async (at = now) => (await scopedDatabase(pool).account(accountId, (sql) => ownersChat(sql, accountId, bot.id, at)))?.channel;
		await add("discord", null, null);
		expect(await picked()).toBeUndefined();
		await add("telegram", null, now - 3 * day);
		await add("whatsapp", bot.id, now - day + 60_000);
		await add("slack", other.id, now);
		expect([await picked(), await picked(now + 60_000)]).toEqual(["whatsapp", "telegram"]);
	}, 60_000);

	it("gives a routine's bot the chat only when nobody else is talking there or owes an answer", async () => {
		const { client, bot, accountId } = await owner("Speaker");
		const other = (await (await client.post("/api/bots", { name: "Talker" })).json()) as { id: string };
		const chat = `speaker:${bot.id}`;
		const now = Date.now();
		const link = (botId: string) => ({ channel: "telegram" as const, externalChat: chat, accountId, botId, mode: "direct" as const });
		await harness.database.query("INSERT INTO channel_links (channel, external_chat, account_id, mode, created_at, last_bot_id, last_routed_at) VALUES ('telegram', $1, $2, 'direct', 1, $3, $4)", [chat, accountId, other.id, now - 10 * 60_000]);
		const holder = async (note: typeof noteSpokeUp, botId: string, at = now) => {
			await scopedDatabase(pool).account(accountId, (sql) => note(sql, link(botId), at));
			return (await harness.database.query<{ last_bot_id: string }>("SELECT last_bot_id FROM channel_links WHERE external_chat = $1", [chat])).rows[0]!.last_bot_id;
		};
		await harness.database.query("INSERT INTO channel_replies (request_id, account_id, bot_id, link, created_at) VALUES ('owed', $1, $2, $3, 1)", [accountId, other.id, JSON.stringify(link(other.id))]);
		expect(await holder(noteSpokeUp, bot.id)).toBe(other.id);
		await harness.database.query("DELETE FROM channel_replies WHERE request_id = 'owed'");
		expect(await holder(noteAnswered, other.id)).toBe(other.id);
		expect(await holder(noteSpokeUp, bot.id, now + 60_000)).toBe(other.id);
		expect(await holder(noteSpokeUp, bot.id, now + 3 * 60_000)).toBe(bot.id);
		expect(await holder(noteAnswered, other.id, now + 4 * 60_000)).toBe(bot.id);
	}, 60_000);
});
