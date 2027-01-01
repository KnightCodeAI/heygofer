import type { ActionRecord, WriteAdapter } from "@heygofer/core/actions";
import { type BotRoutinesConfig, fireRoutine } from "@heygofer/adapters";
import { noteAnswered, noteSpokeUp, ownersChat } from "@heygofer/core/channels";
import { setPreviewsAllowed } from "@heygofer/core/inbox";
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
		((await (await fetch(`${telegram.url}/test/sent`)).json()) as { chat_id: string | number; text: string; reply_markup?: { inline_keyboard: { text: string; callback_data: string }[][] } }[]).flatMap((message) => (String(message.chat_id) === String(chat) ? [{ ...message, text: message.text.replace(/<\/?b>/g, "") }] : []));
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
	const press = async (chat: number, data: string) =>
		expect(
			(
				await fetch(`${front}/hooks/telegram`, {
					method: "POST",
					headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": TELEGRAM_TEST_SECRET },
					body: JSON.stringify({ update_id: 1, callback_query: { id: "cb", from: { id: chat }, data, message: { message_id: Math.floor(Math.random() * 1e6), chat: { id: chat, type: "private" } } } }),
				})
			).status,
		).toBe(200);
	const card = async (chat: number, about: string) => {
		await expect.poll(async () => (await texts(chat)).join("\n---\n"), { timeout: 30_000 }).toContain(about);
		const found = (await sent(chat)).find((message) => message.text.includes(about) && message.reply_markup)!;
		return { text: found.text, buttons: found.reply_markup!.inline_keyboard.flat() };
	};
	const mailTo = (to: string) => ({ tool: "send_email", args: { to, subject: "Hi", body: "hello" } });
	const pending = async (client: Browser, botId: string) => ((await (await client.post("/api/approvals", { botId })).json()) as { approvals: Approval[] }).approvals.filter((one) => one.state === "pending").length;
	const idle = (botId: string) => expect.poll(async () => (await harness.database.query("SELECT value FROM bot_meta WHERE bot_id = $1 AND key = 'status'", [botId])).rows[0]?.value, { timeout: 20_000 }).toBe("idle");
	const quietChat = (accountId: string) => harness.database.query("UPDATE channel_links SET last_routed_at = 1 WHERE account_id = $1", [accountId]);
	const twoCards = async (first: string, second: string) => {
		const { client, bot: ada, accountId } = await owner(first);
		const cleo = (await (await client.post("/api/bots", { name: second })).json()) as { id: string };
		const chat = await linked(client);
		const [bob, dana] = [`bob@${first.toLowerCase()}.example`, `dana@${first.toLowerCase()}.example`];
		await script(first, [mailTo(bob), "", "The mail to Bob is out."]);
		await write(chat, `${first}, mail Bob`);
		const adas = await card(chat, bob);
		await idle(ada.id);
		await quietChat(accountId);
		await script(second, [mailTo(dana), "", "The mail to Dana is out."]);
		await run(accountId, await routineOf(client, cleo.id, "Weekly mail"));
		const cleos = await card(chat, dana);
		return { client, accountId, chat, bob, dana, adas, cleos, ada: ada.id, cleo: cleo.id };
	};
	const script = (bot: string, replies: (string | { error: string; delayMs?: number } | { say?: string; calls: { tool: string; args: Record<string, unknown> }[] } | { tool: string; args: Record<string, unknown>; delayMs?: number; say?: string } | { text: string; delayMs: number })[]) => harness.models.script({ forBot: { [bot]: replies } });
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
		await script("Hush", ["The price fell.", "Still here."]);
		await run(accountId, routine);
		await ended(client, routine, 3);
		await write(chat, "Are you there?");
		await expect.poll(async () => (await texts(chat)).at(-1), { timeout: 30_000 }).toBe("Still here.");
		await client.patch("/api/account", { routinesInChat: true });
		await script("Hush", ["The price rose."]);
		await run(accountId, routine);
		await expect.poll(async () => (await texts(chat)).slice(1), { timeout: 30_000 }).toEqual(["Still here.", "The price rose."]);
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

	it.each([["Inboxer", "Reader"], ["Rescuer", "Taker"], ["Waiter", "Holder"]])("keeps an answer to what the owner wrote there during a routine's turn from the report, the notification, the next routine and the bot it hands to (%s)", async (name, taker) => {
		const { client, bot, accountId } = await owner(name);
		const reader = (await (await client.post("/api/bots", { name: taker })).json()) as { id: string };
		await client.put("/api/settings/backup-models", { models: [{ provider: "fake", modelId: "fake-fast" }] });
		await client.patch(`/api/bots/${bot.id}`, { notify: "finish" });
		await scopedDatabase(pool).account(accountId, (sql) => setPreviewsAllowed(sql, accountId, true));
		const chat = await linked(client);
		const made = async (name: string, chain: object) =>
			(await (await client.post("/api/routines", { botId: bot.id, active: true, name, prompt: "Do it.", triggers: [], grant: noGrant, chain })).json()) as Routine;
		const routine = await made("Mail watch", { handTo: { botId: reader.id } });
		const next = await made("After mail", { after: [routine.id] });
		const runs = async (one: Routine) => ((await (await client.post("/api/runs", { routineId: one.id })).json()) as { runs: Run[] }).runs;
		const report = async () => (await harness.database.query<{ report: string | null }>("SELECT report FROM routine_runs WHERE routine_id = $1 ORDER BY fired_at", [routine.id])).rows.map((row) => row.report);
		const handed = async () => ((await (await fetch(`${harness.models.url.replace(/\/v1$/, "")}/__requests`)).json()) as { requests: { bot?: string; recent: string }[] }).requests.filter((one) => one.bot === taker).map((one) => one.recent);
		const pushed = async () => (await harness.database.query<{ body: string }>("SELECT body FROM held_pushes WHERE account_id = $1 AND topic = 'routines'", [accountId])).rows.map((row) => row.body);
		const working = async () => (await harness.database.query("SELECT value FROM bot_meta WHERE bot_id = $1 AND key = 'status'", [bot.id])).rows[0]?.value;
		const answer = [...(name === "Rescuer" ? [{ error: "401 Unauthorized: invalid api key" }] : []), "A dentist appointment at 3."];
		await script(taker, ["PASS"]);
		const refused = { error: "401 Unauthorized: invalid api key", delayMs: 4_000 };
		await script(name, name === "Waiter" ? [refused, ...answer] : [{ tool: "set_status", args: { status: "Reading the inbox" }, delayMs: 4_000 }, ...answer]);
		await run(accountId, routine);
		await expect.poll(working, { timeout: 15_000 }).toBe("working");
		await write(chat, "What is on at 3?");
		await ended(client, routine, 1);
		await expect.poll(async () => (await texts(chat)).filter((text) => text.includes("dentist")), { timeout: 20_000 }).toEqual([expect.stringMatching(/^(\w+: )?A dentist appointment at 3\.$/)]);
		expect([await report(), await pushed(), await runs(next)]).toEqual([[null], [], []]);
		await script(name, ["Two new mails.", "Seen."]);
		await run(accountId, routine);
		await expect.poll(async () => (await handed()).at(-1), { timeout: 30_000 }).toContain("Two new mails.");
		expect((await handed()).join()).not.toContain("dentist");
		expect((await report())[1]).toBe("Two new mails.");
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

	it("answers with a tap only the card the button stands on, also when another bot's card came after it", async () => {
		const { client, chat, bob, dana, adas, cleos, cleo } = await twoCards("Ada", "Nadia");
		expect(adas.text).toMatch(/^Ada: [\s\S]*\nReply "Ada, yes" or "Ada, no" here/);
		expect([adas, cleos].map((one) => one.buttons.map((button) => button.text))).toEqual([["Ada, Yes", "Ada, No"], ["Nadia, Yes", "Nadia, No"]]);
		await press(chat, adas.buttons[0]!.callback_data);
		await expect.poll(async () => (await texts(chat)).slice(-2), { timeout: 30_000 }).toEqual([expect.stringMatching(/^Ada: Allowed: /), "Ada: The mail to Bob is out."]);
		expect(mailed.filter((to) => to === bob || to === dana)).toEqual([bob]);
		expect(await pending(client, cleo)).toBe(1);
		const talksTo = async () => (await harness.database.query("SELECT last_bot_id FROM channel_links WHERE external_chat = $1", [String(chat)])).rows[0]?.last_bot_id as string;
		await harness.database.query("UPDATE channel_links SET last_bot_id = $2 WHERE external_chat = $1", [String(chat), cleo]);
		await press(chat, adas.buttons[0]!.callback_data);
		await expect.poll(async () => (await texts(chat)).at(-1), { timeout: 20_000 }).toBe("That card was already answered or has expired.");
		expect(await talksTo()).toBe(cleo);
		expect(await pending(client, cleo)).toBe(1);
		await press(chat, cleos.buttons[1]!.callback_data);
		await expect.poll(async () => (await texts(chat)).some((text) => text.startsWith("Nadia: Declined: ")), { timeout: 30_000 }).toBe(true);
		expect(await pending(client, cleo)).toBe(0);
		expect(mailed).not.toContain(dana);
	}, 120_000);

	it("asks which bot a bare yes is for when two wait, and that a button from before buttons named their card no longer works", async () => {
		const { client, chat, bob, dana, ada, cleo } = await twoCards("Edda", "Greta");
		for (const [say, said] of [
			[write, /^Which one is that for\? Reply "(Edda, yes" for "Email bob|Greta, yes" for "Email dana)@edda\.example: Hi" or "(Edda, yes" for "Email bob|Greta, yes" for "Email dana)@edda\.example: Hi"\.$/],
			[press, /^That button no longer works\. Type yes or no, or answer in HeyGofer\.$/],
		] as const) {
			const before = (await texts(chat)).length;
			await say(chat, "Yes");
			await expect.poll(async () => (await texts(chat)).slice(before), { timeout: 20_000 }).toEqual([expect.stringMatching(said)]);
		}
		await client.post(`/api/bots/${ada}/pause`, {});
		await write(chat, "yes");
		await expect.poll(async () => (await texts(chat)).at(-1), { timeout: 20_000 }).toMatch(/^Which one is that for\? /);
		expect([await pending(client, ada), await pending(client, cleo)]).toEqual([1, 1]);
		await client.post(`/api/bots/${ada}/resume`, {});
		await write(chat, "Edda, yes");
		await expect.poll(async () => (await texts(chat)).at(-1), { timeout: 30_000 }).toBe("Edda: The mail to Bob is out.");
		expect(mailed.filter((to) => to === bob || to === dana)).toEqual([bob]);
	}, 120_000);

	const question = (text: string) => ({ tool: "ask_owner", args: { question: text, choices: ["Yes", "No"] } });
	const answersOf = async (botId: string) =>
		(await harness.database.query("SELECT entry->'card'->>'answer' AS answer FROM host_entries WHERE bot_id = $1 AND entry->'card'->>'type' = 'question'", [botId])).rows.map((row) => row.answer as unknown);
	const last = async (chat: number) => (await texts(chat)).at(-1);

	it("takes a typed yes for an approval only when nothing else in the chat could be meant", async () => {
		const { client, bot } = await owner("Solo");
		const chat = await linked(client);
		await script("Solo", [mailTo("bob@solo.example"), "", "It will be sunny. Shall I also check the wind?"]);
		await write(chat, "Mail Bob");
		await card(chat, "bob@solo.example");
		await write(chat, "What is the weather?");
		await expect.poll(() => last(chat), { timeout: 30_000 }).toContain("the wind?");
		await write(chat, "yes");
		await expect.poll(() => last(chat), { timeout: 20_000 }).toMatch(/^To approve "Email bob@solo\.example.*", reply "yes" once more\.$/);
		await script("Solo", [question("Shall I water the plants?"), "", "Done."]);
		await write(chat, "And look after the plants");
		const plants = await card(chat, "water the plants");
		for (const say of ["yes", "Solo, yes"]) {
			const before = (await texts(chat)).length;
			await write(chat, say);
			await expect.poll(async () => (await texts(chat)).slice(before), { timeout: 20_000 }).toEqual([expect.stringMatching(/^2 cards from Solo wait for you here\. Tap the button on the one you mean, or answer in HeyGofer: http/)]);
		}
		expect([await answersOf(bot.id), await pending(client, bot.id), mailed.includes("bob@solo.example")]).toEqual([[null], 1, false]);
		await press(chat, plants.buttons[1]!.callback_data);
		await expect.poll(() => answersOf(bot.id), { timeout: 20_000 }).toEqual(["No"]);
		await expect.poll(() => last(chat), { timeout: 30_000 }).toBe("Done.");
		await write(chat, "Solo, yes");
		await expect.poll(() => last(chat), { timeout: 20_000 }).toMatch(/^To approve "Email bob@solo\.example.*", reply "Solo, yes" once more\.$/);
		expect(mailed).not.toContain("bob@solo.example");
		await write(chat, "Solo, yes");
		await expect.poll(() => mailed.includes("bob@solo.example"), { timeout: 20_000 }).toBe(true);
	}, 120_000);

	it("never turns a no into a yes, and gives the bot a longer no that may be for its own question", async () => {
		const { client, bot } = await owner("Nell");
		const chat = await linked(client);
		await script("Nell", [mailTo("bob@nell.example"), "", "It will be sunny. Shall I also check the wind?", "I will look tomorrow. Anything else?"]);
		await write(chat, "Mail Bob");
		await card(chat, "bob@nell.example");
		await idle(bot.id);
		await write(chat, "What is the weather?");
		await expect.poll(() => last(chat), { timeout: 30_000 }).toContain("the wind?");
		await write(chat, "No, check tomorrow instead");
		await expect.poll(() => last(chat), { timeout: 30_000 }).toBe("I will look tomorrow. Anything else?");
		expect(await pending(client, bot.id)).toBe(1);
		for (const [say, said] of [
			["no", /^To decline "Email bob@nell\.example.*", reply "no" once more\.$/],
			["yes", /^To approve "Email bob@nell\.example.*", reply "yes" once more\.$/],
			["No", /^Declined: Email bob@nell\.example/],
		] as const) {
			await write(chat, say);
			await expect.poll(() => last(chat), { timeout: 20_000 }).toMatch(said);
		}
		expect([await pending(client, bot.id), mailed.includes("bob@nell.example")]).toEqual([0, false]);
	}, 120_000);

	it("does not take a yes for either of two cards after a no asked which one was meant", async () => {
		const { client, chat, bob, dana, ada, cleo } = await twoCards("Ivy", "Joan");
		await write(chat, "no");
		await expect.poll(() => last(chat), { timeout: 20_000 }).toMatch(/^Which one is that for\? Reply "(Ivy|Joan), no"/);
		for (const [name, to] of [["Ivy", bob], ["Joan", dana]] as const) {
			await write(chat, `${name}, yes`);
			await expect.poll(() => last(chat), { timeout: 20_000 }).toBe(`To approve "Email ${to}: Hi", reply "${name}, yes" once more.`);
		}
		expect([await pending(client, ada), await pending(client, cleo), mailed.filter((to) => to === bob || to === dana)]).toEqual([1, 1, []]);
	}, 120_000);

	it("does not take a yes for a card that did not reach the chat, nor for a question about it that did not", async () => {
		const { client, bot } = await owner("Uma");
		const chat = await linked(client);
		await fetch(`${telegram.url}/test/refuse`, { method: "POST", body: JSON.stringify([403]) });
		await script("Uma", [mailTo("bob@uma.example"), ""]);
		await write(chat, "Mail Bob");
		await expect.poll(() => pending(client, bot.id), { timeout: 30_000 }).toBe(1);
		await idle(bot.id);
		await fetch(`${telegram.url}/test/refuse`, { method: "POST", body: JSON.stringify([403]) });
		await write(chat, "yes");
		const refused = async () => ((await (await fetch(`${telegram.url}/test/refuse`)).json()) as number[]).length;
		await expect.poll(refused, { timeout: 20_000 }).toBe(0);
		expect((await texts(chat)).slice(1)).toEqual([]);
		await write(chat, "yes");
		await expect.poll(() => last(chat), { timeout: 20_000 }).toMatch(/^To approve "Email bob@uma\.example/);
		expect(mailed).not.toContain("bob@uma.example");
	}, 90_000);

	it("does not use a yes for the next card when the app sends it again after an error", async () => {
		const { client, bot } = await owner("Ruth");
		const chat = await linked(client);
		const yes = () =>
			fetch(`${front}/hooks/telegram`, {
				method: "POST",
				headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": TELEGRAM_TEST_SECRET },
				body: JSON.stringify({ update_id: 1, message: { message_id: 4242, chat: { id: chat, type: "private" }, from: { id: chat }, text: "Yes" } }),
			});
		await script("Ruth", [mailTo("dana@ruth.example"), "", mailTo("erin@ruth.example"), ""]);
		await write(chat, "Mail Dana");
		await card(chat, "dana@ruth.example");
		await idle(bot.id);
		await harness.database.query("CREATE FUNCTION broken() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RAISE EXCEPTION ''broken''; END'");
		await harness.database.query("CREATE TRIGGER broken BEFORE UPDATE OR DELETE ON inbox_items FOR EACH ROW EXECUTE FUNCTION broken()");
		try {
			await yes();
			await expect.poll(() => last(chat), { timeout: 20_000 }).toMatch(/^Something went wrong, so your answer may not count\. Look at the card in HeyGofer: http/);
		} finally {
			await harness.database.query("DROP TRIGGER broken ON inbox_items");
			await harness.database.query("DROP FUNCTION broken()");
		}
		await write(chat, "Mail Erin");
		await card(chat, "erin@ruth.example");
		await idle(bot.id);
		expect((await yes()).status).toBe(200);
		expect([await pending(client, bot.id), mailed.includes("erin@ruth.example")]).toEqual([1, false]);
	}, 120_000);

	it("does not say that a mail was declined when it was allowed in the meantime", async () => {
		const { client, bot } = await owner("Vera");
		const chat = await linked(client);
		await script("Vera", [mailTo("bob@vera.example"), ""]);
		await write(chat, "Mail Bob");
		await card(chat, "bob@vera.example");
		await idle(bot.id);
		const holder = new pg.Client({ connectionString: harness.database.ownerUrl });
		await holder.connect();
		await holder.query("BEGIN");
		await holder.query("UPDATE approvals SET state = 'allowed' WHERE bot_id = $1", [bot.id]);
		const declining = write(chat, "no");
		await expect.poll(async () => (await harness.database.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()")).rows[0]?.n, { timeout: 20_000 }).toBeGreaterThan(0);
		await holder.query("COMMIT");
		await holder.end();
		await declining;
		await expect.poll(() => last(chat), { timeout: 20_000 }).toMatch(/^"Email bob@vera\.example.*" was already answered or has expired\.$/);
	}, 90_000);

	it("asks about a yes with the bot's name once more when another bot showed a card or spoke after it", async () => {
		const { chat, bob, dana, ada } = await twoCards("Hedda", "Gerda");
		const again = async (name: string, to: string) => {
			await write(chat, `${name}, yes`);
			await expect.poll(() => last(chat), { timeout: 20_000 }).toBe(`To approve "Email ${to}: Hi", reply "${name}, yes" once more.`);
		};
		await again("Hedda", bob);
		await write(chat, "Hedda, yes");
		await expect.poll(() => last(chat), { timeout: 30_000 }).toBe("Hedda: The mail to Bob is out.");
		expect(mailed.filter((to) => to === bob || to === dana)).toEqual([bob]);
		await idle(ada);
		await again("Gerda", dana);
		await write(chat, "Gerda, yes");
		await expect.poll(() => last(chat), { timeout: 30_000 }).toBe("Gerda: The mail to Dana is out.");
		expect(mailed.filter((to) => to === bob || to === dana)).toEqual([bob, dana]);
	}, 120_000);

	it("takes a typed answer when the bot wrote beside its card, and tells the chat how it ended", async () => {
		const { client, bot } = await owner("Saya");
		const chat = await linked(client);
		await script("Saya", [{ ...mailTo("bob@saya.example"), say: "I will mail Bob this now." }, "The mail to Bob is out."]);
		await write(chat, "Mail Bob");
		await card(chat, "bob@saya.example");
		await idle(bot.id);
		await write(chat, "/status");
		await expect.poll(() => last(chat), { timeout: 20_000 }).toContain("1 card");
		await write(chat, "yes");
		await expect.poll(async () => (await texts(chat)).slice(-2), { timeout: 30_000 }).toEqual([expect.stringMatching(/^Allowed: Email bob@saya\.example/), "The mail to Bob is out."]);
		await script("Saya", [{ ...question("Which day?"), say: "Let me plan it." }, "Tuesday it is."]);
		await write(chat, "Plan a call");
		await card(chat, "Which day?");
		await idle(bot.id);
		await write(chat, "Tuesday");
		await expect.poll(() => last(chat), { timeout: 30_000 }).toBe("Tuesday it is.");
		expect([await answersOf(bot.id), mailed.filter((to) => to === "bob@saya.example")]).toEqual([["Tuesday"], ["bob@saya.example"]]);
	}, 120_000);

	it("answers both cards of one turn, the second first, and tells the chat how each ended", async () => {
		const { client, bot } = await owner("Dora");
		const chat = await linked(client);
		await script("Dora", [{ say: "Two mails to send.", calls: [mailTo("bob@dora.example"), mailTo("dana@dora.example")] }, "The mail to Dana is out.", "The mail to Bob is out."]);
		await write(chat, "Mail both");
		await card(chat, "bob@dora.example");
		const dana = await card(chat, "dana@dora.example");
		await idle(bot.id);
		await press(chat, dana.buttons[0]!.callback_data);
		await expect.poll(() => last(chat), { timeout: 30_000 }).toBe("The mail to Dana is out.");
		await write(chat, "yes");
		await expect.poll(() => last(chat), { timeout: 20_000 }).toMatch(/^To approve "Email bob@dora\.example/);
		await write(chat, "yes");
		await expect.poll(() => last(chat), { timeout: 30_000 }).toBe("The mail to Bob is out.");
		expect(mailed.filter((to) => to.endsWith("@dora.example"))).toEqual(["dana@dora.example", "bob@dora.example"]);
	}, 120_000);

	it("takes the first yes for a card of a routine that wrote beside it", async () => {
		const { client, bot, accountId } = await owner("Rhea");
		const chat = await linked(client);
		await script("Rhea", [{ ...mailTo("bob@rhea.example"), say: "The week is over, I will mail Bob." }, "The mail to Bob is out."]);
		await run(accountId, await routineOf(client, bot.id, "Weekly mail"));
		await card(chat, "bob@rhea.example");
		await expect.poll(() => last(chat), { timeout: 30_000 }).toBe("The week is over, I will mail Bob.");
		await write(chat, "yes");
		await expect.poll(async () => (await texts(chat)).slice(-2), { timeout: 30_000 }).toEqual([expect.stringMatching(/^Allowed: Email bob@rhea\.example/), "The mail to Bob is out."]);
	}, 90_000);

	it("sends what the bot wrote beside its card once, and sends it again when the first time did not arrive", async () => {
		const say = "I will mail Bob this now.";
		for (const [name, refused] of [["Onni", false], ["Ossi", true]] as const) {
			const { client, bot } = await owner(name);
			const chat = await linked(client);
			const mail = `bob@${name.toLowerCase()}.example`;
			if (refused) await fetch(`${telegram.url}/test/refuse`, { method: "POST", body: JSON.stringify([403]) });
			await script(name, [{ ...mailTo(mail), say }, "The mail to Bob is out."]);
			await write(chat, "Mail Bob");
			await card(chat, mail);
			await idle(bot.id);
			if (refused) await expect.poll(() => last(chat), { timeout: 20_000 }).toBe(say);
			await write(chat, "yes");
			await expect.poll(() => last(chat), { timeout: 30_000 }).toBe("The mail to Bob is out.");
			const asked = expect.stringMatching(/^Email bob@/);
			expect((await texts(chat)).slice(1)).toEqual([...(refused ? [asked, say] : [say, asked]), expect.stringMatching(/^Allowed: /), "The mail to Bob is out."]);
		}
	}, 120_000);

	it("declines the card for a no that starts a longer reply, and gives the bot those words", async () => {
		const { client, bot } = await owner("Noomi");
		const chat = await linked(client);
		await script("Noomi", [mailTo("bob@noomi.example"), "", mailTo("eve@noomi.example"), ""]);
		await write(chat, "Mail Bob");
		await card(chat, "bob@noomi.example");
		await idle(bot.id);
		await write(chat, "No, send it to Eve instead");
		await card(chat, "eve@noomi.example");
		expect((await texts(chat)).slice(-2)).toEqual([expect.stringMatching(/^Declined: Email bob@noomi\.example/), expect.stringMatching(/^Email eve@noomi\.example/)]);
		await idle(bot.id);
		const asked = async () =>
			((await (await fetch(`${harness.models.url.replace(/\/v1$/, "")}/__requests`)).json()) as { requests: { bot?: string; user: string }[] }).requests.flatMap((request) => (request.bot === "Noomi" ? [request.user] : []));
		const heard = await asked();
		expect(heard.at(-1)).toContain("No, send it to Eve instead");
		await write(chat, "No.");
		await expect.poll(() => last(chat), { timeout: 20_000 }).toMatch(/^Declined: Email eve@noomi\.example/);
		await idle(bot.id);
		expect([await pending(client, bot.id), (await harness.database.query("SELECT 1 FROM bot_inputs WHERE bot_id = $1", [bot.id])).rowCount, await asked()]).toEqual([0, 0, heard]);
	}, 120_000);

	it("asks what a typed yes is for when the bot wrote about another card that was just answered", async () => {
		const { client, bot } = await owner("Xandra");
		const chat = await linked(client);
		await script("Xandra", [{ calls: [mailTo("dana@xandra.example"), mailTo("bob@xandra.example")] }, "", "Dana has her mail. Shall I also book the flight?", "The mail to Bob is out."]);
		await write(chat, "Mail both");
		const danas = await card(chat, "dana@xandra.example");
		await card(chat, "bob@xandra.example");
		await idle(bot.id);
		await press(chat, danas.buttons[0]!.callback_data);
		await expect.poll(() => last(chat), { timeout: 30_000 }).toContain("book the flight?");
		await write(chat, "yes");
		await expect.poll(() => last(chat), { timeout: 20_000 }).toMatch(/^To approve "Email bob@xandra\.example/);
		expect(mailed).not.toContain("bob@xandra.example");
		await write(chat, "yes");
		await expect.poll(() => last(chat), { timeout: 30_000 }).toBe("The mail to Bob is out.");
	}, 120_000);

	it("asks what a typed yes is for when a bot spoke after the card, and takes the next yes", async () => {
		const { client, bot: ivor, accountId } = await owner("Ivor");
		const chat = await linked(client);
		await script("Ivor", [mailTo("bob@ivor.example"), ""]);
		await write(chat, "Mail Bob");
		await card(chat, "bob@ivor.example");
		await idle(ivor.id);
		await script("Ivor", ["The flight is $412. Shall I book it?"]);
		await run(accountId, await routineOf(client, ivor.id, "Price watch"));
		await expect.poll(() => last(chat), { timeout: 30_000 }).toContain("Shall I book it?");
		await write(chat, "yes");
		await expect.poll(() => last(chat), { timeout: 20_000 }).toMatch(/^To approve "Email bob@ivor\.example/);
		const junia = (await (await client.post("/api/bots", { name: "Junia" })).json()) as { id: string };
		await quietChat(accountId);
		await script("Junia", ["The parcel is here. Shall I open the gate?"]);
		await run(accountId, await routineOf(client, junia.id, "Parcel watch"));
		await expect.poll(() => last(chat), { timeout: 30_000 }).toContain("Shall I open the gate?");
		await write(chat, "yes");
		await expect.poll(() => last(chat), { timeout: 20_000 }).toMatch(/To approve "Email bob@ivor\.example/);
		expect(mailed).not.toContain("bob@ivor.example");
		await write(chat, "yes");
		await expect.poll(() => mailed.includes("bob@ivor.example"), { timeout: 20_000 }).toBe(true);
	}, 120_000);

	it("does not take a typed yes for a card that was only shown in the app", async () => {
		const { client, bot } = await owner("Appy");
		const chat = await linked(client);
		await script("Appy", [mailTo("bob@appy.example"), "", "It will be sunny. Shall I also check the wind?", "It is calm."]);
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId: bot.id, text: "Mail Bob", requestId: "r-appy" });
		await expect.poll(() => pending(client, bot.id), { timeout: 20_000 }).toBe(1);
		await expect.poll(() => socket.view(bot.id)?.running, { timeout: 20_000 }).toBe(false);
		await write(chat, "What is the weather?");
		await expect.poll(() => last(chat), { timeout: 30_000 }).toContain("the wind?");
		await write(chat, "yes");
		await expect.poll(() => last(chat), { timeout: 30_000 }).toBe("It is calm.");
		expect([await pending(client, bot.id), mailed.includes("bob@appy.example")]).toEqual([1, false]);
		socket.ws.close();
	}, 120_000);

	it("says that a question has ended when it was answered elsewhere while the tap was on its way, and tells the bot nothing", async () => {
		const { client, bot } = await owner("Gapp");
		const chat = await linked(client);
		await script("Gapp", [question("Send the file?"), "", "SAW IT"]);
		await write(chat, "Look at the file");
		const asked = await card(chat, "Send the file?");
		const holder = new pg.Client({ connectionString: harness.database.ownerUrl });
		await holder.connect();
		await holder.query("BEGIN");
		await holder.query("UPDATE host_entries SET entry = jsonb_set(entry, '{card,answer}', '\"No\"') WHERE bot_id = $1 AND entry->'card'->>'type' = 'question'", [bot.id]);
		const pressing = press(chat, asked.buttons[0]!.callback_data);
		await expect.poll(async () => (await harness.database.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()")).rows[0]?.n, { timeout: 20_000 }).toBeGreaterThan(0);
		await holder.query("COMMIT");
		await holder.end();
		await pressing;
		await expect.poll(() => last(chat), { timeout: 20_000 }).toBe("That card was already answered or has expired.");
		expect(await answersOf(bot.id)).toEqual(["No"]);
		expect((await harness.database.query("SELECT 1 FROM bot_inputs WHERE bot_id = $1", [bot.id])).rows).toEqual([]);
	}, 120_000);

	it("leaves the chat to a bot whose card waits there when another bot's routine only reports, and answers only the question that was tapped", async () => {
		const { client, bot: ivo, accountId } = await owner("Ivo");
		const juno = (await (await client.post("/api/bots", { name: "Juno" })).json()) as { id: string };
		const chat = await linked(client);
		const question = (text: string) => ({ tool: "ask_owner", args: { question: text, choices: ["Yes", "No"] } });
		await script("Juno", [question("Water the plants?"), ""]);
		await write(chat, "Juno, look after the plants");
		await card(chat, "Water the plants?");
		await script("Ivo", [question("Send the file?"), "", "The file is out."]);
		await write(chat, "Ivo, send the file");
		const ivos = await card(chat, "Send the file?");
		await quietChat(accountId);
		await script("Juno", ["The parcel is here."]);
		await run(accountId, await routineOf(client, juno.id, "Parcel watch"));
		await expect.poll(async () => (await texts(chat)).at(-1), { timeout: 30_000 }).toBe("Juno: The parcel is here.");
		expect((await harness.database.query("SELECT last_bot_id FROM channel_links WHERE external_chat = $1", [String(chat)])).rows).toEqual([{ last_bot_id: ivo.id }]);
		await press(chat, ivos.buttons[0]!.callback_data);
		await expect.poll(async () => (await texts(chat)).at(-1), { timeout: 30_000 }).toBe("Ivo: The file is out.");
		const answers = async (botId: string) => (await harness.database.query("SELECT entry->'card'->>'answer' AS answer FROM host_entries WHERE bot_id = $1 AND entry->'card'->>'type' = 'question'", [botId])).rows;
		expect([await answers(ivo.id), await answers(juno.id)]).toEqual([[{ answer: "Yes" }], [{ answer: null }]]);
	}, 120_000);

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

	it("gives a routine's bot the chat only when nobody else is talking there or got its answer in the last day", async () => {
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
		const day = 24 * 3_600_000;
		for (const parked of [false, true]) {
			await harness.database.query("INSERT INTO channel_replies (request_id, account_id, bot_id, link, created_at, parked) VALUES ('owed', $1, $2, $3, $4, $5)", [accountId, other.id, JSON.stringify(link(other.id)), now - day + 60_000, parked]);
			expect(await holder(noteSpokeUp, bot.id)).toBe(other.id);
			await harness.database.query("UPDATE channel_replies SET created_at = $1 WHERE request_id = 'owed'", [now - day - 60_000]);
			expect(await holder(noteSpokeUp, bot.id)).toBe(bot.id);
			await harness.database.query("DELETE FROM channel_replies WHERE request_id = 'owed'");
			await harness.database.query("UPDATE channel_links SET last_bot_id = $1, last_routed_at = $2 WHERE external_chat = $3", [other.id, now - 10 * 60_000, chat]);
		}
		expect(await holder(noteAnswered, other.id)).toBe(other.id);
		expect(await holder(noteSpokeUp, bot.id, now + 60_000)).toBe(other.id);
		expect(await holder(noteSpokeUp, bot.id, now + 3 * 60_000)).toBe(bot.id);
		expect(await holder(noteAnswered, other.id, now + 4 * 60_000)).toBe(bot.id);
	}, 60_000);
});
