import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	asSystem,
	databasePackageDir,
	inAccount,
	loginIsBound,
	migrationFolders,
	migrationsAtHead,
	waitForMigrations,
} from "../src/index.ts";
import { createTestDatabase, type TestDatabase, testServerUrl } from "../src/testing/postgres.ts";

describe.skipIf(!testServerUrl)("row-level security", () => {
	let database: TestDatabase;
	let runtime: pg.Pool;

	beforeAll(async () => {
		database = await createTestDatabase();
		const owner = new pg.Client({ connectionString: database.ownerUrl });
		await owner.connect();
		await owner.query(`
			CREATE TABLE probe (id text PRIMARY KEY, account_id text NOT NULL, body text NOT NULL);
			ALTER TABLE probe ENABLE ROW LEVEL SECURITY;
			CREATE POLICY probe_account ON probe USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
			CREATE POLICY probe_system ON probe USING (app_system()) WITH CHECK (app_system());
		`);
		await owner.end();
		runtime = new pg.Pool({ connectionString: database.runtimeUrl, max: 2 });
	}, 60_000);

	afterAll(async () => {
		await runtime?.end();
		await database?.drop();
	});

	it("shows each account only its own rows and refuses writes for another account", async () => {
		await inAccount(runtime, "acct-a", (db) => db.query("INSERT INTO probe VALUES ('a1', 'acct-a', 'mine')"));
		await inAccount(runtime, "acct-b", (db) => db.query("INSERT INTO probe VALUES ('b1', 'acct-b', 'theirs')"));
		const seenByA = await inAccount(runtime, "acct-a", (db) =>
			db.query<{ id: string }>("SELECT id FROM probe ORDER BY id"),
		);
		expect(seenByA.rows.map((row) => row.id)).toEqual(["a1"]);
		await expect(
			inAccount(runtime, "acct-a", (db) => db.query("INSERT INTO probe VALUES ('x', 'acct-b', 'forged')")),
		).rejects.toThrow(/row-level security/);
		const updated = await inAccount(runtime, "acct-a", (db) =>
			db.query("UPDATE probe SET body = 'taken' WHERE id = 'b1'"),
		);
		expect(updated.rowCount).toBe(0);
	});

	it("shows nothing to a transaction that names no account", async () => {
		const { rows } = await runtime.query("SELECT id FROM probe");
		expect(rows).toEqual([]);
		await expect(runtime.query("INSERT INTO probe VALUES ('n1', 'acct-a', 'unscoped')")).rejects.toThrow(
			/row-level security/,
		);
	});

	it("lets the system scope read every account", async () => {
		const { rows } = await asSystem(runtime, "test: list every probe row", (db) =>
			db.query<{ id: string }>("SELECT id FROM probe ORDER BY id"),
		);
		expect(rows.map((row) => row.id)).toEqual(["a1", "b1"]);
	});

	it("ends the account setting with its transaction", async () => {
		const client = await runtime.connect();
		try {
			await client.query("BEGIN");
			await client.query("SELECT set_config('app.account_id', 'acct-a', true)");
			await client.query("COMMIT");
			const { rows } = await client.query("SELECT id FROM probe");
			expect(rows).toEqual([]);
		} finally {
			client.release();
		}
	});

	it("rolls back the whole transaction when its work fails", async () => {
		await expect(
			inAccount(runtime, "acct-a", async (db) => {
				await db.query("INSERT INTO probe VALUES ('a2', 'acct-a', 'half')");
				throw new Error("stop");
			}),
		).rejects.toThrow("stop");
		const { rows } = await inAccount(runtime, "acct-a", (db) => db.query("SELECT id FROM probe WHERE id = 'a2'"));
		expect(rows).toEqual([]);
	});

	it("gives the runtime login no way around the policies", async () => {
		const attributes = await runtime.query<{
			rolsuper: boolean;
			rolbypassrls: boolean;
			rolcreaterole: boolean;
			rolcreatedb: boolean;
		}>("SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = current_user");
		expect(attributes.rows[0]).toEqual({
			rolsuper: false,
			rolbypassrls: false,
			rolcreaterole: false,
			rolcreatedb: false,
		});
		await expect(runtime.query("ALTER TABLE probe DISABLE ROW LEVEL SECURITY")).rejects.toThrow(/must be owner/);
		await expect(runtime.query("CREATE TABLE sneaky (id int)")).rejects.toThrow(/permission denied/);
		await expect(runtime.query("SET row_security = off; SELECT id FROM probe")).rejects.toThrow(/row-level security/);
	});

	it("reports the migrations at head to the runtime login", async () => {
		expect(await migrationsAtHead(runtime, migrationFolders(databasePackageDir({})))).toBe(true);
		expect(await migrationsAtHead(runtime, [...migrationFolders(databasePackageDir({})), "9999_not_yet"])).toBe(false);
	});

	it("waits until the last migration is there, and says so once", async () => {
		const folders = migrationFolders(databasePackageDir({}));
		const owner = new pg.Pool({ connectionString: database.ownerUrl, max: 1 });
		const said: string[] = [];
		await waitForMigrations(runtime, folders, () => said.push("waits"));
		expect(said).toEqual([]);
		const last = folders.at(-1)!;
		const finished = (at: string) =>
			owner.query(`UPDATE _prisma_migrations SET finished_at = ${at} WHERE migration_name = $1`, [last]);
		await finished("NULL");
		let done = false;
		const waited = waitForMigrations(runtime, folders, () => said.push("waits"), 20).then(() => (done = true));
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect([done, said]).toEqual([false, ["waits"]]);
		await finished("now()");
		await waited;
		await owner.end();
	});

	it("tells a bound runtime login from the owner", async () => {
		expect(await loginIsBound(runtime)).toBe(true);
		const owner = new pg.Pool({ connectionString: database.ownerUrl, max: 1 });
		try {
			expect(await loginIsBound(owner)).toBe(false);
		} finally {
			await owner.end();
		}
	});

	it("binds every table with an account_id to the transaction's account", async () => {
		const { rows } = await runtime.query<{ table_name: string; rls: boolean; policy: string | null }>(`
			SELECT c.table_name, t.relrowsecurity AS rls,
				(SELECT p.qual FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.table_name AND p.policyname = c.table_name || '_account') AS policy
			FROM information_schema.columns c
			JOIN pg_class t ON t.relname = c.table_name AND t.relnamespace = 'public'::regnamespace
			WHERE c.table_schema = 'public' AND c.column_name = 'account_id' AND c.table_name NOT IN ('probe', 'deleted_accounts')
			ORDER BY c.table_name`);
		expect(rows.map((row) => row.table_name)).toEqual(
			expect.arrayContaining(["files", "account_keys", "bots", "bot_frames"]),
		);
		for (const row of rows)
			expect({ table: row.table_name, rls: row.rls, policy: row.policy }).toEqual({
				table: row.table_name,
				rls: true,
				policy: "(account_id = app_account_id())",
			});
	});
});
