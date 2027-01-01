import {
	afterWords,
	cardAsked,
	type ChannelLink,
	moveToCardRun,
	pendingReplies,
	recordChannelReply,
	replyAdmitted,
	replyAfterCard,
	runsWaitedOn,
	voiceNotesAnswering,
	waitingOnCard,
	waitingRuns,
	waitOnRunInstead,
} from "@heygofer/core/channels";
import { scopedDatabase } from "@heygofer/db";
import { createTestDatabase, type TestDatabase, testServerUrl } from "@heygofer/db/testing";
import type { Database, Sql } from "@heygofer/ports";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const ACCOUNT = "acct-replies";
const BOT = "replies";
const link: ChannelLink = {
	channel: "telegram",
	externalChat: "7",
	accountId: ACCOUNT,
	botId: BOT,
	mode: "direct",
};

describe.skipIf(!testServerUrl)("the chat that waits for an answer after a card", () => {
	let testDatabase: TestDatabase;
	let owner: pg.Client;
	let pool: pg.Pool;
	let database: Database;
	const inBot = <T>(work: (sql: Sql) => Promise<T>) => database.account(ACCOUNT, work);
	const only = async () => {
		const rows = await inBot((sql) => pendingReplies(sql, BOT));
		expect(rows).toHaveLength(1);
		return rows[0]!;
	};
	const asked = (...cards: string[]) =>
		inBot(async (sql) => {
			const said = { channel: "telegram", externalChat: "7", externalUser: "7", text: "Mail both", messageId: "31" };
			await recordChannelReply(sql, ACCOUNT, "said", link, said as never);
			await replyAdmitted(sql, BOT, "said", "1");
			await cardAsked(sql, BOT, ["1"], cards);
		});
	const wordsSent = async () => {
		const row = await only();
		return inBot((sql) => afterWords(sql, row));
	};
	const answered = (card: string, run: string) => inBot((sql) => replyAfterCard(sql, BOT, card, run));

	beforeAll(async () => {
		testDatabase = await createTestDatabase();
		owner = new pg.Client({ connectionString: testDatabase.ownerUrl });
		await owner.connect();
		await owner.query("INSERT INTO accounts (id, workspace_id, created_at) VALUES ($1, $1, 0)", [ACCOUNT]);
		await owner.query("INSERT INTO bots (id, account_id, name, purpose, created_at) VALUES ($1, $2, $1, '', 0)", [
			BOT,
			ACCOUNT,
		]);
		pool = new pg.Pool({ connectionString: testDatabase.runtimeUrl, max: 4 });
		database = scopedDatabase(pool);
	}, 120_000);

	beforeEach(() => inBot((sql) => sql.query("DELETE FROM channel_replies WHERE bot_id = $1", [BOT])));

	afterAll(async () => {
		await owner?.end();
		await pool?.end();
		await testDatabase?.drop();
	});

	it("still waits for the first of two cards after the second was answered", async () => {
		await asked("bob", "dana");
		expect(await wordsSent()).toBe("over");
		expect(await answered("dana", "2")).toBe("answered");
		expect((await only()).submissionId).toBe("2");
		expect(await wordsSent()).toBe("over");
		expect(await inBot((sql) => waitingOnCard(sql, BOT, "bob"))).toHaveLength(1);
		expect(await answered("bob", "3")).toBe("answered");
		expect(await only()).toMatchObject({ submissionId: "3", cards: [] });
	});

	it("gives the words after an early yes their own name and time, and sends no voice note a second time", async () => {
		await asked("bob");
		await answered("bob", "2");
		const first = await only();
		await inBot((sql) =>
			sql.query(
				"INSERT INTO host_entries (account_id, bot_id, id, entry, created_at) VALUES ($1, $2, 'files-1', $3, $4)",
				[
					ACCOUNT,
					BOT,
					JSON.stringify({ answers: [first.requestId], attachments: [{ id: "f", name: "n", mime: "audio/mpeg" }] }),
					first.createdAt!,
				],
			),
		);
		expect(await wordsSent()).toBe("moved");
		const second = await only();
		expect(second.submissionId).toBe("2");
		expect(second.requestId).not.toBe(first.requestId);
		const notes = (row: typeof first) => inBot((sql) => voiceNotesAnswering(sql, BOT, row.requestId, row.createdAt!));
		expect([(await notes(first)).length, (await notes(second)).length]).toEqual([1, 0]);
	});

	it("sends a voice note with the answer of its own turn, also when that turn ran before the first words were sent", async () => {
		await asked("bob", "dana");
		await answered("bob", "2");
		await answered("dana", "3");
		const tagged = await inBot((sql) => waitingRuns(sql, BOT));
		expect(tagged.toSorted((a, b) => a.run.localeCompare(b.run))).toEqual([
			{ run: "1", answers: "said" },
			{ run: "2", answers: "run:2" },
			{ run: "3", answers: "run:3" },
		]);
		await inBot((sql) => sql.query("DELETE FROM host_entries WHERE bot_id = $1", [BOT]));
		for (const { run, answers } of tagged)
			await inBot((sql) =>
				sql.query("INSERT INTO host_entries (account_id, bot_id, id, entry, created_at) VALUES ($1, $2, $3, $4, $5)", [
					ACCOUNT,
					BOT,
					`files-${run}`,
					JSON.stringify({ answers: [answers], attachments: [{ id: run, name: "n", mime: "audio/mpeg" }] }),
					Date.now(),
				]),
			);
		const sent: string[][] = [];
		do {
			const row = await only();
			const notes = await inBot((sql) =>
				voiceNotesAnswering(sql, BOT, row.requestId, row.createdAt!, row.submissionId),
			);
			sent.push(notes.map((note) => note.id));
		} while ((await wordsSent()) === "moved");
		expect(sent).toEqual([["1"], ["2"], ["3"]]);
	});

	it("waits for the answer of every card that was answered before the bot came to rest", async () => {
		await asked("bob", "dana", "eve");
		await answered("bob", "2");
		await answered("dana", "3");
		await answered("eve", "4");
		expect((await inBot((sql) => runsWaitedOn(sql, BOT))).toSorted()).toEqual(["1", "2", "3", "4"]);
		await inBot((sql) => waitOnRunInstead(sql, BOT, ["4"], "5"));
		const runs: string[] = [];
		do runs.push((await only()).submissionId);
		while ((await wordsSent()) === "moved");
		expect(runs).toEqual(["1", "2", "3", "5"]);
		expect(await inBot((sql) => pendingReplies(sql, BOT))).toEqual([]);
	});

	it("shows one answer for the cards whose turns failed and went on in one run", async () => {
		await asked("bob", "dana", "eve");
		await answered("bob", "2");
		await answered("dana", "3");
		await answered("eve", "4");
		await inBot((sql) => waitOnRunInstead(sql, BOT, ["1", "2", "3", "4"], "5"));
		expect((await only()).submissionId).toBe("5");
		expect(await wordsSent()).toBe("over");
		expect(await inBot((sql) => pendingReplies(sql, BOT))).toEqual([]);
	});

	it("does not take the run that answers for another run to wait on", async () => {
		await asked("bob", "dana");
		await wordsSent();
		await answered("bob", "2");
		await answered("dana", "2");
		const { requestId } = await only();
		expect(await inBot((sql) => moveToCardRun(sql, "channel_replies", BOT, requestId))).toBe("over");
	});

	it("keeps the answer when the yes is admitted while the words are being sent", async () => {
		await asked("bob");
		const row = await only();
		let admitted: Promise<unknown> = Promise.resolve();
		await inBot(async (sql) => {
			await afterWords(sql, row);
			admitted = answered("bob", "2");
			const waits = async () =>
				(
					await owner.query(
						"SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()",
					)
				).rows.length;
			await expect.poll(waits, { timeout: 10_000 }).toBe(1);
		});
		await admitted;
		expect(await only()).toMatchObject({ submissionId: "2", cards: [] });
	});
});
