import { readFileSync } from "node:fs";
import { isOutside, markOutside } from "@heygofer/core/approvals";
import { meta, setMeta } from "@heygofer/core/bots";
import { cardsEnded, cardTurn, replyAfterCard } from "@heygofer/core/channels";
import { ROUTINE_RUN_ENTRY } from "@heygofer/core/threads";
import { scopedDatabase } from "@heygofer/db";
import { createTestDatabase, type TestDatabase, testServerUrl } from "@heygofer/db/testing";
import type { Database, Sql } from "@heygofer/ports";
import { AssistantEntry, type Harness, LiveDoc } from "@knightcode/durable";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { noteCard, ownerSpoke } from "../src/bots/actions.ts";
import { claimBeside, lockLane } from "../src/bots/lane.ts";
import { noteWhoSpeaks, waitsForOtherChat } from "../src/channels/turn-chats.ts";
import {
	COMPUTER_ALLOWED_KEY,
	MARKED_UNTIL,
	chainOf,
	keepForCards,
	markFromOthers,
	OTHERS_KEY,
	RUN_KEY,
} from "../src/channels/turn-marks.ts";
import type { RunningBot } from "../src/runs/index.ts";
import type { BotInput } from "../src/runs/wake.ts";

const ACCOUNT = "acct-turns";
const BOT = "turns";

