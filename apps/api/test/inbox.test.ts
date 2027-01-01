import type { ActionRecord, WriteAdapter } from "@heygofer/core/actions";
import { type BotInboxConfig, flushPushes, notifyOwner, ownerPresence, retryPush } from "@heygofer/adapters";
import { base64url, fromBase64url, issueSession, readSession } from "@heygofer/core/auth";
import { ACTIVE_MS, addSubscription, Inbox, owe, setPreviewsAllowed, setPushTransport } from "@heygofer/core/inbox";
import { NotesStore } from "@heygofer/core/memory";
import { scopedDatabase } from "@heygofer/db";
import { testServerUrl } from "@heygofer/db/testing";
import type { Bot, InboxItem, RouteResponse, Task } from "@heygofer/protocol";
import pg from "pg";
import { preparationState, updatePreparationSettings } from "@heygofer/core/nudges";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { accountWithBot, type ApiHarness, type Browser, openApiHarness, socketTicket, uiSocket } from "./support/api-harness.ts";
import { type PushSubscriber, pushSubscriber } from "./support/push-subscriber.ts";

const VAPID = {
	publicKey: "BLtNfT_HbYjlAJeSSN1IjVrICQmZ2Znziz4jjHPJpULIhKlS0_2uTcl_iSQdIerJOcTmWH4658kCIXfzeNvIiWI",
	privateKey: "e_yON4PMcfC5CstZ_Aye7dvjIitnKezFUJ0amJbNK-o",
	subject: "mailto:support@knightcode.dev",
};

type Sent = { endpoint: string; authorization: string; ttl?: string | null; payload: { title: string; body?: string; path?: string; tag?: string } };

