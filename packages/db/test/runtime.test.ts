import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import type { EntryId } from "@knightcode/durable";
import { commitWrites } from "@knightcode/durable/testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	assertLeaseHeld,
	inAccount,
	LeaseHeldError,
	LeaseLostError,
	openDatabase,
	openFanout,
	openHarnessStorage,
	publish,
	type Signal,
	withLease,
} from "../src/index.ts";
import { createTestDatabase, type TestDatabase, testServerUrl } from "../src/testing/postgres.ts";

const context = BACKGROUND_CONTEXT;
const ROOT = 1 as never;

describe.skipIf(!testServerUrl)("runtime primitives", () => {
	let database: TestDatabase;
	let runtime: pg.Pool;

	beforeAll(async () => {
		database = await createTestDatabase();
		runtime = new pg.Pool({ connectionString: database.runtimeUrl, max: 6 });
	}, 60_000);

	afterAll(async () => {
		await runtime?.end();
		await database?.drop();
	});

	it("fails only the work whose connection Postgres ended, and serves the next", async () => {
		const opened = openDatabase(database.runtimeUrl, { applicationName: "cut-off" });
		const owner = new pg.Client({ connectionString: database.ownerUrl });
		await owner.connect();
		const uncaught: string[] = [];
		const hear = (error: unknown) => uncaught.push(String(error));
		process.on("uncaughtException", hear);
		const cut = () =>
			owner.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'cut-off'");
		try {
			const between = inAccount(opened.pool, "acct_cut", async (db) => {
				await cut();
				await new Promise((resolve) => setTimeout(resolve, 200));
				await db.query("SELECT 1");
			});
			await expect(between).rejects.toThrow("the database did not answer");
			const during = inAccount(opened.pool, "acct_cut", async (db) => {
				setTimeout(() => void cut(), 200);
				await db.query("SELECT pg_sleep(30)");
			});
			await expect(during).rejects.toThrow("terminating connection");
			const { rows } = await inAccount(opened.pool, "acct_cut", (db) => db.query("SELECT 1 AS one"));
			expect([rows, uncaught]).toEqual([[{ one: 1 }], []]);
		} finally {
			process.off("uncaughtException", hear);
			await owner.end();
			await opened.close();
		}
	}, 30_000);

	describe("leases", () => {
		it("lets one holder work at a time and the next one in once it releases", async () => {
			let release!: () => void;
			const held = withLease(
				runtime,
				"bot:one",
				{ ttlMs: 5_000 },
				() => new Promise<void>((resolve) => (release = resolve)),
			);
			await expect
				.poll(async () => (await runtime.query("SELECT 1 FROM leases WHERE key = 'bot:one'")).rowCount)
				.toBe(1);
			await expect(withLease(runtime, "bot:one", { ttlMs: 5_000 }, async () => "second")).rejects.toBeInstanceOf(
				LeaseHeldError,
			);
			release();
			await held;
			expect(await withLease(runtime, "bot:one", { ttlMs: 5_000 }, async () => "second")).toBe("second");
		});

		it("lets another process take a lease its holder stopped renewing, with a higher fence", async () => {
			const { rows } = await runtime.query<{ fence: string }>(
				"INSERT INTO leases (key, fence, expires_at) VALUES ('bot:dead', nextval('leases_fence_seq'), clock_timestamp() - interval '1 second') RETURNING fence",
			);
			const deadFence = Number(rows[0]!.fence);
			const fence = await withLease(runtime, "bot:dead", { ttlMs: 5_000 }, async (lease) => lease.fence);
			expect(fence).toBeGreaterThan(deadFence);
		});

		it("refuses a write fenced by a lease that moved on", async () => {
			const stale = { key: "bot:fenced", fence: 0 };
			await withLease(runtime, "bot:fenced", { ttlMs: 5_000 }, async (lease) => {
				const client = await runtime.connect();
				try {
					await client.query("BEGIN");
					await assertLeaseHeld(client, lease);
					await expect(assertLeaseHeld(client, stale)).rejects.toBeInstanceOf(LeaseLostError);
					await client.query("ROLLBACK");
				} finally {
					client.release();
				}
			});
		});

		it("aborts the work's signal when the lease is lost while it runs", async () => {
			const outcome = withLease(
				runtime,
				"bot:stolen",
				{ ttlMs: 1_000 },
				(lease) => new Promise<string>((resolve) => lease.signal.addEventListener("abort", () => resolve("aborted"))),
			);
			await expect
				.poll(async () => (await runtime.query("SELECT 1 FROM leases WHERE key = 'bot:stolen'")).rowCount)
				.toBe(1);
			await runtime.query("UPDATE leases SET fence = nextval('leases_fence_seq') WHERE key = 'bot:stolen'");
			await expect(outcome).rejects.toBeInstanceOf(LeaseLostError);
		});
	});

	describe("fanout", () => {
		it("delivers a signal published by one connection to a subscriber on another", async () => {
			const fanout = await openFanout({ connectionString: database.runtimeUrl });
			const seen: Signal[] = [];
			const other: Signal[] = [];
			try {
				fanout.subscribe("bot:b1", (signal) => seen.push(signal));
				fanout.subscribe("bot:b2", (signal) => other.push(signal));
				await publish(runtime, { topic: "bot:b1", detail: "7" });
				await expect.poll(() => seen).toEqual([{ topic: "bot:b1", detail: "7" }]);
				expect(other).toEqual([]);
			} finally {
				await fanout.close();
			}
		});

		it("keeps a newer subscriber when an older one of the same topic is taken off twice", async () => {
			const fanout = await openFanout({ connectionString: database.runtimeUrl });
			const seen: Signal[] = [];
			try {
				const takeOff = fanout.subscribe("desktop:a", () => undefined);
				takeOff();
				fanout.subscribe("desktop:a", (signal) => seen.push(signal));
				takeOff();
				await publish(runtime, { topic: "desktop:a", detail: "asked" });
				await expect.poll(() => seen.map((signal) => signal.detail)).toEqual(["asked"]);
			} finally {
				await fanout.close();
			}
		});

		it("sends a signal published inside a transaction only when it commits", async () => {
			const fanout = await openFanout({ connectionString: database.runtimeUrl });
			const seen: Signal[] = [];
			try {
				fanout.subscribe("bot:tx", (signal) => seen.push(signal));
				const client = await runtime.connect();
				try {
					await client.query("BEGIN");
					await publish(client, { topic: "bot:tx", detail: "rolled back" });
					await client.query("ROLLBACK");
					await client.query("BEGIN");
					await publish(client, { topic: "bot:tx", detail: "committed" });
					await client.query("COMMIT");
				} finally {
					client.release();
				}
				await expect.poll(() => seen.map((signal) => signal.detail)).toEqual(["committed"]);
			} finally {
				await fanout.close();
			}
		});

		it("reconnects after its connection is cut and says so", async () => {
			const fanout = await openFanout({ connectionString: database.runtimeUrl, retryMs: 50 });
			let reconnects = 0;
			const seen: Signal[] = [];
			try {
				fanout.onReconnect(() => reconnects++);
				fanout.subscribe("bot:cut", (signal) => seen.push(signal));
				const owner = new pg.Client({ connectionString: database.ownerUrl });
				await owner.connect();
				await owner.query(
					"SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'bots-fanout' AND datname = current_database()",
				);
				await owner.end();
				await expect.poll(() => reconnects, { timeout: 10_000 }).toBe(1);
				await publish(runtime, { topic: "bot:cut" });
				await expect.poll(() => seen.length).toBe(1);
			} finally {
				await fanout.close();
			}
		});
	});

	describe("harness storage", () => {
		it("keeps each account to its own bots' durable records", async () => {
			const mine = await openHarnessStorage({ pool: runtime, accountId: "acct-a", botId: "bot-a" });
			await commitWrites(mine, [{ type: "conversation", value: { id: ROOT } }], context);
			const entryId = await mine.mintId<EntryId>();
			await commitWrites(
				mine,
				[{ type: "entry", value: { id: entryId, conversationId: ROOT, kind: "message" } }],
				context,
			);
			expect(await mine.conversation(ROOT, context)).toEqual({ id: ROOT });

			const intruder = await openHarnessStorage({ pool: runtime, accountId: "acct-b", botId: "bot-a" }).catch(
				(error: unknown) => error,
			);
			expect(String(intruder)).toMatch(/duplicate key|row-level security/);
			const rows = await inAccount(runtime, "acct-b", (db) =>
				db.query("SELECT 1 FROM durable_entries WHERE storage_key = 'bot:bot-a'"),
			);
			expect(rows.rowCount).toBe(0);
			await mine.close(context);
		});

		it("refuses to open or commit with a lease that moved on", async () => {
			const stale = { key: "bot:bot-l", fence: 0 };
			await expect(
				openHarnessStorage({ pool: runtime, accountId: "acct-a", botId: "bot-l", lease: stale }),
			).rejects.toBeInstanceOf(LeaseLostError);
			await withLease(runtime, "bot:bot-l", { ttlMs: 5_000 }, async (lease) => {
				const held = await openHarnessStorage({ pool: runtime, accountId: "acct-a", botId: "bot-l", lease });
				await commitWrites(held, [{ type: "conversation", value: { id: ROOT } }], context);
				await held.close(context);
				const late = await openHarnessStorage({ pool: runtime, accountId: "acct-a", botId: "bot-l", lease });
				await runtime.query("UPDATE leases SET fence = nextval('leases_fence_seq') WHERE key = 'bot:bot-l'");
				const entryId = await late.mintId<EntryId>();
				await expect(
					commitWrites(
						late,
						[{ type: "entry", value: { id: entryId, conversationId: ROOT, kind: "message" } }],
						context,
					),
				).rejects.toBeInstanceOf(LeaseLostError);
				await late.close(context);
			}).catch((error: unknown) => {
				if (!(error instanceof LeaseLostError)) throw error;
			});
		});
	});
});