describe.skipIf(!testServerUrl)("who a turn belongs to", () => {
	let testDatabase: TestDatabase;
	let pool: pg.Pool;
	let database: Database;
	let run: { inputs: number[] } | undefined;
	let kept: { id: number; mode: string }[] = [];
	let entries: { id: number; kind: string }[] = [];
	const bot = {
		accountId: ACCOUNT,
		botId: BOT,
		harness: {
			root: async () => ({ id: 1, entries: async () => ({ items: entries }) }),
			commit: async (work: (tx: { submissionByRequest(): undefined }) => unknown) =>
				work({ submissionByRequest: () => undefined }),
			snapshot: async (doc: unknown) => (doc === LiveDoc ? { run } : { items: kept }),
		} as unknown as Harness,
	} as RunningBot;
	const marked = () =>
		database.account(ACCOUNT, async (sql) => [
			await isOutside(sql, BOT, RUN_KEY),
			await isOutside(sql, BOT, OTHERS_KEY),
		]);
	const says = (input: Partial<Extract<BotInput, { content: unknown }>>) =>
		noteWhoSpeaks(database, bot, { requestId: "said", content: "Hello", ...input });
	const mark = (key: string) => database.account(ACCOUNT, (sql) => markOutside(sql, ACCOUNT, BOT, key, "web"));
	const mayUseComputer = () => database.account(ACCOUNT, (sql) => isOutside(sql, BOT, COMPUTER_ALLOWED_KEY));
	const asks = (...cards: string[]) => noteCard({ database }, ACCOUNT, BOT, cards);
	const actionAsked = async (sql: Sql, id: string, card: string, tool: string, answer: string, state: string) => {
		await sql.query(
			"INSERT INTO approvals (id, account_id, bot_id, action_id, action, digest, policy_version, state, expires_at, created_at) VALUES ($1, $2, $3, $4, '{}', '', 0, $5, 0, 0)",
			[card, ACCOUNT, BOT, id, answer],
		);
		await sql.query(
			"INSERT INTO actions (id, account_id, bot_id, intent, approval_id, state, created_at) VALUES ($1, $2, $3, $4, $5, $6, 0)",
			[id, ACCOUNT, BOT, JSON.stringify({ tool, title: id, args: {} }), card, state],
		);
	};
	const keptForCards = () =>
		database.account(ACCOUNT, async (sql) =>
			(
				await sql.query<{ key: string }>(
					"SELECT key FROM bot_meta WHERE bot_id = $1 AND key LIKE 'card_turn:%' UNION ALL SELECT run_id FROM provenance WHERE bot_id = $1 AND run_id NOT IN ($2, $3, $4) ORDER BY 1",
					[BOT, RUN_KEY, OTHERS_KEY, COMPUTER_ALLOWED_KEY],
				)
			).rows.map((row) => row.key),
		);

	beforeAll(async () => {
		testDatabase = await createTestDatabase();
		const owner = new pg.Client({ connectionString: testDatabase.ownerUrl });
		await owner.connect();
		await owner.query("INSERT INTO accounts (id, workspace_id, created_at) VALUES ($1, $1, 0)", [ACCOUNT]);
		await owner.query("INSERT INTO bots (id, account_id, name, purpose, created_at) VALUES ($1, $2, $1, '', 0)", [
			BOT,
			ACCOUNT,
		]);
		await owner.end();
		pool = new pg.Pool({ connectionString: testDatabase.runtimeUrl, max: 2 });
		database = scopedDatabase(pool);
	}, 120_000);

	beforeEach(async () => {
		run = undefined;
		kept = [];
		entries = [];
		await database.account(ACCOUNT, async (sql) => {
			for (const table of ["bot_meta", "provenance", "actions", "approvals", "host_entries", "bot_inputs"])
				await sql.query(`DELETE FROM ${table} WHERE bot_id = $1`, [BOT]);
			await setMeta(sql, ACCOUNT, BOT, "status", "idle");
		});
	});

	afterAll(async () => {
		await pool?.end();
		await testDatabase?.drop();
	});

	it("keeps a room's outside mark on the turn that has just begun when the owner writes", async () => {
		await says({ outside: "channel" });
		run = { inputs: [2] };
		await ownerSpoke(database, ACCOUNT, BOT, "When is my salary due?");
		expect(await marked()).toEqual([true, true]);
	});

	it("lets words join a turn only when its answer goes to the same reader", async () => {
		const chats = {
			"the owner's private chat": { channel: "telegram", externalChat: "1", mode: "direct" },
			"a room": { channel: "telegram", externalChat: "-2", mode: "mentions" },
			"another room": { channel: "slack", externalChat: "T1:C1", mode: "all" },
			"a mail": { channel: "email", externalChat: "ann@example.com", mode: "direct" },
			"another mail": { channel: "email", externalChat: "bob@example.com", mode: "direct" },
			"an API task": { channel: "api", externalChat: "task-1", mode: "direct" },
			"another API task": { channel: "api", externalChat: "task-2", mode: "direct" },
		};
		const bots = ["another bot", "a third bot"];
		const names = ["the app or a routine", ...Object.keys(chats), ...bots];
		await database.account(ACCOUNT, async (sql) => {
			for (const [name, link] of Object.entries(chats))
				for (const [id, submission] of [
					[`in ${name}`, String(names.indexOf(name))],
					[`new in ${name}`, null],
				])
					await sql.query(
						"INSERT INTO channel_replies (request_id, account_id, bot_id, submission_id, link, created_at) VALUES ($1, $2, $3, $4, $5, 0)",
						[id, ACCOUNT, BOT, submission, JSON.stringify(link)],
					);
			for (const name of bots)
				for (const [id, submission] of [
					[`in ${name}`, String(names.indexOf(name))],
					[`new in ${name}`, null],
				])
					await sql.query(
						"INSERT INTO bot_requests (request_id, account_id, bot_id, submission_id, from_bot, message_id, hop) VALUES ($1, $2, $3, $4, $5, 'm', 1)",
						[id, ACCOUNT, BOT, submission, name],
					);
		});
		const joins = async (turn: string, words: string, behind = false) => {
			run = { inputs: [names.indexOf(turn)] };
			return !(await waitsForOtherChat(database, bot, { requestId: `new in ${words}`, content: "Hello" }, behind));
		};
		const joining: string[] = [];
		for (const turn of names)
			for (const words of names) if (turn !== words && (await joins(turn, words))) joining.push(`${turn} < ${words}`);
		expect(joining).toEqual([
			"the app or a routine < the owner's private chat",
			"the owner's private chat < the app or a routine",
		]);
		for (const words of names) {
			expect(await joins(words, words)).toBe(true);
			expect(await joins(words, words, true)).toBe(names.indexOf(words) < 2);
		}
	});

	it("keeps the mark of what the owner forwarded when their next words join that turn", async () => {
		await says({ outside: "channel" });
		run = { inputs: [2] };
		await says({ outside: null });
		expect(await marked()).toEqual([true, true]);
		run = undefined;
		kept = [{ id: 3, mode: "steer" }];
		await says({ outside: null });
		expect(await marked()).toEqual([true, true]);
		kept = [];
		await says({ outside: null });
		expect(await marked()).toEqual([false, false]);
	});

	it("starts the turn after a card from clean marks, and gives it those of the turn that asked", async () => {
		await says({ outside: "channel" });
		await asks("card-a");
		await says({ outside: "bot" });
		await mark(COMPUTER_ALLOWED_KEY);
		await says({ requestId: "card:card-a", afterCard: "card-a" });
		expect([await marked(), await mayUseComputer()]).toEqual([[true, true], false]);

		await says({ outside: null });
		await asks("card-owner");
		await says({ outside: "channel" });
		await says({ requestId: "card:card-owner", afterCard: "card-owner" });
		expect(await marked()).toEqual([false, false]);
	});

	it("keeps what the asking turn read after its card, and what the first of two chats read after the answer", async () => {
		await says({ outside: null });
		await asks("card-read");
		await mark(RUN_KEY);
		await says({ outside: null });
		expect(await marked()).toEqual([false, false]);
		await says({ requestId: "card:card-read", afterCard: "card-read" });
		expect(await marked()).toEqual([true, false]);

		await says({ outside: null });
		await asks("card-both");
		await says({ outside: null });
		await says({ requestId: "card:card-both", afterCard: "card-both" });
		await database.account(ACCOUNT, (sql) => markFromOthers(sql, ACCOUNT, BOT, "email"));
		await says({ requestId: "card:card-both:7", afterCard: "card-both" });
		expect(await marked()).toEqual([true, true]);
	});

	it("gives the turn that the owner's words start the marks of every question they answered", async () => {
		await says({ outside: null });
		await asks("question-clean");
		await says({ outside: "channel" });
		await asks("question-marked");
		await says({ outside: null });
		await says({ outside: null, answers: ["question-clean"] });
		expect(await marked()).toEqual([false, false]);
		await says({ outside: null, answers: ["question-clean", "question-marked"] });
		expect(await marked()).toEqual([true, true]);
	});

	it("keeps the marks of a routine that starts beside the chat while the owner's turn begins", async () => {
		await says({ outside: "channel" });
		let saying: Promise<unknown> | undefined;
		await database.account(ACCOUNT, async (sql) => {
			await lockLane(sql, BOT);
			expect(
				await claimBeside(sql, ACCOUNT, BOT, { requestId: "routine:1", routineId: "r-1", name: "Hook watch" }),
			).toBe(true);
			await markFromOthers(sql, ACCOUNT, BOT, "web");
			saying = says({ outside: null });
			await Promise.race([saying, new Promise((resolve) => setTimeout(resolve, 500))]);
		});
		await saying;
		expect(await marked()).toEqual([true, true]);
	});

	it("leaves the marks alone for a note whose card it does not know, and for one that joins a turn", async () => {
		await says({ outside: "channel" });
		await says({ requestId: "control-back:1", afterCard: "1" });
		expect(await marked()).toEqual([true, true]);
		await asks("card-joins");
		await says({ outside: null });
		await mark(RUN_KEY);
		run = { inputs: [2] };
		await says({ requestId: "card:card-joins", afterCard: "card-joins" });
		expect(await marked()).toEqual([true, true]);
	});

	it("keeps a card's marks until the turn after it is admitted, and no longer than the card", async () => {
		await says({ outside: "channel" });
		await asks("approval-x", "action-x");
		await asks("card-denied");
		await says({ requestId: "action-done:action-x", afterCard: "action-x" });
		await says({ outside: null });
		await says({ requestId: "action-done:action-x", afterCard: "action-x" });
		expect(await marked()).toEqual([true, true]);
		expect(await keptForCards()).toEqual(["card_turn:action-x", "card_turn:approval-x", "card_turn:card-denied"]);
		await database.account(ACCOUNT, async (sql) => {
			await actionAsked(sql, "action-x", "approval-x", "email.send", "allowed", "sent");
			expect(await replyAfterCard(sql, BOT, "action-x", "9")).toBe("answered");
			await cardsEnded(sql, BOT, ["card-denied"]);
		});
		expect(await keptForCards()).toEqual([]);
	});

	it("gives the turn after a computer card the computer only when the owner allowed that card", async () => {
		const asked = async (id: string, tool: string, approval: string, action: string) => {
			await database.account(ACCOUNT, (sql) => actionAsked(sql, id, `approval-${id}`, tool, approval, action));
			await says({ outside: "channel" });
			await asks(`approval-${id}`, id);
			await says({ outside: null });
		};
		const after = async (card: string) => {
			await says({ requestId: `note:${card}`, afterCard: card });
			return mayUseComputer();
		};
		await asked("allowed", "computer.use", "allowed", "unknown");
		await asked("denied", "computer.use", "denied", "pending");
		await asked("expired", "computer.use", "expired", "pending");
		await asked("waits", "computer.use", "pending", "pending");
		await asked("failed", "computer.use", "allowed", "failed");
		await asked("mail", "email.send", "allowed", "sent");
		expect(await after("allowed")).toBe(true);
		for (const card of ["denied", "expired", "waits", "failed", "mail", "approval-allowed", "approval-denied"])
			expect([card, await after(card)]).toEqual([card, false]);
	});

	it("keeps the computer for the turn after a second card, but not beside marks nobody allowed it for", async () => {
		const strangers = async (...cards: string[]) => {
			await says({ outside: "channel" });
			await asks(...cards);
			await says({ outside: null });
		};
		const allowed = async (...cards: string[]) => {
			await says({ outside: "channel" });
			await mark(COMPUTER_ALLOWED_KEY);
			await asks(...cards);
			await says({ outside: null });
		};
		await allowed("login", "reused");
		await says({ requestId: "card:login", afterCard: "login" });
		expect([await marked(), await mayUseComputer()]).toEqual([[true, true], true]);
		await says({ outside: null });
		expect(await mayUseComputer()).toBe(false);

		await strangers("theirs");
		await allowed("mine");
		for (const answers of [
			["mine", "theirs"],
			["theirs", "mine"],
		]) {
			await says({ outside: null, answers });
			expect([await marked(), await mayUseComputer()]).toEqual([[true, true], false]);
		}
		await says({ outside: null });
		await strangers("reused");
		await says({ requestId: "card:reused", afterCard: "reused" });
		expect([await marked(), await mayUseComputer()]).toEqual([[true, true], false]);
	});

	it("gives a card the owner pressed for no marks of the turn that happens to run", async () => {
		const chain = { hop: 2, intent: "request" } as const;
		await says({ outside: "bot", chain });
		await noteCard({ database, pressedByOwner: true }, ACCOUNT, BOT, ["pressed-approval", "pressed"]);
		await asks("asked");
		await noteCard({ database, pressedByOwner: true }, ACCOUNT, BOT, ["asked"]);
		await says({ requestId: "action-failed:pressed", afterCard: "pressed" });
		expect(await marked()).toEqual([false, false]);
		await says({ requestId: "card:asked", afterCard: "asked" });
		expect(await marked()).toEqual([true, true]);
	});

	it("answers a card while others hold the marks of two cards, without a deadlock", async () => {
		await asks("b-second", "a-first");
		let noting: Promise<void> | undefined;
		await database.account(ACCOUNT, async (sql) => {
			await cardTurn(sql, BOT, "a-first");
			noting = says({ requestId: "card:b-second", afterCard: "b-second" });
			await Promise.race([noting, new Promise((resolve) => setTimeout(resolve, 500))]);
			await cardTurn(sql, BOT, "b-second");
		});
		await noting;
		expect(await keptForCards()).toEqual(["card_turn:a-first", "card_turn:b-second"]);
	});

	it("starts the turn after a card from before the update as if somebody else had asked", async () => {
		const migration = readFileSync(
			new URL("../../db/prisma/migrations/0080_cards_before_kept_marks/migration.sql", import.meta.url),
			"utf8",
		);
		const card = (id: string, card: object) =>
			database.account(ACCOUNT, (sql) =>
				sql.query("INSERT INTO host_entries (id, account_id, bot_id, created_at, entry) VALUES ($1, $2, $3, 0, $4)", [
					id,
					ACCOUNT,
					BOT,
					JSON.stringify({ kind: "card", id, createdAt: 0, card }),
				]),
			);
		await card("open-question", { type: "question", question: "Which?" });
		await card("answered-question", { type: "question", question: "Which?", answer: "This" });
		await card("open-login", { type: "secret-request", state: "open" });
		await card("saved-login", { type: "secret-request", state: "saved" });
		await card("noted-login", { type: "secret-request", state: "saved" });
		await card("open-takeover", { type: "takeover", state: "active" });
		await card("a-page", { type: "page" });
		await database.account(ACCOUNT, async (sql) => {
			await actionAsked(sql, "old-computer", "old-computer-card", "computer.use", "pending", "pending");
			await actionAsked(sql, "old-send", "old-send-card", "email.send", "allowed", "pending");
			await actionAsked(sql, "old-sending", "old-sending-card", "email.send", "allowed", "unknown");
			await sql.query("UPDATE actions SET sending_until = 1 WHERE id = 'old-sending'");
			await actionAsked(sql, "old-sent", "old-sent-card", "email.send", "allowed", "sent");
			await actionAsked(sql, "old-denied", "old-denied-card", "email.send", "denied", "pending");
			await actionAsked(sql, "old-retried", "old-retried-card", "bot.use_app", "allowed", "unknown");
			await sql.query("UPDATE actions SET approved_at = $1 WHERE id = 'old-retried'", [Date.now() - 60_000]);
			await actionAsked(sql, "old-lost", "old-lost-card", "email.send", "allowed", "unknown");
			await sql.query("UPDATE actions SET approved_at = 1 WHERE id = 'old-lost'");
			for (const [id, input] of Object.entries({
				old: { requestId: "card:noted-login", afterCard: "noted-login", content: "Saved." },
				oldest: {
					requestId: "app-result:saved-login",
					content: 'It said "afterCard":true}',
					whenBusy: "followUp",
					afterCard: true,
				},
			}))
				await sql.query("INSERT INTO bot_inputs (id, account_id, bot_id, input) VALUES ($1, $2, $3, $4)", [
					id,
					ACCOUNT,
					BOT,
					JSON.stringify(input),
				]);
		});
		await mark("current-run:old-computer");
		await mark("current-run:others:old-computer");
		await says({ outside: "channel" });
		await asks("asked-since");
		await says({ outside: null });
		const owner = new pg.Client({ connectionString: testDatabase.ownerUrl });
		await owner.connect();
		await owner.query(migration).finally(() => owner.end());
		expect(await keptForCards()).toEqual(
			[
				"asked-since",
				"noted-login",
				"old-computer",
				"old-computer-card",
				"old-retried",
				"old-retried-card",
				"old-send",
				"old-send-card",
				"old-sending",
				"old-sending-card",
				"open-login",
				"open-question",
				"open-takeover",
			].map((id) => `card_turn:${id}`),
		);
		const {
			rows: [oldest],
		} = await database.account(ACCOUNT, (sql) =>
			sql.query<{ input: string }>("SELECT input FROM bot_inputs WHERE id = 'oldest'"),
		);
		const answer = JSON.parse(oldest!.input) as Parameters<typeof says>[0];
		expect(answer).toEqual({
			requestId: "app-result:saved-login",
			content: 'It said "afterCard":true}',
			whenBusy: "followUp",
			outside: "web",
		});
		await says({ outside: null });
		await says(answer);
		expect([await marked(), await mayUseComputer()]).toEqual([[true, true], false]);
		await says({ outside: null });
		await says({ requestId: "computer-denied:old-computer-card", afterCard: "old-computer-card" });
		expect([await marked(), await mayUseComputer()]).toEqual([[true, true], false]);
	});

	it("counts a turn as another bot's only while that bot's request or its card's answer is worked on", async () => {
		const chain = () =>
			database.account(ACCOUNT, async (sql) => [
				await meta(sql, BOT, "chain_hop"),
				await meta(sql, BOT, "chain_intent"),
			]);
		const asked = { hop: 3, intent: "request" } as const;
		const nobody = [undefined, undefined];
		const asksInItsTurn = (card: string) =>
			database.account(ACCOUNT, async (sql) => keepForCards(sql, ACCOUNT, BOT, [card], await chainOf(sql, BOT)));
		await says({ outside: "bot", chain: asked });
		await asksInItsTurn("card-chain");
		for (const input of [
			{ outside: "channel" },
			{ outside: null },
			{ outside: "web" },
			{ routine: { routineId: "r", run: {}, ownerRequest: "", outside: [] } },
		] as const) {
			await says({ outside: "bot", chain: asked });
			expect(await chain()).toEqual(["3", "request"]);
			await says(input as Parameters<typeof says>[0]);
			expect(await chain()).toEqual(nobody);
		}
		await says({ requestId: "card:card-chain", afterCard: "card-chain" });
		expect(await chain()).toEqual(["3", "request"]);
		await says({ requestId: "finish:1" });
		expect(await chain()).toEqual(["3", "request"]);
		run = { inputs: [2] };
		await says({ outside: "web" });
		expect(await chain()).toEqual(["3", "request"]);
		run = undefined;
		await says({ outside: null });
		await asksInItsTurn("card-own");
		await says({ outside: "bot", chain: asked });
		await says({ requestId: "card:card-own", afterCard: "card-own" });
		expect(await chain()).toEqual(nobody);
	});

	it("marks a note that carries a tool's answer as read, not as somebody else's words", async () => {
		await says({ requestId: "app-result:unknown", afterCard: "unknown", carries: "web" });
		expect(await marked()).toEqual([true, false]);
	});

	it("notes how far a turn with outside text went when its mark goes, past the notes that hold no words", async () => {
		const until = () => database.account(ACCOUNT, (sql) => meta(sql, BOT, MARKED_UNTIL));
		entries = [
			{ id: 6, kind: "routine-result" },
			{ id: 5, kind: AssistantEntry.kind },
		];
		await says({ outside: null });
		expect(await until()).toBeUndefined();
		await says({ outside: "channel" });
		await says({ outside: null });
		expect(await until()).toBe("5");
		entries = [{ id: 9, kind: "routine-result" }, { id: 8, kind: ROUTINE_RUN_ENTRY }, ...entries];
		await says({ outside: "channel" });
		await says({ outside: null });
		expect(await until()).toBe("8");
	});
});
