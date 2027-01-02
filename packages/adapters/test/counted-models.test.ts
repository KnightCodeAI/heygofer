import { importKek } from "@heygofer/core/vault";
import { capStates, usageRows, usageSummary } from "@heygofer/core/billing";
import { setBotFlags, setMeta } from "@heygofer/core/bots";
import { AccountState, writeDoc } from "@heygofer/core/account";
import { HelperAway } from "@heygofer/core/memory";
import { scopedDatabase } from "@heygofer/db";
import { createTestDatabase, type TestDatabase, testServerUrl } from "@heygofer/db/testing";
import type { Database } from "@heygofer/ports";
import type { MutableModels } from "@knightcode/ai";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { counted, countUsage } from "../src/bots/counted-models.ts";
import { accountHelper, helperOf } from "../src/bots/memory.ts";
import type { DesktopRelay } from "../src/desktop/relay.ts";

const ACCOUNT = "acct-counted";
const reply = (input: number, total: number) => ({
	provider: "fake",
	model: "fake-model",
	usage: { input, output: 10, cost: { total } },
});

describe.skipIf(!testServerUrl)("model calls beside a run", () => {
	let database: TestDatabase;
	let pool: pg.Pool;
	let db: Database;
	let kek: CryptoKey;

	beforeAll(async () => {
		database = await createTestDatabase();
		const owner = new pg.Client({ connectionString: database.ownerUrl });
		await owner.connect();
		await owner.query("INSERT INTO accounts (id, workspace_id, created_at) VALUES ($1, $1, 0)", [ACCOUNT]);
		await owner.query("INSERT INTO bots (id, account_id, name, purpose, created_at) VALUES ('b1', $1, 'Bot', '', 0)", [
			ACCOUNT,
		]);
		await owner.end();
		pool = new pg.Pool({ connectionString: database.runtimeUrl, max: 4 });
		db = scopedDatabase(pool);
		kek = await importKek(Buffer.alloc(32, 7).toString("base64"));
	}, 120_000);

	afterAll(async () => {
		await pool?.end();
		await database?.drop();
	});

	it("are skipped for a bot whose model the server does not have, such as one on the owner's computer", async () => {
		const config = { database: db, kek, models: { devModel: { url: "http://127.0.0.1:9/v1", ids: ["fake-model"] } } };
		const use = (provider: string, modelId: string) =>
			db.account(ACCOUNT, (sql) => setMeta(sql, ACCOUNT, "b1", "model", JSON.stringify({ provider, modelId })));
		await use("local-1", "llama");
		expect(await helperOf(config, ACCOUNT, "b1")).toBeUndefined();
		expect(await accountHelper(config, ACCOUNT)).toBeUndefined();
		await use("fake", "fake-model");
		expect(await helperOf(config, ACCOUNT, "b1")).toBeTypeOf("function");
		expect(await accountHelper(config, ACCOUNT)).toBeTypeOf("function");
	});

	it("cost and count toward the caps, but are no runs; a streamed reply is left to the run that made it", async () => {
		const models = counted(
			{
				completeSimple: async () => reply(100, 0.25),
				generateImages: async () => reply(20, 0.5),
				streamSimple: () => "stream",
				getModel: () => "model",
			} as unknown as MutableModels,
			{ database: db, kek },
			ACCOUNT,
			"b1",
		);
		const call = (name: "completeSimple" | "generateImages" | "streamSimple") =>
			(models[name] as (...args: unknown[]) => unknown)({}, {});
		expect(await call("completeSimple")).toEqual(reply(100, 0.25));
		await db.account(ACCOUNT, (sql) =>
			setMeta(sql, ACCOUNT, "b1", "routine_input", JSON.stringify({ routineId: "rt_1" })),
		);
		await call("generateImages");
		await countUsage({ database: db, kek }, ACCOUNT, "b1", [reply(1, 0)], { routineId: null });
		expect(call("streamSimple")).toBe("stream");
		expect((models.getModel as () => unknown)()).toBe("model");
		const { summary, rows, caps } = await db.account(ACCOUNT, async (sql) => {
			await new AccountState(sql, ACCOUNT).updateProfile({ usageCaps: { account: { dailyUsd: 1 } } } as never);
			return {
				summary: await usageSummary(sql),
				rows: await usageRows(sql),
				caps: await capStates(sql, ACCOUNT),
			};
		});
		expect(summary.byBot).toEqual([{ key: "b1", runs: 1, input: 121, output: 30, cost: 0.75 }]);
		expect(summary.byRoutine).toEqual([{ key: "rt_1", runs: 0, input: 20, output: 10, cost: 0.5 }]);
		expect(rows.reduce((sum, row) => sum + row.costUsd, 0)).toBe(0.75);
		expect(caps).toMatchObject([{ used: 0.75, percent: 75 }]);
	});

	it("still answers when the count cannot be saved", async () => {
		const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const broken = { account: async () => Promise.reject(new Error("no database")) } as unknown as Database;
		const models = counted(
			{ completeSimple: async () => reply(1, 1) } as unknown as MutableModels,
			{ database: broken, kek },
			ACCOUNT,
			"b1",
		);
		expect(await (models.completeSimple as () => unknown)()).toEqual(reply(1, 1));
		expect(quiet).toHaveBeenCalled();
		quiet.mockRestore();
	});

	it("for the account stay on the owner's computer while an active bot runs there, and never use an archived bot", async () => {
		const asked: string[] = [];
		const relay = {
			ask: (_account: string, request: { target: string; background?: boolean }) => {
				asked.push(`${request.target} ${request.background}`);
				throw new Error("offline");
			},
		} as unknown as DesktopRelay;
		const devModel = { url: "http://127.0.0.1:9/v1", ids: ["fake-model"] };
		await db.account(ACCOUNT, async (sql) => {
			await writeDoc(sql, ACCOUNT, "local-models", [
				{ id: "1", name: "Ollama", url: "http://localhost:11434/v1", models: ["llama"], contextWindow: 8_192 },
			]);
			await setMeta(sql, ACCOUNT, "b1", "model", JSON.stringify({ provider: "local-1", modelId: "llama" }));
			await sql.query(
				"INSERT INTO bots (id, account_id, name, purpose, created_at) VALUES ('b2', $1, 'Two', '', 1) ON CONFLICT DO NOTHING",
				[ACCOUNT],
			);
			await setMeta(sql, ACCOUNT, "b2", "model", JSON.stringify({ provider: "fake", modelId: "fake-model" }));
		});
		const config = { database: db, kek, models: { devModel }, relay };
		const archive = (botId: string, archived: boolean) =>
			db.account(ACCOUNT, (sql) => setBotFlags(sql, ACCOUNT, botId, { archived }));
		const own = await accountHelper(config, ACCOUNT);
		await expect(own!("s", "u")).rejects.toBeInstanceOf(HelperAway);
		expect(asked).toEqual(["localhost:11434 true"]);
		await db.account(ACCOUNT, (sql) => writeDoc(sql, ACCOUNT, "local-models", []));
		expect(await accountHelper(config, ACCOUNT)).toBeUndefined();
		await archive("b1", true);
		const provided = await accountHelper(config, ACCOUNT);
		await expect(provided!("s", "u")).rejects.not.toBeInstanceOf(HelperAway);
		expect(asked).toHaveLength(1);
		await archive("b2", true);
		expect(await accountHelper(config, ACCOUNT)).toBeUndefined();
	});
});
