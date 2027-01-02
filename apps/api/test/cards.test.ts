import { testServerUrl } from "@heygofer/db/testing";
import type { InboxItem } from "@heygofer/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accountWithBot, type ApiHarness, type Browser, openApiHarness, socketTicket, uiSocket } from "./support/api-harness.ts";
import type { Reply } from "./support/fake-model-server.ts";

describe.skipIf(!testServerUrl)("cards", () => {
	let harness: ApiHarness;
	let front = "";
	let other = "";

	beforeAll(async () => {
		harness = await openApiHarness();
		front = (await harness.start({ idleMs: 30_000 })).base;
		other = (await harness.start({ idleMs: 30_000 })).base;
	}, 180_000);

	afterAll(async () => {
		await harness?.close();
	});

	const script = (bot: string, replies: Reply[]) =>
		harness.models.script({ forBot: { [bot]: replies } });
	const inbox = async (client: Browser) => ((await (await client.get("/api/inbox")).json()) as { items: InboxItem[] }).items.filter((item) => !item.done);
	const asked = async (name: string, scripted: Reply[], text: string, type: "question" | "takeover") => {
		const made = await accountWithBot(front, name);
		await script(name, scripted);
		const socket = await uiSocket(front, await socketTicket(made.client));
		socket.send({ type: "subscribe", botId: made.bot.id });
		await expect.poll(() => socket.view(made.bot.id), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId: made.bot.id, text, requestId: `r-${name}` });
		const card = () => socket.view(made.bot.id)?.entries.find((entry) => entry.kind === "card" && entry.card.type === type);
		await expect.poll(card, { timeout: 30_000 }).toBeDefined();
		await expect.poll(() => socket.view(made.bot.id)?.running, { timeout: 30_000 }).toBe(false);
		const replies = () => socket.messages(made.bot.id).filter((line) => line.startsWith("assistant: "));
		return { ...made, socket, card: () => card()!, replies };
	};
	const answer = async (client: Browser, base: string, botId: string, entryId: string, value: string) => {
		const socket = await uiSocket(base, await socketTicket(client));
		socket.send({ type: "answer", botId, entryId, requestId: crypto.randomUUID(), value });
		await new Promise((resolve) => setTimeout(resolve, 300));
		socket.ws.close();
	};

	it("a takeover request waits for the owner, and their answer resumes the bot without a visible message", async () => {
		const bot = await asked("Taker", [{ tool: "request_takeover", args: { reason: "Sign in to example.com" } }, "Went on without it."], "sign me in", "takeover");
		const card = bot.card();
		expect(card).toMatchObject({ card: { reason: "Sign in to example.com", state: "requested" } });
		expect(bot.replies()).toEqual([]);
		expect((await inbox(bot.client)).some((item) => item.kind === "takeover" && item.entryId === card.id)).toBe(true);

		await answer(bot.client, other, bot.bot.id, card.id, "skip");
		await expect.poll(bot.replies, { timeout: 30_000 }).toEqual(["assistant: Went on without it."]);
		expect((await harness.database.query("SELECT status FROM durable_submissions WHERE request_id = $1", [JSON.stringify(`card:${card.id}`)])).rows).toEqual([{ status: "done" }]);
		expect(bot.card()).toMatchObject({ card: { state: "skipped" } });
		expect(bot.socket.messages(bot.bot.id).some((line) => line.includes("card-answer"))).toBe(false);
		expect((await inbox(bot.client)).some((item) => item.entryId === card.id)).toBe(false);

		await answer(bot.client, front, bot.bot.id, card.id, "done");
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		expect(bot.replies()).toEqual(["assistant: Went on without it."]);
		expect(bot.card()).toMatchObject({ card: { state: "skipped" } });
		bot.socket.ws.close();
	}, 90_000);

	it("a question card shows the owner's answer and the bot goes on with it", async () => {
		const bot = await asked("Planner", [{ tool: "ask_owner", args: { question: "Which city?", choices: ["Paris", "Rome"] } }, "Rome it is."], "plan a trip", "question");
		expect(bot.card()).toMatchObject({ card: { question: "Which city?", choices: ["Paris", "Rome"], allowOther: true } });
		expect((await inbox(bot.client)).some((item) => item.kind === "question" && item.entryId === bot.card().id)).toBe(true);
		await answer(bot.client, front, bot.bot.id, bot.card().id, "Rome");
		await expect.poll(bot.replies, { timeout: 30_000 }).toEqual(["assistant: Rome it is."]);
		expect(bot.card()).toMatchObject({ card: { answer: "Rome" } });
		expect(bot.socket.messages(bot.bot.id).some((line) => line.includes("card-answer"))).toBe(false);
		expect(await inbox(bot.client)).toEqual([]);
		bot.socket.ws.close();
	}, 90_000);

	it("accepts a message sent again under its own id and does nothing: no newer question answered, no refusal", async () => {
		const bot = await asked("Repeater", [{ tool: "ask_owner", args: { question: "Pay the deposit now?", choices: ["Yes", "No"] } }, "Paid."], "Yes please plan the trip", "question");
		const refused: unknown[] = [];
		const taken: string[] = [];
		bot.socket.ws.on("message", (data) => {
			const frame = JSON.parse(data.toString()) as { type: string; requestId?: string };
			if (frame.type === "ack") taken.push(frame.requestId!);
			else if (frame.type === "error") refused.push(frame);
		});
		const again = async (times: number) => {
			bot.socket.send({ type: "submit", botId: bot.bot.id, text: "Yes please plan the trip", requestId: "r-Repeater" });
			await expect.poll(() => [taken.length, refused], { timeout: 10_000 }).toEqual([times, []]);
		};
		const lines = () => bot.socket.view(bot.bot.id)!.entries.map((entry) => JSON.stringify(entry).slice(0, 200));
		const before = lines();
		await again(1);
		expect((await inbox(bot.client)).map((item) => item.kind)).toEqual(["question"]);
		expect(bot.card()).not.toHaveProperty("card.answer");
		await bot.client.post(`/api/bots/${bot.bot.id}/pause`, {});
		await again(2);
		await bot.client.post(`/api/bots/${bot.bot.id}/resume`, {});
		await harness.database.query("INSERT INTO usage (account_id, bot_id, model, input, output, cost, at) VALUES ($1, $2, 'fake/fake-model', 4000, 1000, 0, $3)", [bot.accountId, bot.bot.id, Date.now()]);
		await bot.client.patch("/api/account", { usageCaps: { account: { dailyTokens: 1000 }, stops: "everything" } });
		await again(3);
		await new Promise((resolve) => setTimeout(resolve, 500));
		expect(lines()).toEqual([...before, expect.stringContaining("You resumed Repeater.")]);
		bot.socket.ws.close();
	}, 90_000);

	it("wakes the bot when a message that is sent again still waits for it", async () => {
		const { client, bot, accountId } = await accountWithBot(front, "Sleeper");
		await script("Sleeper", ["Awake."]);
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
		await harness.database.query("INSERT INTO bot_inputs (id, account_id, bot_id, input) VALUES ('r-stuck', $1, $2, $3)", [
			accountId,
			bot.id,
			JSON.stringify({ requestId: "r-stuck", content: "Are you there?", typed: true }),
		]);
		socket.send({ type: "submit", botId: bot.id, text: "Are you there?", requestId: "r-stuck" });
		await expect.poll(() => socket.messages(bot.id), { timeout: 15_000 }).toEqual(["user: Are you there?", "assistant: Awake."]);
		socket.ws.close();
	}, 60_000);

	it("one card asks several questions, and the bot hears every answer", async () => {
		const bot = await asked(
			"Scheduler",
			[{ tool: "ask_owner", args: { question: "Which day?", choices: ["Tuesday", "Thursday"], more: [["What time?", "Morning", "Afternoon"], ["", "Dropped"]] } }, "Booked."],
			"book a call",
			"question",
		);
		expect(bot.card()).toMatchObject({ card: { question: "Which day?", more: [{ question: "What time?", choices: ["Morning", "Afternoon"] }] } });
		await answer(bot.client, front, bot.bot.id, bot.card().id, "Which day? Thursday\nWhat time? Morning");
		await expect.poll(bot.replies, { timeout: 30_000 }).toEqual(["assistant: Booked."]);
		const { requests } = (await (await fetch(`${harness.models.url.replace(/\/v1$/, "")}/__requests`)).json()) as { requests: { bot?: string; recent: string }[] };
		expect(requests.filter((one) => one.bot === "Scheduler").at(-1)?.recent).toContain("The owner answered your questions:\nWhich day? Thursday\nWhat time? Morning");
		bot.socket.ws.close();
	}, 90_000);

	it("a typed reply answers a question that is still open, and it leaves the inbox", async () => {
		const bot = await asked("Mailer", [{ tool: "ask_owner", args: { question: "What address should I use?", choices: [] } }, "Using it."], "email me a note", "question");
		expect((await inbox(bot.client)).some((item) => item.entryId === bot.card().id)).toBe(true);
		bot.socket.send({ type: "submit", botId: bot.bot.id, text: "Use a@b.c", requestId: "r-typed-2" });
		await expect.poll(() => bot.card(), { timeout: 10_000 }).toMatchObject({ card: { answer: "Use a@b.c" } });
		expect((await inbox(bot.client)).some((item) => item.entryId === bot.card().id)).toBe(false);
		await expect.poll(bot.replies, { timeout: 30_000 }).toContain("assistant: Using it.");
		bot.socket.ws.close();
	}, 90_000);
});
