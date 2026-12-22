import { scopedDatabase } from "@heygofer/db";
import { createTestDatabase, type TestDatabase, testServerUrl } from "@heygofer/db/testing";
import type { Database } from "@heygofer/ports";
import type { Harness, ToolRegistration } from "@knightcode/durable";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ALONGSIDE, claimBeside, inItsConversation } from "../src/bots/lane.ts";
import { runGrant } from "../src/bots/routines.ts";

const ACCOUNT = "acct-lanes";
const CHAT = 1;
const BESIDE = 5;
const startedBy: Record<number, number> = { 2: CHAT, 3: 2, 6: BESIDE, 7: 6 };

const harness = {
	commit: async (read: (tx: unknown) => unknown) =>
		read({
			conversation: async (id: number) => ({
				id,
				owner: startedBy[id] && { conversationId: startedBy[id], taskId: 0 },
			}),
		}),
} as unknown as Harness;

describe.skipIf(!testServerUrl)("which run a tool call belongs to", () => {
	let testDatabase: TestDatabase;
	let pool: pg.Pool;
	let database: Database;

	beforeAll(async () => {
		testDatabase = await createTestDatabase();
		const owner = new pg.Client({ connectionString: testDatabase.ownerUrl });
		await owner.connect();
		await owner.query("INSERT INTO accounts (id, workspace_id, created_at) VALUES ($1, $1, 0)", [ACCOUNT]);
		for (const id of ["lanes", "claims"])
			await owner.query("INSERT INTO bots (id, account_id, name, purpose, created_at) VALUES ($1, $2, $1, '', 0)", [
				id,
				ACCOUNT,
			]);
		await owner.end();
		pool = new pg.Pool({ connectionString: testDatabase.runtimeUrl, max: 4 });
		database = scopedDatabase(pool);
	}, 120_000);

	afterAll(async () => {
		await pool?.end();
		await testDatabase?.drop();
	});

	const grantAt = async (conversationId: number) => {
		let found: Awaited<ReturnType<typeof runGrant>>;
		const tool = inItsConversation({
			execute: async () => {
				found = await runGrant(database, harness, ACCOUNT, "lanes");
				return { output: [] };
			},
		} as unknown as ToolRegistration);
		await tool.execute({}, { conversationId } as never, undefined as never);
		return found;
	};
	const beside = (record: object) =>
		database.account(ACCOUNT, async (sql) => {
			await sql.query("DELETE FROM bot_meta WHERE bot_id = 'lanes' AND key = $1", [ALONGSIDE]);
			const run = { requestId: "run-1", routineId: "r1", name: "Fares", conversationId: String(BESIDE), ...record };
			await claimBeside(sql, ACCOUNT, "lanes", run);
		});
	const grant = { actions: ["send_email"], targets: ["dana@example.com"], limits: {} };

	it("counts a helper, and a helper's helper, to the run that started it", async () => {
		await beside({ grant: { ...grant, tellOnly: true }, startedAt: 40 });
		for (const id of [BESIDE, 6, 7]) expect(await grantAt(id)).toEqual({ grant, since: 40, tellOnly: true });
		for (const id of [CHAT, 2, 3]) expect(await grantAt(id)).toBeUndefined();
	});

	it("takes the grant kept with the run when its record has none, and allows nothing when neither has one", async () => {
		await beside({ startedAt: 40 });
		expect(await grantAt(6)).toEqual({ grant: { actions: [], targets: [], limits: {} }, since: 40, tellOnly: true });
		await database.account(ACCOUNT, (sql) =>
			sql.query(
				"INSERT INTO run_inputs (request_id, account_id, bot_id, submission_id, grant_json, at) VALUES ('run-1', $1, 'lanes', NULL, $2, 40)",
				[ACCOUNT, JSON.stringify(grant)],
			),
		);
		expect(await grantAt(6)).toEqual({ grant, since: 40 });
	});

	it("lets one of two routines that come due at once run beside the chat", async () => {
		const claim = (requestId: string) =>
			database.account(ACCOUNT, async (sql) => {
				const claimed = await claimBeside(sql, ACCOUNT, "claims", { requestId, routineId: requestId, name: requestId });
				await new Promise((resolve) => setTimeout(resolve, 100));
				return claimed;
			});
		expect((await Promise.all([claim("a"), claim("b"), claim("c")])).filter(Boolean)).toHaveLength(1);
	});
});
