import { execFile } from "node:child_process";
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import pg from "pg";
import { RUNTIME_ROLE } from "./roles.ts";

const run = promisify(execFile);

export function databasePackageDir(env: Readonly<Record<string, string | undefined>>): string {
	return env.BOTS_DB_DIR?.trim() || fileURLToPath(new URL("../", import.meta.url));
}

export function migrationFolders(packageDir: string): string[] {
	return readdirSync(join(packageDir, "prisma", "migrations"), { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name)
		.sort();
}

/**
 * Applies the migrations not yet applied with `prisma migrate deploy`, as the owner login. Prisma takes its own
 * advisory lock, so two deploys cannot apply one migration twice. `env` is the environment the CLI runs with.
 */
export async function deployMigrations(input: {
	migrationUrl: string;
	packageDir: string;
	env: Readonly<Record<string, string | undefined>>;
}): Promise<string> {
	const cli = createRequire(import.meta.url).resolve("prisma/build/index.js");
	const { stdout } = await run(process.execPath, [cli, "migrate", "deploy"], {
		cwd: input.packageDir,
		env: { ...input.env, DATABASE_MIGRATION_URL: input.migrationUrl },
		maxBuffer: 10 * 1024 * 1024,
	});
	return stdout.trim();
}

export async function migrationsAtHead(client: Pick<pg.Pool, "query">, expected: readonly string[]): Promise<boolean> {
	const exists = await client.query<{ present: boolean }>(
		"SELECT to_regclass('public._prisma_migrations') IS NOT NULL AS present",
	);
	if (!exists.rows[0]?.present) return false;
	const { rows } = await client.query<{ migration_name: string }>(
		"SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL",
	);
	const done = new Set(rows.map((row) => row.migration_name));
	return expected.every((name) => done.has(name));
}

export async function waitForMigrations(
	client: Pick<pg.Pool, "query">,
	expected: readonly string[],
	waiting: () => void,
	everyMs = 2_000,
): Promise<void> {
	if (await migrationsAtHead(client, expected)) return;
	waiting();
	do await new Promise((resolve) => setTimeout(resolve, everyMs));
	while (!(await migrationsAtHead(client, expected)));
}

export async function provisionRuntimeLogin(migrationUrl: string, runtimeUrl: string): Promise<void> {
	const parsed = new URL(runtimeUrl);
	const login = decodeURIComponent(parsed.username);
	const password = decodeURIComponent(parsed.password);
	if (!login) throw new Error("DATABASE_URL must name the runtime login");
	const owner = new pg.Client({ connectionString: migrationUrl, application_name: "bots-migrate" });
	await owner.connect();
	try {
		const current = await owner.query<{ name: string }>("SELECT current_user AS name");
		if (current.rows[0]?.name === login) throw new Error("DATABASE_URL must name a login other than the owner");
		const quoted = (await owner.query<{ q: string }>("SELECT quote_ident($1) AS q", [login])).rows[0]!.q;
		const literal = (await owner.query<{ l: string }>("SELECT quote_literal($1) AS l", [password])).rows[0]!.l;
		const exists = await owner.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [login]);
		const attributes = `LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD ${literal}`;
		await owner.query(exists.rowCount ? `ALTER ROLE ${quoted} ${attributes}` : `CREATE ROLE ${quoted} ${attributes}`);
		await owner.query(`GRANT ${RUNTIME_ROLE} TO ${quoted}`);
		await owner.query(`GRANT SELECT ON TABLE "_prisma_migrations" TO ${RUNTIME_ROLE}`);
	} finally {
		await owner.end();
	}
}
