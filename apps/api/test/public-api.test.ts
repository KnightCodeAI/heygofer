import { API_REQUESTS_PER_MINUTE } from "@heygofer/core/api";
import type { OutgoingMail } from "@heygofer/ports";
import type { Approval } from "@heygofer/protocol";
import { testServerUrl } from "@heygofer/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accountWithBot, type ApiHarness, type Browser, openApiHarness, socketTicket, uiSocket } from "./support/api-harness.ts";

describe.skipIf(!testServerUrl)("public api", () => {
	let harness: ApiHarness;
	let front = "";
	let other = "";
	const mail: OutgoingMail[] = [];

	beforeAll(async () => {
		harness = await openApiHarness();
		const channels = { slack: {}, mail: { send: async (message: OutgoingMail) => void mail.push(message) } };
		front = (await harness.start({ idleMs: 30_000, channels })).base;
		other = (await harness.start({ idleMs: 30_000, channels })).base;
	}, 180_000);

	afterAll(async () => {
		await harness?.close();
	});

	const answering = (bot: string, replies: (string | { tool: string; args: Record<string, unknown> })[]) =>
		harness.models.script({ forBot: { [bot]: replies } });
	const userMessages = async (bot: string) => {
		const { requests } = (await (await fetch(`${harness.models.url.replace(/\/v1$/, "")}/__requests`)).json()) as { requests: { bot?: string; user: string }[] };
		return requests.filter((request) => request.bot === bot).map((request) => request.user);
	};
	const makeKey = async (client: Browser, body: Record<string, unknown>) => {
		const response = await client.post("/api/account/api-keys", body);
		expect(response.status).toBe(200);
		return (await response.json()) as { key: string; apiKey: { id: string; hint: string } };
	};
	const v1 = (base: string, key: string, path: string, init: { method?: string; body?: unknown } = {}) =>
		fetch(`${base}${path}`, {
			method: init.method ?? "GET",
			headers: { authorization: `Bearer ${key}`, ...(init.body ? { "content-type": "application/json" } : {}) },
			...(init.body ? { body: JSON.stringify(init.body) } : {}),
		});
	const workNow = async (key: string, id: string) => {
		const response = await v1(front, key, `/v1/work/${id}`);
		const body = (await response.json()) as { work?: { status: string; reply?: string } };
		if (!body.work) throw new Error(`GET /v1/work/${id} answered ${response.status} ${JSON.stringify(body)}`);
		return body.work;
	};
	const withinKeyLimit = { timeout: 30_000, interval: (2 * 60_000) / API_REQUESTS_PER_MINUTE };

	it("lists bots, sends work and waits for the answer, and shows it in Settings and the security log", async () => {
		const { client, bot } = await accountWithBot(front, "Scripted");
		await answering("Scripted", ["The report is ready."]);
		const { key, apiKey } = await makeKey(client, { name: "Nightly script", scope: "work" });
		expect(key).toMatch(/^kcb_[A-Za-z0-9_-]{40,}$/);
		expect(apiKey.hint).toBe(key.slice(-4));
		const listed = (await (await client.get("/api/account/api-keys")).json()) as { keys: { name: string; hint: string }[] };
		expect(listed.keys).toMatchObject([{ name: "Nightly script", hint: key.slice(-4) }]);
		expect(JSON.stringify(listed)).not.toContain(key);

		const bots = (await (await v1(other, key, "/v1/bots")).json()) as { bots: { id: string; name: string }[] };
		expect(bots.bots).toEqual([expect.objectContaining({ id: bot.id, name: "Scripted", paused: false })]);
		const sent = await v1(other, key, "/v1/bots/scripted/work", { method: "POST", body: { text: "Write the nightly report", wait: 30 } });
		expect(sent.status).toBe(201);
		const { work } = (await sent.json()) as { work: { id: string; status: string; reply?: string; chat: string } };
		expect(work).toMatchObject({ status: "done", reply: "The report is ready." });
		expect(work.chat).toMatch(new RegExp(`/bots/${bot.id}$`));
		expect(await userMessages("Scripted")).toContain("Write the nightly report");
		expect(((await (await v1(front, key, `/v1/work/${work.id}`)).json()) as { work: { status: string } }).work.status).toBe("done");
		expect(((await (await v1(front, key, "/v1/work")).json()) as { work: { id: string }[] }).work.map((one) => one.id)).toEqual([work.id]);
		const messages = ((await (await v1(front, key, `/v1/bots/${bot.id}/messages`)).json()) as { messages: { from: string; text: string }[] }).messages;
		expect(messages.map((message) => message.text)).toEqual(expect.arrayContaining(["Write the nightly report", "The report is ready."]));
		expect(((await (await client.get("/api/account/api-tasks")).json()) as { tasks: { status: string }[] }).tasks).toMatchObject([{ status: "done" }]);
		const log = ((await (await client.get("/api/security-events")).json()) as { events: { text: string }[] }).events.map((event) => event.text);
		expect(log).toContain(`Made the API key "Nightly script" (sends work, ends ${key.slice(-4)})`);
	}, 60_000);

	it("leaves an approval to the owner in the app, and the work hears the answer that follows", async () => {
		const { client, bot } = await accountWithBot(front, "Careful");
		await answering("Careful", [{ tool: "send_email", args: { to: "dana@example.com", subject: "Hi", body: "hello" } }, "", "Sorry, the mail could not go."]);
		const { key } = await makeKey(client, { name: "Agent", scope: "work" });
		const { work } = (await (await v1(front, key, `/v1/bots/${bot.id}/work`, { method: "POST", body: { text: "Mail Dana", wait: 30 } })).json()) as {
			work: { id: string; status: string; note?: string };
		};
		expect(work.status).toBe("waiting");
		expect(work.note).toMatch(/^Email dana@example.com[\s\S]*\nWaiting for the owner's answer in HeyGofer: https?:\/\/\S+\/bots\//);
		const [approval] = ((await (await client.post("/api/approvals", { botId: bot.id })).json()) as { approvals: Approval[] }).approvals;
		expect(approval?.state).toBe("pending");
		const answered = await fetch(`${other}/api/approvals/${approval!.id}`, {
			method: "POST",
			headers: { cookie: client.cookie(), origin: other, "content-type": "application/json" },
			body: JSON.stringify({ decision: "allow" }),
		});
		expect(answered.status).toBe(200);
		await expect
			.poll(async () => (await workNow(key, work.id)).reply, withinKeyLimit)
			.toBe("Sorry, the mail could not go.");
	}, 60_000);

	it("hears the bot's word once an approved action went through", async () => {
		const { client, bot } = await accountWithBot(front, "Sender");
		const handle = `h${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`;
		await client.post("/api/account/handle", { handle });
		await answering("Sender", [{ tool: "send_email", args: { to: "lee@example.com", subject: "Friday", body: "See you Friday" } }, "", "Sent Lee the note."]);
		const { key } = await makeKey(client, { name: "Agent", scope: "work" });
		const { work } = (await (await v1(front, key, `/v1/bots/${bot.id}/work`, { method: "POST", body: { text: "Tell Lee see you Friday", wait: 30 } })).json()) as {
			work: { id: string; status: string };
		};
		expect(work.status).toBe("waiting");
		const [approval] = ((await (await client.post("/api/approvals", { botId: bot.id })).json()) as { approvals: Approval[] }).approvals;
		const answered = await fetch(`${other}/api/approvals/${approval!.id}`, {
			method: "POST",
			headers: { cookie: client.cookie(), origin: other, "content-type": "application/json" },
			body: JSON.stringify({ decision: "allow" }),
		});
		expect(answered.status).toBe(200);
		await expect.poll(() => mail.map((one) => one.to), { timeout: 20_000 }).toContain("lee@example.com");
		await expect
			.poll(() => workNow(key, work.id), withinKeyLimit)
			.toMatchObject({ status: "done", reply: "Sent Lee the note." });
		expect((await userMessages("Sender")).at(-1)).toMatch(/"Email lee@example.com: Friday" was allowed and is done/);
	}, 60_000);

	const mailTo = (to: string) => ({ tool: "send_email", args: { to, subject: "Friday", body: "See you Friday" } });
	const takeHandle = (client: Browser) => client.post("/api/account/handle", { handle: `h${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}` });
	const allow = async (client: Browser, botId: string) => {
		const pending = async () => ((await (await client.post("/api/approvals", { botId })).json()) as { approvals: Approval[] }).approvals.find((approval) => approval.state === "pending");
		await expect.poll(pending, { timeout: 30_000 }).toBeDefined();
		expect((await client.post(`/api/approvals/${(await pending())!.id}`, { decision: "allow" })).status).toBe(200);
	};

	it("hears the bot's word when the owner allows the action before the bot has ended its turn", async () => {
		const { client, bot } = await accountWithBot(front, "Quick");
		await takeHandle(client);
		await harness.models.script({ forBot: { Quick: [{ calls: [mailTo("quick@example.com"), { tool: "set_status", args: { status: "Mailing them" } }] }, { ...mailTo("later@example.com"), delayMs: 5_000 }, "Sent the note."] } });
		const { key } = await makeKey(client, { name: "Agent", scope: "work" });
		const { work } = (await (await v1(front, key, `/v1/bots/${bot.id}/work`, { method: "POST", body: { text: "Mail them" } })).json()) as { work: { id: string } };
		await allow(client, bot.id);
		await expect.poll(() => mail.map((one) => one.to), { timeout: 3_000 }).toContain("quick@example.com");
		await expect.poll(() => workNow(key, work.id), withinKeyLimit).toMatchObject({ status: "done", reply: "Sent the note." });
	}, 60_000);

	it("tells the bot that asked for it once an approved action of another bot went through", async () => {
		const { client, bot } = await accountWithBot(front, "Mailer");
		await takeHandle(client);
		const asker = (await (await client.post("/api/bots", { name: "Asker" })).json()) as { id: string };
		await harness.models.script({ forBot: { Mailer: [mailTo("asked@example.com"), "", "Sent the note."], Asker: [{ tool: "message_bot", args: { to: "Mailer", text: "Mail them", intent: "request" } }, "Asked Mailer.", "Good."] } });
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "submit", botId: asker.id, text: "Have Mailer mail them", requestId: `r-${crypto.randomUUID()}` });
		await allow(client, bot.id);
		await expect
			.poll(async () => (await harness.database.query<{ text: string }>("SELECT entry->>'text' AS text FROM host_entries WHERE bot_id = $1 AND entry->>'intent' = 'result'", [asker.id])).rows, { timeout: 30_000 })
			.toEqual([{ text: "Sent the note." }]);
		socket.ws.close();
	}, 60_000);

	it("tells the bot that asked for it when a backup model gives the answer", async () => {
		const { client } = await accountWithBot(front, "Faller");
		const asker = (await (await client.post("/api/bots", { name: "Wondering" })).json()) as { id: string };
		await client.put("/api/settings/backup-models", { models: [{ provider: "fake", modelId: "fake-fast" }] });
		await harness.models.script({ forBot: { Faller: [{ error: "401 Unauthorized: invalid api key" }, "It is noon."], Wondering: [{ tool: "message_bot", args: { to: "Faller", text: "What time is it?", intent: "request" } }, "Asked Faller.", "Good."] } });
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "submit", botId: asker.id, text: "Ask Faller the time", requestId: `r-${crypto.randomUUID()}` });
		await expect
			.poll(async () => (await harness.database.query<{ text: string }>("SELECT entry->>'text' AS text FROM host_entries WHERE bot_id = $1 AND entry->>'intent' = 'result'", [asker.id])).rows, { timeout: 30_000 })
			.toEqual([{ text: "It is noon." }]);
		socket.ws.close();
	}, 60_000);

	it("tells the bot that asked for it when the model fails and there is no backup", async () => {
		const { client } = await accountWithBot(front, "Fallen");
		const asker = (await (await client.post("/api/bots", { name: "Asking" })).json()) as { id: string };
		await harness.models.script({ forBot: { Fallen: [{ error: "401 Unauthorized: invalid api key" }], Asking: [{ tool: "message_bot", args: { to: "Fallen", text: "What time is it?", intent: "request" } }, "Asked Fallen.", "Good."] } });
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "submit", botId: asker.id, text: "Ask Fallen the time", requestId: `r-${crypto.randomUUID()}` });
		await expect
			.poll(async () => (await harness.database.query<{ text: string }>("SELECT entry->>'text' AS text FROM host_entries WHERE bot_id = $1 AND entry->>'intent' = 'result'", [asker.id])).rows, { timeout: 30_000 })
			.toEqual([{ text: "Fallen couldn't answer: its model failed." }]);
		socket.ws.close();
	}, 60_000);

	it("waits for its own card, not for an action that needed none", async () => {
		const { client, bot } = await accountWithBot(front, "Free");
		await takeHandle(client);
		await client.patch(`/api/bots/${bot.id}`, { approvals: "never" });
		await harness.models.script({ forBot: { Free: [mailTo("free@example.com"), { tool: "ask_owner", args: { question: "Which city?", choices: ["Paris", "Rome"] } }, "Booked for Rome."] } });
		const { key } = await makeKey(client, { name: "Agent", scope: "work" });
		const { work } = (await (await v1(front, key, `/v1/bots/${bot.id}/work`, { method: "POST", body: { text: "Mail them, then book it", wait: 30 } })).json()) as { work: { id: string; status: string } };
		expect([work.status, mail.map((one) => one.to).includes("free@example.com")]).toEqual(["waiting", true]);
		const card = (await harness.database.query<{ id: string }>("SELECT id FROM host_entries WHERE bot_id = $1 AND entry->'card'->>'type' = 'question'", [bot.id])).rows[0]!;
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "answer", botId: bot.id, entryId: card.id, requestId: crypto.randomUUID(), value: "Rome" });
		await expect.poll(() => workNow(key, work.id), withinKeyLimit).toMatchObject({ status: "done", reply: "Booked for Rome." });
		expect((await userMessages("Free")).filter((text) => text.includes("was allowed and is done"))).toEqual([]);
		socket.ws.close();
	}, 60_000);

	it("ends without an answer when the owner declines what it asked for", async () => {
		const { client, bot } = await accountWithBot(front, "Declined");
		await takeHandle(client);
		await answering("Declined", [mailTo("no@example.com"), "Hello."]);
		const { key } = await makeKey(client, { name: "Agent", scope: "work" });
		const send = async (text: string) => ((await (await v1(front, key, `/v1/bots/${bot.id}/work`, { method: "POST", body: { text, wait: 30 } })).json()) as { work: { id: string; status: string } }).work;
		const work = await send("Mail them");
		expect(work.status).toBe("waiting");
		const [approval] = ((await (await client.post("/api/approvals", { botId: bot.id })).json()) as { approvals: Approval[] }).approvals;
		expect((await client.post(`/api/approvals/${approval!.id}`, { decision: "deny" })).status).toBe(200);
		expect(await send("Say hello")).toMatchObject({ status: "done", reply: "Hello." });
		await expect.poll(() => workNow(key, work.id), withinKeyLimit).toMatchObject({ status: "failed", note: "The bot stopped without an answer." });
	}, 60_000);

	it("does not hear about an action someone else asked for, and still gets the answer of its own card", async () => {
		const { client, bot } = await accountWithBot(front, "Private");
		await takeHandle(client);
		await harness.models.script({ forBot: { Private: [mailTo("owners@example.com"), { ...mailTo("works@example.com"), delayMs: 5_000 }, "Mailed for the work."] } });
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "submit", botId: bot.id, text: "Mail them for me", requestId: `r-${crypto.randomUUID()}` });
		await expect.poll(async () => (await harness.database.query("SELECT 1 FROM approvals WHERE bot_id = $1", [bot.id])).rowCount, { timeout: 30_000 }).toBe(1);
		const { key } = await makeKey(client, { name: "Agent", scope: "work" });
		const { work } = (await (await v1(front, key, `/v1/bots/${bot.id}/work`, { method: "POST", body: { text: "Mail them for the work" } })).json()) as { work: { id: string } };
		await expect.poll(async () => (await workNow(key, work.id)).status, withinKeyLimit).toBe("working");
		await allow(client, bot.id);
		await expect.poll(() => mail.map((one) => one.to), { timeout: 3_000 }).toContain("owners@example.com");
		await expect.poll(async () => (await workNow(key, work.id)).status, withinKeyLimit).toBe("waiting");
		await new Promise((resolve) => setTimeout(resolve, 4_000));
		expect(await workNow(key, work.id)).not.toHaveProperty("reply");
		await allow(client, bot.id);
		await expect.poll(() => workNow(key, work.id), withinKeyLimit).toMatchObject({ status: "done", reply: "Mailed for the work." });
		socket.ws.close();
	}, 90_000);

	it("refuses work from a read-only key, any request from a revoked key, and bots a limited key does not reach", async () => {
		const { client, bot } = await accountWithBot(front, "Guarded");
		const second = (await (await client.post("/api/bots", { name: "Hidden" })).json()) as { id: string };
		const reader = await makeKey(client, { name: "Reader", scope: "read" });
		const refused = await v1(front, reader.key, `/v1/bots/${bot.id}/work`, { method: "POST", body: { text: "do it" } });
		expect(refused.status).toBe(403);
		expect(((await refused.json()) as { error: string }).error).toBe("read_only_key");
		expect(await userMessages("Guarded")).toEqual([]);

		const limited = await makeKey(client, { name: "Limited", scope: "work", bots: [bot.id] });
		expect(((await (await v1(front, limited.key, "/v1/bots")).json()) as { bots: { id: string }[] }).bots.map((one) => one.id)).toEqual([bot.id]);
		expect((await v1(front, limited.key, `/v1/bots/${second.id}/messages`)).status).toBe(404);

		expect((await client.delete(`/api/account/api-keys/${reader.apiKey.id}`)).status).toBe(200);
		expect((await v1(front, reader.key, "/v1/bots")).status).toBe(401);
		expect((await v1(front, "kcb_not-a-real-key", "/v1/bots")).status).toBe(401);
		expect((await fetch(`${front}/v1/bots`, { headers: { cookie: client.cookie() } })).status).toBe(401);
		const stranger = await accountWithBot(front, "Stranger");
		expect((await v1(front, limited.key, `/v1/bots/${stranger.bot.id}/messages`)).status).toBe(404);
	}, 60_000);

	it("limits a key to 120 requests a minute across every API process", async () => {
		const { client } = await accountWithBot(front, "Busy");
		const busy = await makeKey(client, { name: "Busy script", scope: "read" });
		const calm = await makeKey(client, { name: "Calm script", scope: "read" });
		const statuses = await Promise.all(Array.from({ length: 120 }, (_, i) => v1(i % 2 ? front : other, busy.key, "/v1/bots").then((response) => response.status)));
		expect(statuses.filter((status) => status === 200)).toHaveLength(120);
		const limited = await v1(front, busy.key, "/v1/bots");
		expect(limited.status).toBe(429);
		expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
		expect(Number(limited.headers.get("retry-after"))).toBeLessThanOrEqual(60);
		expect((await v1(other, busy.key, "/v1/bots")).status).toBe(429);
		expect((await v1(other, calm.key, "/v1/bots")).status).toBe(200);
	}, 60_000);

	it("serves the same as an MCP server: initialize, tools/list, send_work", async () => {
		const { client } = await accountWithBot(front, "Agented");
		await answering("Agented", ["Done from MCP."]);
		const { key } = await makeKey(client, { name: "Claude", scope: "work" });
		type Reply = { result: { tools: { name: string }[]; isError?: boolean; content: { text: string }[] } };
		const rpc = async (body: unknown) => (await (await v1(front, key, "/v1/mcp", { method: "POST", body })).json()) as Reply;
		const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
		expect(init.result).toMatchObject({ protocolVersion: "2025-06-18", serverInfo: { name: "heygofer" }, capabilities: { tools: {} } });
		expect((await v1(front, key, "/v1/mcp", { method: "POST", body: { jsonrpc: "2.0", method: "notifications/initialized" } })).status).toBe(202);
		const tools = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
		expect(tools.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["list_bots", "read_chat", "send_work", "check_work", "list_work"]);
		const call = await rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "send_work", arguments: { bot: "Agented", text: "Say done", wait_seconds: 30 } } });
		expect(call.result.isError).toBeUndefined();
		expect(call.result.content[0].text).toMatch(/^Done\. The bot answered:\nDone from MCP\./);
		const missing = await rpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "read_chat", arguments: { bot: "Nobody" } } });
		expect(missing.result).toMatchObject({ isError: true });
		expect((await fetch(`${front}/v1/mcp`, { method: "GET", headers: { authorization: `Bearer ${key}` } })).status).toBe(405);
	}, 60_000);
});
