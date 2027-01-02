import { addCard, addHostEntry, decodeEntities, hostEntries } from "@heygofer/core/threads";
import { vaultList } from "@heygofer/core/vault";
import { FRAME_WINDOW, publish, scopedDatabase, topics } from "@heygofer/db";
import { testServerUrl } from "@heygofer/db/testing";
import { type Bot, type Card, type ConversationView, type Group, type InboxItem, type PinnedMessage, PINS_MAX } from "@heygofer/protocol";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { accountWithBot, type ApiHarness, openApiHarness, socketTicket, uiSocket } from "./support/api-harness.ts";

describe.skipIf(!testServerUrl)("threads", () => {
	let harness: ApiHarness;
	let front = "";
	let pool: pg.Pool;

	beforeAll(async () => {
		harness = await openApiHarness();
		front = (await harness.start({ idleMs: 120_000 })).base;
		pool = new pg.Pool({ connectionString: harness.database.runtimeUrl, max: 2 });
	}, 180_000);

	afterAll(async () => {
		await pool?.end();
		await harness?.close();
	});

	const json = async <T>(response: Response) => {
		if (!response.ok) throw new Error(`${response.status} ${await response.text()}`);
		return (await response.json()) as T;
	};
	const model = (path: string, body?: unknown) =>
		fetch(`${harness.models.url.replace(/\/v1$/, "")}${path}`, body === undefined ? {} : { method: "POST", body: JSON.stringify(body) });
	const requests = async (bot: string) =>
		((await (await model("/__requests")).json()) as { requests: { bot?: string; user: string; recent: string; tool?: string }[] }).requests.filter(
			(request) => request.bot === bot,
		);
	const db = () => scopedDatabase(pool);
	const card = async (accountId: string, botId: string, body: Card) => (await db().account(accountId, (sql) => addCard(sql, accountId, botId, body))).id;
	const cardsOf = async (accountId: string, botId: string) =>
		(await db().account(accountId, (sql) => hostEntries(sql, botId))).flatMap((entry) => (entry.kind === "card" ? [{ id: entry.id, card: entry.card }] : []));
	const run = async (client: Parameters<typeof socketTicket>[0], botId: string, text: string, requestId: string) => {
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId });
		await expect.poll(() => socket.view(botId), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId, text, requestId });
		await expect.poll(() => socket.view(botId)?.running, { timeout: 30_000 }).toBe(true);
		await expect.poll(() => socket.view(botId)?.running, { timeout: 30_000 }).toBe(false);
		return socket;
	};

	it("toggles the owner's reaction on a message in a bot's chat and in a group", async () => {
		const { client, bot } = await accountWithBot(front, "Reactor");
		await harness.models.script({ forBot: { Reactor: ["Hello there."] } });
		const socket = await run(client, bot.id, "hi", "r-react");
		const reply = socket.view(bot.id)!.entries.find((entry) => entry.kind === "message" && entry.role === "assistant")!;
		await json(await client.post(`/api/bots/${bot.id}/entries/${reply.id}/reactions`, { emoji: "👍" }));
		await expect.poll(() => (socket.view(bot.id)!.entries.find((entry) => entry.id === reply.id) as { reactions?: unknown }).reactions).toEqual([{ emoji: "👍", count: 1, mine: true }]);
		await json(await client.post(`/api/bots/${bot.id}/entries/${reply.id}/reactions`, { emoji: "👍" }));
		await expect.poll(() => (socket.view(bot.id)!.entries.find((entry) => entry.id === reply.id) as { reactions?: unknown }).reactions).toBeUndefined();
		socket.ws.close();

		const other = await json<Bot>(await client.post("/api/bots", { name: "Reactor Two" }));
		const group = await json<Group>(await client.post("/api/groups", { name: "Pair", memberIds: [bot.id, other.id], leadId: bot.id }));
		await harness.database.query("INSERT INTO group_messages (account_id, group_id, seq, author, text, at) VALUES ((SELECT account_id FROM bot_groups WHERE id = $1), $1, 1, 'user', 'hello group', $2)", [group.id, Date.now()]);
		await json(await client.post(`/api/groups/${group.id}/entries/${group.id}-1/reactions`, { emoji: "🎉" }));
		const view = await json<ConversationView>(await client.post(`/api/groups/${group.id}/history`, {}));
		expect(view.entries[0]).toMatchObject({ id: `${group.id}-1`, reactions: [{ emoji: "🎉", count: 1, mine: true }] });
		expect((await client.post(`/api/groups/${group.id}/entries/nowhere/reactions`, { emoji: "🎉" })).status).toBe(404);
	}, 60_000);

	it("refuses a chat entry whose id another bot already has, and leaves that bot's entry as it was", async () => {
		const { client, bot, accountId } = await accountWithBot(front, "Holder");
		const other = await json<Bot>(await client.post("/api/bots", { name: "Taker" }));
		const put = (botId: string, text: string) =>
			db().account(accountId, (sql) => addHostEntry(sql, accountId, botId, { kind: "event", id: "event-shared", text, createdAt: 1 }));
		await put(bot.id, "First");
		await put(bot.id, "Second");
		await expect(put(other.id, "Stolen")).rejects.toThrow(`bot ${other.id}: the chat entry event-shared was not stored, because another bot has that id`);
		const { rows } = await harness.database.query("SELECT bot_id, entry->>'text' AS text FROM host_entries WHERE id = 'event-shared'");
		expect(rows).toEqual([{ bot_id: bot.id, text: "Second" }]);
	}, 60_000);

	it("opens a chat in a new tab, and its history, once a bot that stays open has made more changes than are kept", async () => {
		const { client, bot, accountId } = await accountWithBot(front, "Talker");
		await harness.models.script({ forBot: { Talker: ["Here I am."] } });
		const first = await run(client, bot.id, "Are you there?", "r-long");
		const note = (view: ConversationView | undefined) => view?.entries.find((entry) => entry.id === "event-count");
		for (let count = 1; count <= FRAME_WINDOW + 5; count++) {
			const text = `Change ${count}`;
			await db().account(accountId, (sql) => addHostEntry(sql, accountId, bot.id, { kind: "event", id: "event-count", text, createdAt: Date.now() }));
			await publish(pool, { topic: topics.botCards(bot.id) });
			await expect.poll(() => note(first.view(bot.id)), { timeout: 10_000, interval: 2 }).toMatchObject({ text });
		}
		const second = await uiSocket(front, await socketTicket(client));
		second.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => second.view(bot.id), { timeout: 5_000 }).toEqual(first.view(bot.id));
		const history = await json<ConversationView>(await client.post(`/api/bots/${bot.id}/history`, {}));
		expect(history.entries).toEqual(first.view(bot.id)!.entries);
		for (const socket of [first, second]) socket.ws.close();
	}, 120_000);

	it("shows every tab the whole chat again after the database refused to store a change", async () => {
		const { client, bot, accountId } = await accountWithBot(front, "Loser");
		await harness.models.script({ forBot: { Loser: ["Here I am."] } });
		const first = await run(client, bot.id, "Are you there?", "r-lost");
		const note = async (text: string) => {
			await db().account(accountId, (sql) => addHostEntry(sql, accountId, bot.id, { kind: "event", id: `event-${text}`, text, createdAt: Date.now() }));
			await publish(pool, { topic: topics.botCards(bot.id) });
		};
		const notes = (view: ConversationView | undefined) => view?.entries.flatMap((entry) => (entry.kind === "event" ? [entry.text] : []));
		await harness.database.query("CREATE FUNCTION refuse_frame() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused for this test'; END $$");
		await harness.database.query("CREATE TRIGGER refuse_frame BEFORE INSERT ON bot_frames FOR EACH ROW WHEN (NEW.frame LIKE '%Refused change%' AND NEW.kind = 'ops') EXECUTE FUNCTION refuse_frame()");
		const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
		try {
			await note("Refused change");
			await expect.poll(() => logged.mock.calls.some(([line]) => String(line).includes("a frame was not stored")), { timeout: 10_000 }).toBe(true);
		} finally {
			logged.mockRestore();
			await harness.database.query("DROP TRIGGER refuse_frame ON bot_frames; DROP FUNCTION refuse_frame()");
		}
		await note("Next change");
		await expect.poll(() => notes(first.view(bot.id)), { timeout: 10_000 }).toEqual(["Refused change", "Next change"]);
		first.ws.close();
	}, 60_000);

	it("says which of the owner's messages a Stop dropped unread, and never answers them", async () => {
		const { client, bot } = await accountWithBot(front, "Stopper");
		await harness.models.script({ forBot: { Stopper: [{ text: "The long answer.", hold: "the long answer" }, "An answer nobody should get."] } });
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId: bot.id, text: "Start the review", requestId: "r-start" });
		await expect.poll(async () => (await requests("Stopper")).length, { timeout: 20_000 }).toBe(1);
		await expect.poll(() => socket.messages(bot.id), { timeout: 10_000 }).toEqual(["user: Start the review"]);
		const started = socket.view(bot.id)!.entries.find((entry) => entry.kind === "message")!;
		socket.send({ type: "submit", botId: bot.id, text: "Then read the tests", requestId: "r-later", later: true, replyTo: started.id, quote: "review" });
		socket.send({ type: "submit", botId: bot.id, text: "Use the new branch", requestId: "r-steer" });
		await expect.poll(async () => (await harness.database.query("SELECT 1 FROM bot_inputs WHERE bot_id = $1", [bot.id])).rowCount, { timeout: 10_000 }).toBe(0);
		socket.send({ type: "stop", botId: bot.id });
		const events = () => socket.view(bot.id)?.entries.filter((entry) => entry.kind === "event" && !entry.text.includes("has sent nothing for"));
		await expect.poll(events, { timeout: 10_000 }).toMatchObject([{ text: "Stopped before reading “Then read the tests” and “Use the new branch”.", unread: ["r-later", "r-steer"] }]);
		socket.send({ type: "submit", botId: bot.id, text: "And now?", requestId: "r-now" });
		await expect.poll(() => socket.messages(bot.id), { timeout: 20_000 }).toEqual(["user: Start the review", "user: And now?", "assistant: An answer nobody should get."]);
		socket.send({ type: "stop", botId: bot.id });
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		expect(events()).toHaveLength(1);
		socket.ws.close();
	}, 60_000);

	it("pins messages newest first, once each, up to the limit, and a fresh start clears them", async () => {
		const { client, bot } = await accountWithBot(front, "Pinner");
		const pins = async () => (await json<{ pins: PinnedMessage[] }>(await client.get(`/api/bots/${bot.id}/pins`))).pins;
		expect(await pins()).toEqual([]);
		const pin = (entryId: string, text: string) => client.post(`/api/bots/${bot.id}/pins`, { entryId, text, mine: false, at: 1_000 });
		await json(await pin("e1", "The launch is on   Friday.\nBring the deck."));
		await json(await pin("e2", "Second"));
		await json(await pin("e1", "The launch is on Friday."));
		expect((await pins()).map((entry) => [entry.entryId, entry.text])).toEqual([
			["e1", "The launch is on Friday."],
			["e2", "Second"],
		]);
		expect((await json<{ pins: PinnedMessage[] }>(await client.delete(`/api/bots/${bot.id}/pins/e2`))).pins.map((entry) => entry.entryId)).toEqual(["e1"]);
		for (let i = 0; i < PINS_MAX + 2; i++) await json(await pin(`many${i}`, `Pin ${i}`));
		expect(await pins()).toHaveLength(PINS_MAX);
		expect((await pins())[0]!.entryId).toBe(`many${PINS_MAX + 1}`);
		await json(await client.post(`/api/bots/${bot.id}/clear`, {}));
		expect(await pins()).toEqual([]);
	}, 60_000);

	it("starts the chat again: nothing older shows, the old question is closed, and the next answer stands alone", async () => {
		const { client, bot } = await accountWithBot(front, "Clearer");
		await harness.models.script({
			forBot: { Clearer: [{ tool: "ask_owner", args: { question: "Tea or coffee?", choices: ["Tea", "Coffee"] } }, "A fresh hello."] },
		});
		const first = await run(client, bot.id, "what should I drink", "r-1");
		expect(first.view(bot.id)!.entries.map((entry) => (entry.kind === "message" ? entry.text : `card:${entry.kind === "card" ? entry.card.type : ""}`))).toEqual([
			"what should I drink",
			"card:question",
		]);
		first.ws.close();
		const waiting = async () => (await json<{ items: InboxItem[] }>(await client.get("/api/inbox"))).items.some((item) => item.kind === "question" && !item.done);
		expect(await waiting()).toBe(true);
		await json(await client.post(`/api/bots/${bot.id}/clear`, {}));
		const history = await json<ConversationView>(await client.post(`/api/bots/${bot.id}/history`, {}));
		expect(history.entries).toEqual([]);
		expect(await waiting()).toBe(false);
		const socket = await run(client, bot.id, "hello again", "r-2");
		expect(socket.view(bot.id)!.entries.flatMap((entry) => (entry.kind === "message" ? [entry.text] : []))).toEqual(["hello again", "A fresh hello."]);
		expect((await requests("Clearer")).at(-1)!.recent).not.toContain("what should I drink");
		socket.ws.close();
	}, 90_000);

	it("saves or discards a skill draft from its card", async () => {
		const { client, accountId, bot } = await accountWithBot(front, "Drafter");
		const draft = { name: "Weekly report", description: "How I write it", content: "1. Gather. 2. Write." };
		const kept = await card(accountId, bot.id, { type: "skill-draft", draft, state: "draft" } as Card);
		const dropped = await card(accountId, bot.id, { type: "skill-draft", draft, state: "draft" } as Card);
		const skill = await json<{ name: string; scope: string; botId: string }>(await client.post(`/api/bots/${bot.id}/entries/${kept}/save-skill`, draft));
		expect(skill).toMatchObject({ name: "Weekly report", scope: "bot", botId: bot.id });
		await json(await client.post(`/api/bots/${bot.id}/entries/${dropped}/discard-skill`, {}));
		const states = Object.fromEntries((await cardsOf(accountId, bot.id)).map((entry) => [entry.id, (entry.card as { state?: string }).state]));
		expect(states).toMatchObject({ [kept]: "saved", [dropped]: "discarded" });
		for (const answered of [kept, dropped]) expect((await client.post(`/api/bots/${bot.id}/entries/${answered}/save-skill`, draft)).status).toBe(409);
		expect((await client.post(`/api/bots/${bot.id}/entries/${kept}/discard-skill`, {})).status).toBe(409);
		expect((await cardsOf(accountId, bot.id)).find((entry) => entry.id === kept)!.card).toMatchObject({ state: "saved" });
		const other = await card(accountId, bot.id, { type: "run-setup", skill: "x" });
		expect((await client.post(`/api/bots/${bot.id}/entries/${other}/discard-skill`, {})).status).toBe(400);
	}, 60_000);

	it("a requested secret is sealed in the vault and the bot hears that it was added, never the value", async () => {
		const { client, accountId, bot } = await accountWithBot(front, "Asker");
		await harness.models.script({ forBot: { Asker: ["Thanks, signing in now.", "Fine, I will go without."] } });
		const asked = await card(accountId, bot.id, { type: "secret-request", name: "Shop login", origin: "https://shop.example", kind: "login", state: "open" });
		await json(await client.post(`/api/bots/${bot.id}/entries/${asked}/secret`, { value: "hunter2-secret" }));
		await expect.poll(async () => (await requests("Asker")).length, { timeout: 20_000 }).toBeGreaterThan(0);
		const told = (await requests("Asker")).at(-1)!.recent;
		expect(told).toContain("Shop login");
		expect(told).not.toContain("hunter2-secret");
		const items = await db().account(accountId, (sql) => vaultList(sql));
		expect(items.map((item) => item.name)).toContain("Shop login");
		expect(JSON.stringify(items)).not.toContain("hunter2-secret");
		const declined = await card(accountId, bot.id, { type: "secret-request", name: "Bank PIN", origin: "https://bank.example", kind: "login", state: "open" });
		await json(await client.post(`/api/bots/${bot.id}/entries/${declined}/secret`, {}));
		const states = Object.fromEntries((await cardsOf(accountId, bot.id)).map((entry) => [entry.id, (entry.card as { state?: string }).state]));
		expect(states).toMatchObject({ [asked]: "saved", [declined]: "dismissed" });
		const again = (id: string) => client.post(`/api/bots/${bot.id}/entries/${id}/secret`, { value: "hunter3-secret" });
		const [saved, dismissed] = [await again(asked), await again(declined)];
		expect([saved.status, dismissed.status]).toEqual([409, 409]);
		expect(await saved.text()).toContain("change it in Settings, Vault");
		expect(await dismissed.text()).not.toContain("Vault");
	}, 60_000);

	it("the bot's own settings change shows as a card, and Undo on it restores the settings", async () => {
		const { client, accountId, bot } = await accountWithBot(front, "Shifter");
		await json(await client.patch(`/api/bots/${bot.id}`, { purpose: "Books tables" }));
		await harness.models.script({ forBot: { Shifter: [{ tool: "update_bot", args: { purpose: "Plans trips" } }, "Updated."] } });
		(await run(client, bot.id, "You plan trips now.", "r-shift")).ws.close();
		const change = (await cardsOf(accountId, bot.id)).find((entry) => entry.card.type === "settings-change")!;
		expect(change.card).toMatchObject({ field: "purpose", before: "Books tables", after: "Plans trips", undone: false });
		expect((await json<Bot>(await client.get(`/api/bots/${bot.id}`))).purpose).toBe("Plans trips");
		const undone = await json<Bot>(await client.post(`/api/bots/${bot.id}/entries/${change.id}/undo`, {}));
		expect(undone.purpose).toBe("Books tables");
		expect((await json<Bot>(await client.post(`/api/bots/${bot.id}/entries/${change.id}/undo`, {}))).purpose).toBe("Books tables");
		expect((await cardsOf(accountId, bot.id)).find((entry) => entry.id === change.id)!.card).toMatchObject({ undone: true });
	}, 60_000);

	it("Undo on a settings card takes back that change only, and never a later one of the bot or the owner", async () => {
		const { client, accountId, bot } = await accountWithBot(front, "Undoer");
		const patch = async (change: Partial<Bot>) => json(await client.patch(`/api/bots/${bot.id}`, change));
		const undo = (id: string) => client.post(`/api/bots/${bot.id}/entries/${id}/undo`, {});
		const now = async () => json<Bot>(await client.get(`/api/bots/${bot.id}`));
		const cards = async () => (await cardsOf(accountId, bot.id)).filter((entry) => entry.card.type === "settings-change");
		const change = async (args: Record<string, unknown>, requestId: string) => {
			await harness.models.script({ forBot: { Undoer: [{ tool: "update_bot", args }, "Updated."] } });
			(await run(client, bot.id, `Change it, ${requestId}.`, requestId)).ws.close();
			return (await cards()).at(-1)!.id;
		};
		await patch({ purpose: "Books tables" });
		const first = await change({ purpose: "Plans trips" }, "r-undo-1");
		const second = await change({ instructions: "Be brief." }, "r-undo-2");
		await patch({ notify: "never" });
		expect((await undo(first)).status).toBe(200);
		expect(await now()).toMatchObject({ purpose: "Books tables", instructions: "Be brief." });
		expect((await cards()).map((entry) => (entry.card as { undone: boolean }).undone)).toEqual([true, false]);
		const version = (await now()).instructionsVersion;
		expect((await undo(second)).status).toBe(200);
		expect(await now()).toMatchObject({ purpose: "Books tables", instructions: "", instructionsVersion: version + 1 });
		const third = await change({ purpose: "Plans trips" }, "r-undo-3");
		await patch({ purpose: "Plans parties" });
		const refused = await undo(third);
		expect(refused.status).toBe(409);
		expect(await refused.text()).toContain("changed again");
		expect((await now()).purpose).toBe("Plans parties");
		expect(((await cards()).at(-1)!.card as { undone: boolean }).undone).toBe(false);
		const old = await card(accountId, bot.id, { type: "settings-change", field: "purpose", before: "Books tables", after: "Plans parties", undone: false });
		const cannot = await undo(old);
		expect([cannot.status, await cannot.text()]).toEqual([409, expect.stringContaining("before an update")]);
		const fourth = await change({ purpose: "Plans weddings", approvals: "ask" }, "r-undo-4");
		expect((await cards()).find((entry) => entry.id === fourth)!.card).toMatchObject({ field: "purpose, approvals" });
	}, 90_000);

	it("previews links and serves site icons to signed-in owners only, never from private hosts", async () => {
		expect(decodeEntities("Join the world&#39;s most widely adopted &amp; trusted &#x2014; &quot;platform&quot;")).toBe(
			"Join the world's most widely adopted & trusted — \"platform\"",
		);
		expect(decodeEntities("&bogus; &#0; stays")).toBe("&bogus; &#0; stays");
		const { client } = await accountWithBot(front, "Linker");
		expect(await json(await client.post("/api/link-preview", { url: "http://127.0.0.1:1/x" }))).toEqual({ site: "127.0.0.1:1" });
		expect((await client.post("/api/link-preview", { url: "not a url" })).status).toBe(400);
		expect((await fetch(`${front}/api/favicon/github.com`)).status).toBe(401);
		for (const host of ["localhost", "127.0.0.1", "10.0.0.1"]) expect((await client.get(`/api/favicon/${host}`)).status).toBe(404);
		expect((await client.get("/api/favicon/a_b")).status).toBe(404);
	}, 60_000);
});
