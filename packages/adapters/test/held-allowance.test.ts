import { silenced } from "@heygofer/core/bots";
import { spentThisMonth } from "@heygofer/core/nudges";
import { scopedDatabase } from "@heygofer/db";
import { createTestDatabase, type TestDatabase, testServerUrl } from "@heygofer/db/testing";
import type { Database } from "@heygofer/ports";
import type { AssistantMessage } from "@knightcode/ai";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { holdSpend, limitOutput, reportedCost, settleHold, settleLeft } from "../src/account/held-allowance.ts";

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
	const of = (owner: string, botId = "one") => ({ accountId: ACCOUNT, botId, owner });
	const TEXT = "x".repeat(40_000);
	const hold = (owner: string, botId?: string, rebuilt?: boolean) =>
		holdSpend(db, of(owner, botId), PRICES, TEXT, 32_000, rebuilt);

	async function counted(work: () => Promise<void>): Promise<number> {
		const before = await spent();
		await work();
		return (await spent()) - before;
	}

	it("counts a request without an answer at the price of its input, not at the most it could have cost", async () => {
		expect(await counted(async () => void (await hold("task:1")))).toBeCloseTo(1);
		const settled = await counted(async () => {
			await settleLeft(db, ACCOUNT, "one", async () => true);
			await settleLeft(db, ACCOUNT, "one", async () => true);
		});
		expect(settled).toBeCloseTo(0.05 - 1);
	});

	it("gives each of two requests its own cost, whichever answers first", async () => {
		for (const order of [
			["task:2", "attention:a"],
			["attention:a", "task:2"],
		]) {
			const cost: Record<string, number> = { "task:2": 0.2, "attention:a": 0.0255 };
			const total = await counted(async () => {
				await hold("task:2");
				await hold("attention:a");
				for (const owner of order) await settleHold(db, of(owner), cost[owner]!);
			});
			expect(total, order.join()).toBeCloseTo(0.2255);
		}
	});

	it("leaves a request that still runs alone when a check ends, and counts its real cost when it answers", async () => {
		const total = await counted(async () => {
			await hold("task:3");
			await hold("task:4");
			await hold("task:3", "two");
			await settleLeft(db, ACCOUNT, "one", async (owner) => owner === "task:4");
			await settleHold(db, of("task:3"), 0.2);
		});
		expect(total).toBeCloseTo(0.05 + 0.2 + 1);
		await settleHold(db, of("task:3", "two"), 0);
	});

	it("counts the input of a request a restart cut off when the same task asks again, and nothing for a rebuilt body", async () => {
		const again = async (rebuilt: boolean) =>
			counted(async () => {
				await hold("task:5");
				await hold("task:5", "one", rebuilt);
				await settleHold(db, of("task:5"), 0.2);
			});
		expect(await again(false)).toBeCloseTo(0.25);
		expect(await again(true)).toBeCloseTo(0.2);
	});

	it("counts an answer nothing was held for, and holds nothing for a request that does not fit", async () => {
		const total = await counted(async () => {
			expect(await holdSpend(db, of("task:6"), PRICES, "x".repeat(2_000_000), 32_000)).toBe(false);
			await settleHold(db, of("task:6"), 0.3);
			await settleHold(db, of("task:6"), "unknown");
		});
		expect(total).toBeCloseTo(0.3);
	});

	it("holds and settles for one bot at once without a deadlock", async () => {
		const total = await counted(async () => {
			await Promise.all(
				Array.from({ length: 4 }, async (_, lane) => {
					for (let turn = 0; turn < 15; turn++) {
						expect(await holdSpend(db, of(`task:1${lane}`), PRICES, "x".repeat(400), 1_000)).toBe(true);
						await settleHold(db, of(`task:1${lane}`), 0.001);
					}
				}),
			);
		});
		expect(total).toBeCloseTo(0.06);
	});
});

const answer = (stopReason: string, total: number) =>
	({ stopReason, usage: { cost: { total } } }) as unknown as AssistantMessage;

it("knows the cost of an answer, and that a request cut off with none reported still cost its input", () => {
	expect(reportedCost(answer("stop", 0.2))).toBe(0.2);
	expect(reportedCost(answer("stop", 0))).toBe(0);
	expect(reportedCost(answer("error", 0))).toBe(0);
	expect(reportedCost(answer("aborted", 0))).toBe("unknown");
	expect(reportedCost(answer("aborted", 0.1))).toBe(0.1);
	const silent = answer("error", 0);
	silenced.add(silent);
	expect(reportedCost(silent)).toBe("unknown");
});

it("limits what a check may write, in each provider's own field, and leaves room for a thinking budget", () => {
	for (const [payload, limited, maxTokens] of [
		[{ model: "a", max_tokens: 128_000 }, { model: "a", max_tokens: 16_000 }, 16_000],
		[{ max_completion_tokens: 4_096 }, { max_completion_tokens: 4_096 }, 4_096],
		[{ config: { maxOutputTokens: 65_536 } }, { config: { maxOutputTokens: 16_000 } }, 16_000],
		[{ inferenceConfig: { maxTokens: 64_000 } }, { inferenceConfig: { maxTokens: 16_000 } }, 16_000],
		[
			{ max_tokens: 128_000, thinking: { budget_tokens: 20_000 } },
			{ max_tokens: 36_000, thinking: { budget_tokens: 20_000 } },
			36_000,
		],
		[
			{ inferenceConfig: { maxTokens: 64_000 }, additionalModelRequestFields: { thinking: { budget_tokens: 8_192 } } },
			{ inferenceConfig: { maxTokens: 24_192 }, additionalModelRequestFields: { thinking: { budget_tokens: 8_192 } } },
			24_192,
		],
		[{ model: "a" }, { model: "a" }, 128_000],
	] as const)
		expect(limitOutput(payload, 128_000)).toEqual({ payload: limited, maxTokens });
});
