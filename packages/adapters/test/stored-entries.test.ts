import { entriesBefore, entriesFrom, turnOf } from "@heygofer/core/threads";
import { scopedDatabase } from "@heygofer/db";
import { createTestDatabase, type TestDatabase, testServerUrl } from "@heygofer/db/testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ACCOUNT = "acct-stored-entries";
const SAVED = JSON.stringify({ name: "Dana", total: 7, path: "C:\\x", list: JSON.stringify(["a"]) });
const PICTURE = { type: "image", data: "iVBORw0KGgo".repeat(14_000), mimeType: "image/png" };

describe.skipIf(!testServerUrl)("stored entries", () => {
	let database: TestDatabase;
	let pool: pg.Pool;

	beforeAll(async () => {
		database = await createTestDatabase();
		const owner = new pg.Client({ connectionString: database.ownerUrl });
		await owner.connect();
		await owner.query("INSERT INTO accounts (id, workspace_id, email, created_at) VALUES ($1, $1, $2, 0)", [
			ACCOUNT,
			"stored@example.com",
		]);
		await owner.query("INSERT INTO durable_storages (storage_key, account_id) VALUES ('bot:ada', $1)", [ACCOUNT]);
		const result = (id: number, content: unknown) => ({
			model: [{ role: "toolResult", toolCallId: `call-${id}`, toolName: "browser_snapshot", content, timestamp: id }],
			kind: "knightcode.tool-result",
			id,
			conversationId: 1,
		});
		const records = [
			{
				kind: "knightcode.user",
				id: 1,
				conversationId: 1,
				model: [{ role: "user", content: [{ type: "text", text: 'Look: "data":"kept"' }, PICTURE], timestamp: 1 }],
			},
			result(2, [{ type: "text", text: "Noted: nothing from this run is shown or sent." }]),
			result(3, [{ type: "text", text: "The page" }, PICTURE]),
			result(4, [{ type: "text", text: "A long page. ".repeat(2_000) }]),
			{
				model: [
					{ role: "assistant", content: [{ type: "text", text: "A long answer. ".repeat(1_000) }], timestamp: 5 },
				],
				kind: "knightcode.assistant",
				id: 5,
				conversationId: 1,
			},
			{
				model: [
					{
						role: "assistant",
						content: [
							{ type: "text", text: "A long answer. ".repeat(1_000) },
							{ type: "toolCall", id: "call-6", name: "pages", arguments: { data: SAVED, title: "Dana" } },
							{ type: "toolCall", id: "call-7", name: "pages", arguments: { data: "C:\\", title: '"data":"kept"' } },
						],
						timestamp: 6,
					},
				],
				kind: "knightcode.assistant",
				id: 6,
				conversationId: 1,
			},
		];
		for (const record of records)
			await owner.query(
				"INSERT INTO durable_entries (storage_key, id, conversation_id, head, commit_seq, record) VALUES ('bot:ada', $1, 1, NULL, 0, $2)",
				[record.id, JSON.stringify(record)],
			);
		await owner.end();
		pool = new pg.Pool({ connectionString: database.runtimeUrl, max: 1 });
	}, 120_000);

	afterAll(async () => {
		await pool?.end();
		await database?.drop();
	});

	it("reads what a chat page needs, and leaves pictures and long tool results in the database", async () => {
		const [before, from] = await scopedDatabase(pool).account(ACCOUNT, async (sql) => [
			await entriesBefore(sql, "ada", 7, 10),
			await entriesFrom(sql, "ada", 1, 10),
		]);
		expect(from).toEqual(before);
		expect(from.map((entry) => entry.id)).toEqual([1, 2, 3, 4, 5, 6]);
		expect(from[0]!.model).toMatchObject([
			{
				content: [
					{ type: "text", text: 'Look: "data":"kept"' },
					{ type: "image", data: "" },
				],
				timestamp: 1,
			},
		]);
		expect(JSON.stringify(from[1])).toContain("nothing from this run");
		expect(from.slice(2, 4)).toEqual([
			{ kind: "knightcode.tool-result", id: 3 },
			{ kind: "knightcode.tool-result", id: 4 },
		]);
		expect(JSON.stringify(from[4])).toContain("A long answer. ".repeat(1_000));
	});

	it("keeps a record readable when a tool was given data with quotes and backslashes in it", async () => {
		const [record] = await scopedDatabase(pool).account(ACCOUNT, (sql) => entriesFrom(sql, "ada", 6, 1));
		expect(record!.model).toMatchObject([
			{
				content: [
					{ type: "text" },
					{ arguments: { data: "", title: "Dana" } },
					{ arguments: { data: "", title: '"data":"kept"' } },
				],
			},
		]);
	});

	it("asks whether there is time left before each read of a turn", async () => {
		let asked = 0;
		const read = scopedDatabase(pool).account(ACCOUNT, (sql) =>
			turnOf(sql, "ada", 3, () => {
				if (++asked === 2) throw new Error("out of time");
			}),
		);
		await expect(read).rejects.toThrow("out of time");
	});
});