describe.skipIf(!testServerUrl)("inbox", () => {
	let harness: ApiHarness;
	let front = "";
	let pool: pg.Pool;
	let sent: Sent[] = [];
	const flushJobs: { accountId: string; runAt?: Date }[] = [];
	let subscriber: PushSubscriber;
	const mail: WriteAdapter = { id: "email.send", kind: "neither", send: async (_action: ActionRecord) => ({ ok: true }) };

	const record = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const headers = new Headers(init?.headers);
		expect(headers.get("content-encoding")).toBe("aes128gcm");
		sent.push({ endpoint: String(input), authorization: headers.get("authorization") ?? "", ttl: headers.get("ttl"), payload: (await subscriber.decrypt(new Uint8Array(init!.body as Uint8Array))) as Sent["payload"] });
		return new Response(null, { status: 201 });
	}) as typeof fetch;

	beforeAll(async () => {
		harness = await openApiHarness();
		front = (await harness.start({ idleMs: 30_000, adapters: new Map([["email.send", mail]]) })).base;
		pool = new pg.Pool({ connectionString: harness.database.runtimeUrl, max: 2 });
		subscriber = await pushSubscriber();
		setPushTransport(record);
	}, 180_000);

	afterEach(() => {
		sent = [];
	});

	afterAll(async () => {
		setPushTransport(undefined);
		await pool?.end();
		await harness?.close();
	});

	const db = () => scopedDatabase(pool);
	const inbox = (accountId: string) => <T>(work: (inbox: Inbox) => Promise<T>) => db().account(accountId, (sql) => work(new Inbox(sql, accountId)));
	const itemsOf = async (client: Browser) => ((await (await client.get("/api/inbox")).json()) as { items: InboxItem[]; tasks: Task[] });
	const botOf = async (client: Browser, botId: string) => (await (await client.get(`/api/bots/${botId}`)).json()) as Bot;
	const say = async (client: Browser, botId: string, text: string, requestId: string) => {
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId });
		await expect.poll(() => socket.view(botId), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId, text, requestId });
		return socket;
	};

	it("clears an approval's inbox item when it is answered, and the bot waits on the owner until then", async () => {
		const { client, bot } = await accountWithBot(front, "Asker");
		await harness.models.script({ reset: true, forBot: { Asker: [{ tool: "send_email", args: { to: "jo@example.com", subject: "Hi", body: "Hello" } }, "asked"] } });
		const socket = await say(client, bot.id, "email Jo", "r-inbox");
		await expect.poll(async () => (await itemsOf(client)).items.find((item) => item.kind === "approval"), { timeout: 20_000 }).toBeDefined();
		const item = (await itemsOf(client)).items.find((candidate) => candidate.kind === "approval")!;
		expect(item).toMatchObject({ botId: bot.id, done: false, approvalId: expect.any(String), title: "Email jo@example.com: Hi" });
		expect((await botOf(client, bot.id)).needsYou).toBe(true);
		const answered = (await (await client.post(`/api/approvals/${item.approvalId}`, { decision: "deny" })).json()) as { result: string };
		expect(answered.result).toBe("revoked");
		expect((await botOf(client, bot.id)).needsYou).toBe(false);
		expect((await itemsOf(client)).items.find((candidate) => candidate.id === item.id)).toMatchObject({ done: true, read: true });
		socket.ws.close();
	}, 60_000);

	it("drops an approval no one answered within its day from Waiting", async () => {
		const { client, bot, accountId } = await accountWithBot(front, "Expired");
		const item = await inbox(accountId)((store) => store.add({ kind: "approval", botId: bot.id, title: "Keep using the computer", approvalId: `apr_${crypto.randomUUID()}` }));
		expect((await botOf(client, bot.id)).needsYou).toBe(true);
		await harness.database.query("UPDATE inbox_items SET created_at = $1 WHERE id = $2", [Date.now() - 25 * 60 * 60_000, item.id]);
		expect(await inbox(accountId)((store) => store.list())).toEqual([]);
		expect((await botOf(client, bot.id)).needsYou).toBe(false);
	}, 60_000);

	it("tells the owner about a note waiting for their OK until they keep or delete it", async () => {
		const { client, bot, accountId } = await accountWithBot(front, "Rememberer");
		const notes = <T>(work: (store: NotesStore) => Promise<T>) => db().account(accountId, (sql) => work(new NotesStore(sql, accountId, bot.id)));
		await notes((store) => store.write({ name: "vendor", description: "the vendor's bank details", body: "IBAN ...", outside: true }));
		const { version } = await notes((store) => store.write({ name: "vendor", description: "the vendor's bank details", body: "IBAN ...", outside: true }));
		const waiting = (await itemsOf(client)).items.filter((item) => item.kind === "review" && !item.done);
		expect(waiting).toEqual([expect.objectContaining({ botId: bot.id, title: "Rememberer wants to remember: the vendor's bank details", entryId: `note:${bot.id}:vendor` })]);
		expect((await client.post(`/api/bots/${bot.id}/notes/vendor/approve`, { version })).status).toBe(200);
		expect((await itemsOf(client)).items.find((item) => item.id === waiting[0]!.id)).toMatchObject({ done: true });
		await notes((store) => store.write({ name: "other", description: "a second", body: "x", outside: true }));
		await client.delete(`/api/bots/${bot.id}/notes/other`);
		expect((await itemsOf(client)).items.filter((item) => item.kind === "review" && !item.done)).toEqual([]);
	}, 60_000);

	it("keeps tasks and the items' marks, and writes a catch-up only after time away with something to say", async () => {
		const { client, bot, accountId } = await accountWithBot(front, "Catcher");
		const read = async () => (await (await client.get("/api/catch-up")).json()) as RouteResponse<"getCatchUp">;
		const seen = async (until: number) => expect((await client.post("/api/catch-up/seen", { until })).status).toBe(200);
		const first = await read();
		expect(first.catchUp).toBeNull();
		await seen(first.until);
		const task = (await (await client.post("/api/tasks", { title: "Renew the domain", ownerBotId: bot.id })).json()) as Task;
		expect(task).toMatchObject({ title: "Renew the domain", status: "open", source: "user", ownerBotId: bot.id });
		expect(await (await client.patch(`/api/tasks/${task.id}`, { status: "done", title: "Renew knightcode.dev" })).json()).toMatchObject({ status: "done", title: "Renew knightcode.dev" });
		expect((await client.patch("/api/tasks/task_missing", { status: "done" })).status).toBe(404);
		const item = await inbox(accountId)((store) => store.add({ kind: "question", botId: bot.id, title: "Which plan?" }));
		expect(await (await client.patch(`/api/inbox/${item.id}`, { pinned: true, read: true })).json()).toMatchObject({ pinned: true, read: true, done: false });
		expect((await itemsOf(client)).tasks.map((t) => t.id)).toEqual([task.id]);
		await harness.database.query("UPDATE account_docs SET value = $1 WHERE account_id = $2 AND key = 'last_activity'", [JSON.stringify(Date.now() - 5 * 60 * 60_000), accountId]);
		await harness.database.query("UPDATE inbox_items SET created_at = $1 WHERE id = $2", [Date.now() - 60 * 60_000, item.id]);
		const caught = await read();
		expect(caught.catchUp).toMatchObject({ summary: "1 update while you were away.", waiting: [expect.objectContaining({ id: item.id })], finished: [], failed: [] });
		expect((await read()).catchUp, "an answer that was lost is read again").toEqual(caught.catchUp);
		const later = await inbox(accountId)((store) => store.add({ kind: "question", botId: bot.id, title: "Which color?" }));
		await seen(caught.until);
		expect((await read()).catchUp, "what came after the read is not marked").toMatchObject({ waiting: [expect.objectContaining({ id: later.id })] });
		await seen((await read()).until);
		await seen(caught.until);
		expect((await read()).catchUp, "an older mark does not bring anything back").toBeNull();
	}, 60_000);

	it("marks every unread item read at once", async () => {
		const { client, bot, accountId } = await accountWithBot(front, "Reader");
		await inbox(accountId)((store) => store.add({ kind: "question", botId: bot.id, title: "Which plan?" }));
		await inbox(accountId)((store) => store.add({ kind: "review", botId: bot.id, title: "Check the draft" }));
		expect((await itemsOf(client)).items.filter((item) => !item.read)).toHaveLength(2);
		expect(await (await client.post("/api/inbox/read-all", {})).json()).toEqual({ marked: 2 });
		expect((await itemsOf(client)).items.every((item) => item.read)).toBe(true);
		expect(await (await client.post("/api/inbox/read-all", {})).json()).toEqual({ marked: 0 });
	}, 60_000);

	const pushAccount = async (previews = false, level: "finish" | "input" | "never" = "finish") => {
		const { client, bot, accountId } = await accountWithBot(front, "Scout");
		await client.patch(`/api/bots/${bot.id}`, { notify: level });
		const subscription = { endpoint: `https://push.example/send/${accountId}`, keys: { p256dh: base64url(subscriber.publicRaw), auth: base64url(subscriber.auth) } };
		expect((await client.post("/api/push", { subscription })).status).toBe(200);
		await db().account(accountId, (sql) => setPreviewsAllowed(sql, accountId, previews));
		const config: BotInboxConfig = { pool, database: db(), jobs: { add: async (_name, payload, options) => void flushJobs.push({ accountId: (payload as { accountId: string }).accountId, ...(options?.runAt ? { runAt: options.runAt } : {}) }) }, push: VAPID };
		return { client, bot, accountId, config };
	};

	it("sends no push while the owner is active, and one push once they are away", async () => {
		const { bot, accountId, config } = await pushAccount();
		const now = Date.now();
		await ownerPresence(config, accountId, true, now);
		expect(flushJobs.at(-1)).toEqual({ accountId, runAt: new Date(now + ACTIVE_MS) });
		await notifyOwner(config, accountId, bot.id, "finish", "Here is the summary you asked for.");
		await notifyOwner(config, accountId, bot.id, "input", "Approve it?");
		expect(sent).toEqual([]);
		await flushPushes(config, accountId, now + ACTIVE_MS - 1);
		expect(sent).toEqual([]);
		await flushPushes(config, accountId, now + ACTIVE_MS + 1);
		expect(sent).toHaveLength(1);
		expect(sent[0]!.payload).toEqual({ title: "HeyGofer", body: "Scout needs your input, and 1 more update", path: "/inbox", tag: "held:input" });
		const [, token, k] = /^vapid t=([\w-]+\.[\w-]+\.[\w-]+), k=([\w-]+)$/.exec(sent[0]!.authorization)!;
		expect(k).toBe(VAPID.publicKey);
		const [header, claims, signature] = token!.split(".");
		const verifier = await crypto.subtle.importKey("raw", fromBase64url(k!), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
		expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, verifier, fromBase64url(signature!), new TextEncoder().encode(`${header}.${claims}`))).toBe(true);
		expect(JSON.parse(new TextDecoder().decode(fromBase64url(claims!)))).toMatchObject({ aud: "https://push.example" });
		await flushPushes(config, accountId, now + ACTIVE_MS + 2);
		expect(sent).toHaveLength(1);
		await ownerPresence(config, accountId, true);
		await notifyOwner(config, accountId, bot.id, "finish", "Again.");
		await ownerPresence(config, accountId, false);
		expect(sent).toHaveLength(2);
	}, 60_000);

	it("sends no push for an archived bot: its page does not open", async () => {
		const { client, bot, accountId, config } = await pushAccount();
		await client.post(`/api/bots/${bot.id}/archive`, {});
		await notifyOwner(config, accountId, bot.id, "input", "Prepared: Vercel usage at 75%.", "prepared");
		await flushPushes(config, accountId, Date.now() + ACTIVE_MS + 1);
		expect(sent).toEqual([]);
	}, 60_000);

	it("keeps a routine's report quiet during the owner's quiet hours, while a need of theirs still goes", async () => {
		const { bot, accountId, config } = await pushAccount();
		await ownerPresence(config, accountId, false);
		await db().account(accountId, async (sql) => {
			const { timeZone } = await preparationState(sql, accountId);
			const at = (ms: number) => new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(Date.now() + ms));
			await updatePreparationSettings(sql, accountId, { quietHours: { enabled: true, start: at(-60_000), end: at(3_600_000) } });
		});
		const before = sent.length;
		await notifyOwner(config, accountId, bot.id, "finish", "Nothing new on the price watch.", "routines");
		expect(sent.length).toBe(before);
		await notifyOwner(config, accountId, bot.id, "finish", "Here is the summary you asked for.");
		await notifyOwner(config, accountId, bot.id, "input", "Approve it?");
		expect(sent.length).toBe(before + 2);
	}, 60_000);

	it("sends nothing for a bot set to never, and only input for a bot set to input", async () => {
		const never = await pushAccount(false, "never");
		await ownerPresence(never.config, never.accountId, false);
		await notifyOwner(never.config, never.accountId, never.bot.id, "finish", "x");
		await notifyOwner(never.config, never.accountId, never.bot.id, "input", "x");
		const input = await pushAccount(false, "input");
		await ownerPresence(input.config, input.accountId, false);
		await notifyOwner(input.config, input.accountId, input.bot.id, "finish", "x");
		expect(sent).toEqual([]);
		await notifyOwner(input.config, input.accountId, input.bot.id, "input", "Approve sending the invoice?");
		expect(sent.map((push) => push.payload.body)).toEqual(["Needs your input"]);
	}, 60_000);

	const outage = async (previews = false) => {
		const account = await pushAccount(previews);
		await account.client.patch(`/api/bots/${account.bot.id}`, { needsYou: true });
		const puts: { payload: { endpoint: string; attempt: number }; jobKey?: string; wait: number }[] = [];
		const config: BotInboxConfig = {
			...account.config,
			jobs: { add: async (name, payload, options) => void (name === "push-retry" && puts.push({ payload: payload as never, ...(options?.jobKey ? { jobKey: options.jobKey } : {}), wait: options!.runAt!.getTime() - Date.now() })) },
		};
		const state = { answer: (): Response | undefined => new Response(null, { status: 503 }), asked: 0 };
		setPushTransport((async (input: RequestInfo | URL, init?: RequestInit) => {
			state.asked++;
			const answer = new URL(String(input)).host === "push.example" ? state.answer() : undefined;
			return answer ?? record(input, init);
		}) as typeof fetch);
		const endpoint = `https://push.example/send/${account.accountId}`;
		const bodies = () => sent.map((push) => push.payload.body);
		const owed = async () => (await harness.database.query("SELECT 1 FROM owed_pushes WHERE account_id = $1", [account.accountId])).rowCount;
		return { ...account, config, puts, state, endpoint, bodies, owed, retry: (attempt = 2, now?: number) => retryPush(config, account.accountId, endpoint, attempt, now) };
	};
	afterEach(() => setPushTransport(record));

	it("sends a notification again to the one browser its push service did not take it for, five times at most", async () => {
		const { client, bot, accountId, config, puts, state, endpoint, bodies, owed, retry } = await outage();
		const second = { endpoint: `https://slow.example/send/${accountId}`, keys: { p256dh: base64url(subscriber.publicRaw), auth: base64url(subscriber.auth) } };
		expect((await client.post("/api/push", { subscription: second })).status).toBe(200);
		state.answer = () => new Response(null, { status: 503, headers: { "retry-after": "300" } });
		await notifyOwner(config, accountId, bot.id, "input", "Approve it?");
		expect(sent.map((push) => new URL(push.endpoint).host)).toEqual(["slow.example"]);
		expect(puts.map(({ payload }) => payload)).toEqual([{ accountId, endpoint, attempt: 2 }]);
		expect(puts[0]!.wait).toBeGreaterThan(290_000);
		state.answer = () => {
			throw new TypeError("fetch failed");
		};
		await retry(4);
		expect(puts.at(-1)!.payload.attempt).toBe(5);
		expect(await owed()).toBe(1);
		await retry(5);
		expect([puts.length, await owed()]).toEqual([2, 1]);
		await retry(5, Date.now() + 31 * 60_000);
		expect(puts).toHaveLength(2);
		expect(await owed()).toBe(0);
		state.answer = () => new Response(null, { status: 403 });
		await notifyOwner(config, accountId, bot.id, "input", "Approve it?");
		expect([puts.length, await owed()]).toEqual([2, 0]);
		state.answer = () => undefined;
		sent = [];
		await retry();
		expect(bodies()).toEqual([]);
	}, 60_000);

	it("sends one notification for what a browser missed, never an older one over a newer one", async () => {
		const { client, bot, accountId, config, puts, state, bodies, retry } = await outage();
		await notifyOwner(config, accountId, bot.id, "input", "Approve it?");
		state.answer = () => undefined;
		await notifyOwner(config, accountId, bot.id, "finish", "All done.");
		expect(bodies()).toEqual(["Scout needs your input, and 1 more update"]);
		await retry();
		expect(bodies()).toHaveLength(1);
		await client.patch(`/api/bots/${bot.id}`, { needsYou: false });
		state.answer = () => new Response(null, { status: 503 });
		await notifyOwner(config, accountId, bot.id, "input", "Approve it?");
		state.answer = () => undefined;
		await notifyOwner(config, accountId, bot.id, "finish", "All done.");
		expect(bodies().slice(1)).toEqual(["Finished"]);
		await retry();
		sent = sent.slice(1);
		expect(bodies()).toEqual(["Finished"]);
		await client.patch(`/api/bots/${bot.id}`, { needsYou: true });

		state.answer = () => new Response(null, { status: 503 });
		const other = (await (await client.post("/api/bots", { name: "Ranger" })).json()) as Bot;
		await client.patch(`/api/bots/${other.id}`, { notify: "finish" });
		await notifyOwner(config, accountId, bot.id, "input", "Approve it?");
		await notifyOwner(config, accountId, other.id, "finish", "All done.");
		expect(new Set(puts.map(({ jobKey }) => jobKey)).size).toBe(1);
		state.answer = () => undefined;
		await retry();
		expect(bodies()).toEqual(["Finished", "Scout needs your input, and 1 more update"]);
		await retry();
		expect(bodies()).toHaveLength(2);
	}, 60_000);

	it("drops what was missed once the owner has been in the app, the bot is archived, the kind is off, or hours went by", async () => {
		const cases: ((missed: Awaited<ReturnType<typeof outage>>) => Promise<unknown>)[] = [
			async ({ config, accountId }) => {
				await ownerPresence(config, accountId, true, Date.now() + 1);
				await ownerPresence(config, accountId, false, Date.now() + ACTIVE_MS);
			},
			({ client, bot }) => client.post(`/api/bots/${bot.id}/archive`, {}),
			({ client }) => client.patch("/api/settings/notifications", { needsYou: false }),
			({ client, bot }) => client.patch(`/api/bots/${bot.id}`, { needsYou: false }),
			async () => 6 * 60 * 60_000,
		];
		for (const happens of cases) {
			const missed = await outage();
			await notifyOwner(missed.config, missed.accountId, missed.bot.id, "input", "Approve it?");
			const later = await happens(missed);
			missed.state.answer = () => undefined;
			await missed.retry(2, Date.now() + (typeof later === "number" ? later : 2 * ACTIVE_MS));
			expect(missed.bodies(), String(happens)).toEqual([]);
		}
	}, 60_000);

	it("still says a bot waits when its later news did not arrive either, and keeps that a day for a phone that is off", async () => {
		const { bot, accountId, config, state, bodies, retry } = await outage();
		await notifyOwner(config, accountId, bot.id, "input", "Approve it?");
		await notifyOwner(config, accountId, bot.id, "finish", "All done.");
		state.answer = () => undefined;
		await retry();
		await notifyOwner(config, accountId, bot.id, "finish", "Something else.");
		await notifyOwner(config, accountId, bot.id, "finish", "Its report.", "routines");
		await notifyOwner(config, accountId, bot.id, "input", "Approve it?");
		expect(bodies()).toEqual(["Scout needs your input, and 1 more update", "Finished", "Finished", "Needs your input"]);
		expect(sent.map((push) => [push.ttl, push.payload.tag])).toEqual([["86400", "held:input"], ["14400", bot.id], ["14400", bot.id], ["86400", `${bot.id}:input`]]);
	}, 60_000);

	it("tells a prepared suggestion and an approval apart, and drops only the approval once it was answered elsewhere", async () => {
		const { client, bot, accountId, config, state, bodies, retry } = await outage();
		await notifyOwner(config, accountId, bot.id, "input", "A draft is ready.", "prepared");
		await notifyOwner(config, accountId, bot.id, "input", "Approve it?");
		await client.patch(`/api/bots/${bot.id}`, { needsYou: false });
		state.answer = () => undefined;
		await retry();
		expect(bodies()).toEqual(["Needs your input"]);
	}, 60_000);

	it("clears a sent notification while its browser is being removed, and neither ends the other", async () => {
		const { bot, accountId, config, endpoint, owed } = await outage();
		await notifyOwner(config, accountId, bot.id, "input", "Approve it?");
		const remover = new pg.Client({ connectionString: harness.database.ownerUrl });
		await remover.connect();
		let removed: Promise<unknown> | undefined;
		setPushTransport((async (input: RequestInfo | URL, init?: RequestInit) => {
			await remover.query("BEGIN");
			await remover.query("SELECT 1 FROM push_subscriptions WHERE endpoint = $1 FOR UPDATE", [endpoint]);
			await remover.query("SELECT 1 FROM owed_pushes WHERE endpoint = $1 AND kind = 'finish' FOR UPDATE", [endpoint]);
			removed = new Promise((resolve) => setTimeout(resolve, 300)).then(async () => {
				await remover.query("DELETE FROM push_subscriptions WHERE endpoint = $1", [endpoint]);
				await remover.query("COMMIT");
			});
			return record(input, init);
		}) as typeof fetch);
		try {
			await notifyOwner(config, accountId, bot.id, "finish", "All done.");
			await removed;
		} finally {
			await remover.end();
		}
		expect(sent).toHaveLength(1);
		expect(await owed()).toBe(0);
	}, 60_000);

	it("keeps what a sent notification left out, takes the last one owed whatever the clock says, and logs what waited too long", async () => {
		const { client, bot, accountId, config, state, endpoint, bodies, owed, retry } = await outage();
		const other = (await (await client.post("/api/bots", { name: "Ranger" })).json()) as Bot;
		await notifyOwner(config, accountId, bot.id, "input", "Approve it?");
		await client.patch("/api/settings/notifications", { needsYou: false });
		await client.patch(`/api/bots/${other.id}`, { notify: "finish" });
		state.answer = () => undefined;
		await notifyOwner(config, accountId, other.id, "finish", "All done.");
		expect(bodies()).toEqual(["Finished"]);
		expect(await owed()).toBe(1);
		await client.patch("/api/settings/notifications", { needsYou: true });
		await db().account(accountId, (sql) => owe(sql, accountId, endpoint, [{ botId: bot.id, kind: "input" }], Date.now() - 60_000));
		await retry();
		expect(bodies()).toEqual(["Finished", "Needs your input"]);
		expect(await owed()).toBe(0);
		await db().account(accountId, (sql) => owe(sql, accountId, endpoint, [{ botId: bot.id, kind: "finish" }], Date.now()));
		const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
		try {
			await retry(2, Date.now() + 6 * 60 * 60_000);
			expect(logged.mock.calls.flat().join(" ")).toContain("notifications for push.example older than five hours are dropped: 1");
		} finally {
			logged.mockRestore();
		}
		expect(await owed()).toBe(0);
	}, 60_000);

	it("clears only what a sent notification told, not what another process owes meanwhile", async () => {
		const { client, bot, accountId, config, endpoint, owed } = await outage();
		const other = (await (await client.post("/api/bots", { name: "Ranger" })).json()) as Bot;
		setPushTransport((async (input: RequestInfo | URL, init?: RequestInit) => {
			await harness.database.query("INSERT INTO owed_pushes (account_id, endpoint, bot_id, kind, at) VALUES ($1, $2, $3, 'finish', $4)", [accountId, endpoint, other.id, Date.now() - 1_000]);
			return record(input, init);
		}) as typeof fetch);
		await notifyOwner(config, accountId, bot.id, "finish", "All done.");
		expect(sent).toHaveLength(1);
		expect(await owed()).toBe(1);
	}, 60_000);

	it("keeps no words of a notification for later, and sends it again without them", async () => {
		const { bot, accountId, config, puts, state, bodies, retry } = await outage(true);
		await notifyOwner(config, accountId, bot.id, "finish", "the account number is 12345678");
		const { rows } = await harness.database.query("SELECT * FROM owed_pushes WHERE account_id = $1", [accountId]);
		expect(rows).toHaveLength(1);
		expect(JSON.stringify([rows, puts])).not.toContain("12345678");
		state.answer = () => undefined;
		await retry();
		expect(bodies()).toEqual(["Finished"]);
	}, 60_000);

	it("stops a browser's notifications when its sign-in ends, there or from another device, and when another account takes the browser", async () => {
		const { client, accountId } = await accountWithBot(front, "Leaver");
		const device = (name: string) => ({ endpoint: `https://push.example/send/${accountId}/${name}`, keys: { p256dh: base64url(subscriber.publicRaw), auth: base64url(subscriber.auth) } });
		const held = async () => (await harness.database.query<{ endpoint: string }>("SELECT endpoint FROM push_subscriptions WHERE endpoint LIKE $1 ORDER BY endpoint", [`%${accountId}%`])).rows.map((row) => row.endpoint.split("/").at(-1));
		const turnOn = async (name: string) => {
			const token = await issueSession(db(), accountId, "web", `${name} Chrome/1`);
			const cookie = { cookie: `kb_session=${token}`, "content-type": "application/json" };
			const on = await fetch(`${front}/api/push`, { method: "POST", headers: { ...cookie, origin: front }, body: JSON.stringify({ subscription: device(name) }) });
			expect(on.status).toBe(200);
			return cookie;
		};
		await turnOn("before");
		await harness.database.query("UPDATE push_subscriptions SET session_id = NULL WHERE account_id = $1", [accountId]);
		const phone = await turnOn("phone");
		await turnOn("tablet");
		await turnOn("work");
		expect((await client.post("/api/push", { subscription: device("here") })).status).toBe(200);
		expect(await held()).toEqual(["before", "here", "phone", "tablet", "work"]);
		expect((await fetch(`${front}/auth/sign-out`, { method: "POST", headers: { ...phone, origin: front } })).status).toBe(200);
		expect(await held()).toEqual(["before", "here", "tablet", "work"]);

		const devices = ((await (await client.get("/api/account/devices")).json()) as { devices: { id: string; current: boolean; lastSeenAt: number }[] }).devices;
		const [latest] = devices.filter((one) => !one.current);
		expect((await client.delete(`/api/account/devices/${latest!.id}`)).status).toBe(200);
		expect(await held()).toHaveLength(2);
		expect((await client.post("/api/account/devices/sign-out-others", {})).status).toBe(200);
		expect(await held()).toEqual(["here"]);

		const ended = await issueSession(db(), accountId, "web", "gone Chrome/1").then((token) => readSession(db(), { cookie: token }));
		await harness.database.query("UPDATE sessions SET revoked_at = $1 WHERE id = $2", [Date.now(), ended!.sessionId]);
		await expect(db().account(accountId, (sql) => addSubscription(sql, accountId, device("late"), ended!.sessionId))).rejects.toThrow("this sign-in has ended");

		const other = await accountWithBot(front, "Taker");
		const guessed = { ...device("here"), keys: { ...device("here").keys, auth: base64url(new Uint8Array(16)) } };
		expect((await other.client.post("/api/push", { subscription: guessed })).status).toBe(200);
		expect(await held()).toEqual(["here", "here"]);
		expect((await other.client.post("/api/push", { subscription: device("here") })).status).toBe(200);
		expect((await harness.database.query("SELECT account_id FROM push_subscriptions WHERE endpoint = $1", [device("here").endpoint])).rows).toEqual([{ account_id: other.accountId }]);
	}, 60_000);

	it("carries no message content beyond the preview the owner allowed, and drops a subscription the service says is gone", async () => {
		const secret = "the account number is 12345678";
		const reply = `Done. I compared the three quotes and picked the cheapest one, which also arrives first; ${secret}`;
		const hidden = await pushAccount(false);
		await ownerPresence(hidden.config, hidden.accountId, false);
		await notifyOwner(hidden.config, hidden.accountId, hidden.bot.id, "finish", reply);
		expect(JSON.stringify(sent[0]!.payload)).not.toMatch(/quotes|12345678/);
		expect(sent[0]!.payload).toEqual({ title: "Scout", body: "Finished", path: `/bots/${hidden.bot.id}`, tag: hidden.bot.id });
		const shown = await pushAccount(true);
		await ownerPresence(shown.config, shown.accountId, false);
		await notifyOwner(shown.config, shown.accountId, shown.bot.id, "finish", reply);
		const body = sent[1]!.payload.body!;
		expect(body.length).toBeLessThanOrEqual(80);
		expect(body.startsWith("Done. I compared the three quotes")).toBe(true);
		expect(body).not.toContain("12345678");
		setPushTransport((async () => new Response(null, { status: 410 })) as typeof fetch);
		try {
			await notifyOwner(shown.config, shown.accountId, shown.bot.id, "finish", "again");
		} finally {
			setPushTransport((async (input: RequestInfo | URL, init?: RequestInit) => {
				sent.push({ endpoint: String(input), authorization: new Headers(init?.headers).get("authorization") ?? "", payload: (await subscriber.decrypt(new Uint8Array(init!.body as Uint8Array))) as Sent["payload"] });
				return new Response(null, { status: 201 });
			}) as typeof fetch);
		}
		expect((await harness.database.query("SELECT 1 FROM push_subscriptions WHERE account_id = $1", [shown.accountId])).rowCount).toBe(0);
		expect((await shown.client.post("/api/push", { subscription: { endpoint: "http://push.example/x", keys: { p256dh: "a", auth: "b" } } })).status).toBe(400);
		const keys = { p256dh: base64url(subscriber.publicRaw), auth: base64url(subscriber.auth) };
		for (const wrong of [{ endpoint: "https://push.example/x", keys: { p256dh: "a", auth: "b" } }, { endpoint: "https://10.0.0.1/x", keys }])
			expect((await shown.client.post("/api/push", { subscription: wrong })).status).toBe(400);
		await db().account(shown.accountId, (sql) => addSubscription(sql, shown.accountId, { endpoint: "https://push.example/y", keys }));
		expect((await shown.client.delete("/api/push", { endpoint: "https://push.example/y" })).status).toBe(200);
		expect((await harness.database.query("SELECT 1 FROM push_subscriptions WHERE account_id = $1", [shown.accountId])).rowCount).toBe(0);
	}, 60_000);
});

