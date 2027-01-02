import type { WriteAdapter } from "@heygofer/core/actions";
import { NotesStore } from "@heygofer/core/memory";
import { hostEntries } from "@heygofer/core/threads";
import { FINISH_CHECK_MS } from "@heygofer/adapters";
import { scopedDatabase } from "@heygofer/db";
import { testServerUrl } from "@heygofer/db/testing";
import type { Group, LocalModels } from "@heygofer/protocol";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { accountWithBot, type ApiHarness, openApiHarness, socketTicket, uiSocket } from "./support/api-harness.ts";
import { linkOwnComputer, useOwnModel } from "./support/own-model.ts";

const NOTES = "You keep a bot's long-term notes";
const REVIEW = "You are the skill reviewer for";
const CHECK = "You check whether an assistant finished";
const PREPARE = "You are the skill preparer";

describe.skipIf(!testServerUrl)("the helpers of a bot whose model runs on the owner's computer", () => {
	let harness: ApiHarness;
	let front = "";
	let quick = "";
	let pool: pg.Pool;
	let sent = 0;

	beforeAll(async () => {
		harness = await openApiHarness();
		const mail: WriteAdapter = { id: "email.send", kind: "neither", send: async () => (sent++, { ok: true }) };
		front = (await harness.start({ idleMs: 30_000, adapters: new Map([["email.send", mail]]) })).base;
		quick = (await harness.start({ idleMs: 500 })).base;
		pool = new pg.Pool({ connectionString: harness.database.runtimeUrl, max: 2 });
	}, 180_000);

	afterAll(async () => {
		await pool?.end();
		await harness?.close();
	});

	const open = async (name: string) => {
		const made = await accountWithBot(front, name);
		const botId = made.bot.id;
		await useOwnModel(made.client, harness.models.url, [botId]);
		const computer = await linkOwnComputer(front, made.client, made.accountId);
		const socket = await uiSocket(front, await socketTicket(made.client));
		socket.send({ type: "subscribe", botId });
		await expect.poll(() => socket.view(botId), { timeout: 10_000 }).toBeDefined();
		const note = (key: string) => scopedDatabase(pool).account(made.accountId, (sql) => new NotesStore(sql, made.accountId, botId).get(key));
		const say = async (text: string, answer: string) => {
			socket.send({ type: "submit", botId, text, requestId: `r-${crypto.randomUUID()}` });
			await expect.poll(() => socket.messages(botId), { timeout: 30_000 }).toContain(`assistant: ${answer}`);
		};
		const asked = (what: string) => computer.asked.filter(({ request }) => request.includes(what));
		return { ...made, botId, computer, socket, note, say, asked };
	};
	const learns = (text: string, name: string, body: string) => harness.models.script({ memoryFor: { [text]: JSON.stringify([{ name, description: name, body, type: "preference" }]) } });

	it("saves notes and checks the end of a run on the owner's computer, at no cost, and recalls notes without asking it", async () => {
		const { accountId, botId, computer, socket, note, say, asked } = await open("Homer");
		await harness.models.script({ reset: true, forBot: { Homer: ["Noted, Zed it is."] } });
		await learns("I write all my code in Zed.", "editor", "Uses Zed");
		await scopedDatabase(pool).account(accountId, async (sql) => {
			const notes = new NotesStore(sql, accountId, botId);
			for (let i = 0; i < 8; i++) await notes.write({ name: `code-${i}`, description: `code habit ${i}`, body: `Writes code, habit ${i}.` });
		});
		await say("I write all my code in Zed.", "Noted, Zed it is.");
		expect(asked("Pick the notes")).toEqual([]);
		expect(asked("<recalled-notes>").length).toBeGreaterThan(0);
		await expect.poll(() => note("editor"), { timeout: 30_000 }).toMatchObject({ body: "Uses Zed", type: "preference" });
		expect(asked(CHECK)).toHaveLength(1);
		expect(asked(NOTES)).toHaveLength(1);
		const { rows } = await harness.database.query<{ cost: string }>("SELECT cost FROM usage WHERE bot_id = $1 AND helper AND input > 0", [botId]);
		expect(rows.length).toBeGreaterThanOrEqual(2);
		expect(rows.every((row) => Number(row.cost) === 0)).toBe(true);
		socket.ws.close();
		computer.close();
	}, 90_000);

	it("lets the owner's next message go first: notes under way stop on the computer, and are taken after the next run", async () => {
		const { botId, computer, socket, note, say, asked } = await open("Yielder");
		const failed = vi.spyOn(console, "error");
		await harness.models.script({ reset: true, forBot: { Yielder: ["Zed it is.", "Four."] } });
		computer.holds(NOTES);
		await say("I write all my code in Zed.", "Zed it is.");
		await expect.poll(() => asked(NOTES).map(({ held }) => held), { timeout: 30_000 }).toEqual([true]);
		await learns("I write all my code in Zed.", "editor", "Uses Zed");
		computer.holds(undefined);
		await say("What is two plus two?", "Four.");
		expect(asked(NOTES)[0]).toMatchObject({ held: true, closed: true });
		await expect.poll(() => note("editor"), { timeout: 30_000 }).toMatchObject({ body: "Uses Zed" });
		expect(failed.mock.calls.filter(([said]) => String(said).startsWith(`bot ${botId}`))).toEqual([]);
		failed.mockRestore();
		socket.ws.close();
		computer.close();
	}, 120_000);

	it("keeps the steps of a skill review that had to stop, for the review after the next run", async () => {
		const { accountId, botId, computer, socket, say, asked } = await open("Stepper");
		const step = (name: string) => ({ tool: "set_status", args: { status: name } });
		const proposal = { proposal: { action: "create", name: "Editor setup", description: "Use when setting up an editor", content: "1. Install Zed.", why: "Asked twice." } };
		await harness.models.script({ reset: true, forBot: { Stepper: [...Array.from({ length: 10 }, (_, i) => step(`first ${i + 1}`)), "Set up.", step("second 1"), "Done."], "the skill reviewer for Stepper": [JSON.stringify(proposal)] } });
		computer.holds(REVIEW);
		await say("Set up Zed, my editor.", "Set up.");
		await expect.poll(() => asked(REVIEW).map(({ held }) => held), { timeout: 30_000 }).toEqual([true]);
		computer.holds(undefined);
		await say("One more thing to do please", "Done.");
		expect(asked(REVIEW)[0]).toMatchObject({ held: true, closed: true });
		const drafts = async () => (await scopedDatabase(pool).account(accountId, (sql) => hostEntries(sql, botId))).flatMap((entry) => (entry.kind === "card" && entry.card.type === "skill-draft" ? [entry.card.draft.name] : []));
		await expect.poll(drafts, { timeout: 30_000 }).toEqual(["Editor setup"]);
		const review = asked(REVIEW).at(-1)!.request;
		for (const name of ["first 1", "first 10", "second 1"]) expect(review).toContain(name);
		socket.ws.close();
		computer.close();
	}, 120_000);

	it("skips a helper in one line when the computer goes offline, and does the work after the next run", async () => {
		const { client, accountId, botId, computer, socket, note, say, asked } = await open("Sleeper");
		const failed = vi.spyOn(console, "error");
		const warned = vi.spyOn(console, "warn");
		await harness.models.script({ reset: true, forBot: { Sleeper: ["Tea it is.", "Hello again."] } });
		await learns("I only drink green tea.", "drink", "Drinks green tea");
		computer.holds(NOTES);
		await say("I only drink green tea.", "Tea it is.");
		await expect.poll(() => asked(NOTES).length, { timeout: 30_000 }).toBe(1);
		computer.close();
		const skipped = () => warned.mock.calls.filter(([said]) => String(said).startsWith(`bot ${botId}: notes skipped: `));
		await expect.poll(() => skipped().length, { timeout: 30_000 }).toBe(1);
		expect(skipped()[0]).toHaveLength(1);
		expect(await note("drink")).toBeUndefined();
		await expect.poll(async () => ((await (await client.get("/api/settings/local-models")).json()) as LocalModels).desktopOnline, { timeout: 30_000 }).toBe(false);

		const back = await linkOwnComputer(front, client, accountId);
		await say("I am back at my desk now", "Hello again.");
		await expect.poll(() => note("drink"), { timeout: 30_000 }).toMatchObject({ body: "Drinks green tea" });
		expect(failed.mock.calls.filter(([said]) => String(said).startsWith(`bot ${botId}`))).toEqual([]);
		failed.mockRestore();
		warned.mockRestore();
		socket.ws.close();
		back.close();
	}, 150_000);

	it("says in a sentence that the computer is off when a recording is saved, and asks it for no quick update during a turn", async () => {
		const { client, botId, computer, socket, say, asked } = await open("Recorder");
		await harness.models.script({ reset: true, forBot: { Recorder: [{ tool: "set_status", args: { status: "Comparing the plans" }, delayMs: 1_000 }, { text: "Northwind is cheapest.", delayMs: 7_000 }] } });
		await say("Compare the three gym plans", "Northwind is cheapest.");
		const refused = await harness.database.query("SELECT 1 FROM usage WHERE bot_id = $1 AND helper AND input = 0", [botId]);
		expect(refused.rowCount).toBe(0);
		expect(asked("Compare the three gym plans").length).toBeGreaterThan(0);
		expect(asked("the app sends a short ack in your name")).toEqual([]);

		const { sessionId } = (await (await client.post(`/api/bots/${botId}/teach`, { goal: "open the report" })).json()) as { sessionId: string };
		computer.close();
		await expect.poll(async () => ((await (await client.get("/api/settings/local-models")).json()) as LocalModels).desktopOnline, { timeout: 30_000 }).toBe(false);
		const saved = await client.post(`/api/bots/${botId}/teach/${sessionId}/stop`, {});
		expect(await saved.json()).toEqual({ error: "refused", message: expect.stringMatching(/^Ollama: Your computer (is not reachable|stopped answering)[^{]*$/) });
		socket.ws.close();
	}, 90_000);

	it("answers the owner while the notes left from an earlier run are taken by a bot that has just opened", async () => {
		const { client, accountId, bot } = await accountWithBot(quick, "Opener");
		const second = (await (await client.post("/api/bots", { name: "Neighbour" })).json()) as { id: string };
		await useOwnModel(client, harness.models.url, [bot.id, second.id]);
		const computer = await linkOwnComputer(quick, client, accountId);
		const socket = await uiSocket(quick, await socketTicket(client));
		for (const botId of [bot.id, second.id]) socket.send({ type: "subscribe", botId });
		await expect.poll(() => socket.view(second.id), { timeout: 10_000 }).toBeDefined();
		await harness.models.script({ reset: true, forBot: { Opener: ["Zed it is.", "Four."], Neighbour: ["Hello."] } });
		const notes = () => computer.asked.filter(({ request }) => request.includes(NOTES) && request.includes("in Zed"));
		computer.holds(NOTES);
		socket.send({ type: "submit", botId: bot.id, text: "I write all my code in Zed.", requestId: "opener-1" });
		await expect.poll(() => notes().length, { timeout: 30_000 }).toBe(1);
		socket.send({ type: "submit", botId: second.id, text: "hello there my friend", requestId: "neighbour-1" });
		await expect.poll(() => socket.messages(second.id), { timeout: 30_000 }).toContain("assistant: Hello.");
		expect(notes()[0]).toMatchObject({ closed: true });
		const held = async () => (await harness.database.query("SELECT 1 FROM leases WHERE key = $1 AND expires_at > now()", [`bot:${bot.id}`])).rowCount;
		await expect.poll(held, { timeout: 15_000 }).toBe(0);
		for (const change of ["pause", "resume"]) expect((await client.post(`/api/bots/${bot.id}/${change}`, {})).status).toBe(200);
		await expect.poll(() => notes().length, { timeout: 15_000 }).toBe(2);
		socket.send({ type: "submit", botId: bot.id, text: "What is two plus two?", requestId: "opener-2" });
		await expect.poll(() => socket.messages(bot.id), { timeout: 10_000 }).toContain("assistant: Four.");
		expect(notes()[1]).toMatchObject({ held: true, closed: true });
		socket.ws.close();
		computer.close();
	}, 120_000);

	it("tells the owner that the work is done without waiting long for a slow finish check", async () => {
		const { client, accountId, botId, computer, socket, say, asked } = await open("Slowcheck");
		await client.patch(`/api/bots/${botId}`, { notify: "finish" });
		const real = AbortSignal.timeout.bind(AbortSignal);
		const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => real(ms === FINISH_CHECK_MS ? 1_000 : ms));
		await harness.models.script({ reset: true, forBot: { Slowcheck: ["The list is ready."] } });
		computer.holds(CHECK);
		await say("Write a list of all my open invoices please", "The list is ready.");
		await expect.poll(() => asked(CHECK).map(({ held }) => held), { timeout: 15_000 }).toEqual([true]);
		const pushed = async () => (await harness.database.query("SELECT 1 FROM held_pushes WHERE account_id = $1 AND kind = 'finish'", [accountId])).rowCount;
		await expect.poll(pushed, { timeout: 10_000 }).toBe(1);
		await expect.poll(() => asked(CHECK)[0]?.closed, { timeout: 5_000 }).toBe(true);
		timeout.mockRestore();
		socket.ws.close();
		computer.close();
	}, 90_000);

	it("asks the owner in Auto mode and never lets a model on the owner's computer review an action", async () => {
		const { client, botId, computer, socket, asked } = await open("Asker");
		expect((await client.patch(`/api/bots/${botId}`, { approvals: "auto" })).status).toBe(200);
		await harness.models.script({ reset: true, forBot: { Asker: [{ tool: "send_email", args: { to: "dana@example.com", subject: "Hi", body: "hello Dana" } }] }, forText: { "<owner_request>": '{"decision":"pass"}' } });
		socket.send({ type: "submit", botId, text: "Mail Dana hello", requestId: "r-ask" });
		await expect
			.poll(() => sent || socket.view(botId)?.entries.find((entry) => entry.kind === "card" && entry.card.type === "approval"), { timeout: 30_000 })
			.toMatchObject({ card: { approval: { state: "pending", action: { tool: "email.send" } } } });
		expect(sent).toBe(0);
		expect(asked("You decide whether an AI bot may take one action")).toEqual([]);
		expect(asked("Mail Dana hello").length).toBeGreaterThan(0);
		socket.ws.close();
		computer.close();
	}, 90_000);

	it("stops on the computer what a tool asked of the model when the owner presses Stop", async () => {
		const { botId, computer, socket, asked } = await open("Saver");
		const saved = { name: "Parcel returns", description: "When returning a parcel", content: "1. Open the order." };
		await harness.models.script({ reset: true, forBot: { Saver: [{ tool: "tool_search", args: { query: "save_skill" } }, { tool: "save_skill", args: saved }] } });
		computer.holds(PREPARE);
		socket.send({ type: "submit", botId, text: "Keep how to return a parcel", requestId: "r-save" });
		await expect.poll(() => asked(PREPARE).map(({ held, closed }) => ({ held, closed })), { timeout: 30_000 }).toEqual([{ held: true, closed: false }]);
		socket.send({ type: "stop", botId });
		await expect.poll(() => asked(PREPARE)[0]!.closed, { timeout: 15_000 }).toBe(true);
		socket.ws.close();
		computer.close();
	}, 90_000);

	it("saves no skill unchecked when the bot's own model is gone and a backup model carries on", async () => {
		const { client, botId, computer, socket, say } = await open("Keeper");
		await client.put("/api/settings/backup-models", { models: [{ provider: "fake", modelId: "fake-fast" }] });
		const { servers } = (await (await client.get("/api/settings/local-models")).json()) as LocalModels;
		expect((await client.delete(`/api/settings/local-models/${servers[0]!.id}`)).status).toBe(200);
		const saved = { name: "Parcel returns", description: "When returning a parcel", content: "1. Open the order of Dana Miller, 4 Elm Street." };
		await harness.models.script({ reset: true, forBot: { Keeper: [{ tool: "tool_search", args: { query: "save_skill" } }, { tool: "save_skill", args: saved }, "I could not keep it."] } });
		await say("Keep how to return a parcel", "I could not keep it.");
		const { requests } = (await (await fetch(`${harness.models.url.replace(/\/v1$/, "")}/__requests`)).json()) as { requests: { bot?: string; tool?: string }[] };
		expect(requests.findLast((one) => one.bot === "Keeper")?.tool).toMatch(/^Not saved: the skill could not be checked for personal details\./);
		const { skills } = (await (await client.post("/api/skills/query", { botId })).json()) as { skills: { name: string }[] };
		expect(skills.filter((skill) => skill.name === saved.name)).toEqual([]);
		socket.ws.close();
		computer.close();
	}, 90_000);

	it("answers in a group chat", async () => {
		const { client, botId, computer, socket } = await open("Grouper");
		const other = (await (await client.post("/api/bots", { name: "Second" })).json()) as { id: string };
		const group = (await (await client.post("/api/groups", { name: "Home", memberIds: [botId, other.id], leadId: botId })).json()) as Group;
		await harness.models.script({ reset: true, forBot: { Grouper: ["Here from home."] } });
		socket.send({ type: "subscribe", groupId: group.id });
		await expect.poll(() => socket.groupView(group.id), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", groupId: group.id, text: "@Grouper are you there?", requestId: "r-group" });
		await expect.poll(() => (socket.groupView(group.id)?.entries ?? []).flatMap((entry) => ("text" in entry ? [entry.text] : [])), { timeout: 30_000 }).toContain("Here from home.");
		socket.ws.close();
		computer.close();
	}, 90_000);
});
