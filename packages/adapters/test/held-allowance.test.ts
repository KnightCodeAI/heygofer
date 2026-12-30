import { reserveSpend, spentThisMonth } from "@heygofer/core/nudges";
import { scopedDatabase } from "@heygofer/db";
import { createTestDatabase, type TestDatabase, testServerUrl } from "@heygofer/db/testing";
import type { Database } from "@heygofer/ports";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { holdSpend, settleHeld } from "../src/bots/nudges.ts";

const ACCOUNT = "acct-held";
const PRICES = { input: 5, output: 25 };

describe.skipIf(!testServerUrl)("the allowance held for a request", () => {
	let database: TestDatabase;
	let pool: pg.Pool;
	let db: Database;

	beforeAll(async () => {
		database = await createTestDatabase();
		const owner = new pg.Client({ connectionString: database.ownerUrl });
		await owner.connect();
		await owner.query("INSERT INTO accounts (id, workspace_id, created_at) VALUES ($1, 'ws-held', 0)", [ACCOUNT]);
		for (const bot of ["one", "two"])
			await owner.query("INSERT INTO bots (id, account_id, name, purpose, created_at) VALUES ($1, $2, $1, '', 0)", [
				bot,
				ACCOUNT,
			]);
		await owner.end();
		pool = new pg.Pool({ connectionString: database.runtimeUrl, max: 4 });
		db = scopedDatabase(pool);
	}, 60_000);

	afterAll(async () => {
		await pool?.end();
		await database?.drop();
	});

	const spent = () => db.account(ACCOUNT, (sql) => spentThisMonth(sql, ACCOUNT));

	it("counts a request without an answer at the price of its input, not at the most it could have cost", async () => {
		expect(await holdSpend(db, ACCOUNT, "one", PRICES, 40_000, 32_000)).toBe(true);
		expect(await spent()).toBeCloseTo(1);
		await settleHeld(db, ACCOUNT, "one");
		expect(await spent()).toBeCloseTo(0.05);
		await settleHeld(db, ACCOUNT, "one");
		expect(await spent()).toBeCloseTo(0.05);
	});

	it("gives the known cost to the last request, and leaves what another bot holds", async () => {
		const before = await spent();
		await holdSpend(db, ACCOUNT, "one", PRICES, 40_000, 32_000);
		await holdSpend(db, ACCOUNT, "one", PRICES, 40_000, 32_000);
		await holdSpend(db, ACCOUNT, "two", PRICES, 40_000, 32_000);
		await settleHeld(db, ACCOUNT, "one", 0.2);
		expect((await spent()) - before).toBeCloseTo(0.05 + 0.2 + 1);
		await settleHeld(db, ACCOUNT, "two", 0);
		expect((await spent()) - before).toBeCloseTo(0.25);
	});

	it("holds nothing when the request does not fit", async () => {
		const before = await spent();
		expect(await holdSpend(db, ACCOUNT, "one", PRICES, 2_000_000, 32_000)).toBe(false);
		await settleHeld(db, ACCOUNT, "one");
		expect(await spent()).toBeCloseTo(before);
		expect(await db.account(ACCOUNT, (sql) => reserveSpend(sql, ACCOUNT, 1))).toBeDefined();
	});
});
