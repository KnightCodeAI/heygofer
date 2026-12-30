import { isOutside } from "@heygofer/core/approvals";
import { setMeta } from "@heygofer/core/bots";
import { scopedDatabase } from "@heygofer/db";
import { createTestDatabase, type TestDatabase, testServerUrl } from "@heygofer/db/testing";
import type { Database } from "@heygofer/ports";
import { type Harness, LiveDoc } from "@knightcode/durable";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { OTHERS_KEY, ownerSpoke, RUN_KEY } from "../src/bots/actions.ts";
import { noteWhoSpeaks, waitsForOtherChat } from "../src/channels/turn-chats.ts";
import type { RunningBot } from "../src/runs/index.ts";

const ACCOUNT = "acct-turns";
const BOT = "turns";

describe.skipIf(!testServerUrl)("who a turn belongs to", () => {
	let testDatabase: TestDatabase;
	let pool: pg.Pool;
	let database: Database;
	let run: { inputs: number[] } | undefined;
	let kept: { id: number; mode: string }[] = [];
	const bot = {
		accountId: ACCOUNT,
		botId: BOT,
		harness: {
			root: async () => ({ id: 1 }),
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
		await database.account(ACCOUNT, (sql) => setMeta(sql, ACCOUNT, BOT, "status", "idle"));
	});

	afterAll(async () => {
		await pool?.end();
		await testDatabase?.drop();
	});

	it("keeps a room's outside mark on the turn that has just begun when the owner writes", async () => {
		await noteWhoSpeaks(database, bot, ["channel"]);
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
		await noteWhoSpeaks(database, bot, ["channel"]);
		run = { inputs: [2] };
		await noteWhoSpeaks(database, bot, []);
		expect(await marked()).toEqual([true, true]);
		run = undefined;
		kept = [{ id: 3, mode: "steer" }];
		await noteWhoSpeaks(database, bot, []);
		expect(await marked()).toEqual([true, true]);
		kept = [];
		await noteWhoSpeaks(database, bot, []);
		expect(await marked()).toEqual([false, false]);
	});
});
