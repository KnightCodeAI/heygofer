import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import { PrismaClient } from "./generated/prisma/client.ts";

export type { PrismaClient } from "./generated/prisma/client.ts";

export interface DatabaseUrls {
	url: string;
	migrationUrl: string;
	separate: boolean;
}

export function databaseUrls(env: Readonly<Record<string, string | undefined>>): DatabaseUrls {
	const url = env.DATABASE_URL?.trim();
	if (!url) throw new Error("DATABASE_URL is not set");
	const migrationUrl = env.DATABASE_MIGRATION_URL?.trim() || url;
	return { url, migrationUrl, separate: migrationUrl !== url };
}

export const SINGLE_LOGIN_WARNING =
	"DATABASE_MIGRATION_URL is not set, so migrations and the services share one login and row-level security is not enforced. Set DATABASE_MIGRATION_URL to the owner login and DATABASE_URL to a separate login.";

export const UNBOUND_LOGIN_WARNING =
	"DATABASE_URL's login bypasses row-level security (a superuser, BYPASSRLS, or the tables' owner). Give the services a separate login; migrate creates it from DATABASE_URL when DATABASE_MIGRATION_URL names the owner.";

export async function loginIsBound(pool: Pick<pg.Pool, "query">): Promise<boolean> {
	const { rows } = await pool.query<{ bound: boolean }>(
		`SELECT NOT r.rolsuper AND NOT r.rolbypassrls
			AND NOT EXISTS (
				SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
				WHERE n.nspname = 'public' AND c.relname = '_prisma_migrations' AND pg_has_role(current_user, c.relowner, 'usage')
			) AS bound
		 FROM pg_roles r WHERE r.rolname = current_user`,
	);
	return rows[0]?.bound === true;
}

export interface DatabaseOptions {
	poolMax?: number;
	applicationName: string;
}

export interface Database {
	readonly prisma: PrismaClient;
	readonly pool: pg.Pool;
	close(): Promise<void>;
}

export function openDatabase(connectionString: string, options: DatabaseOptions): Database {
	const pool = new pg.Pool({
		connectionString,
		max: options.poolMax ?? 4,
		application_name: options.applicationName,
		connectionTimeoutMillis: 10_000,
		keepAlive: true,
		keepAliveInitialDelayMillis: 10_000,
	});
	// An idle connection the server closed reports here; without a listener it would crash the process.
	pool.on("error", (error) => console.error(`database pool (${options.applicationName})`, error.message));
	pool.on("connect", (client) => client.on("error", () => undefined));
	const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
	return {
		prisma,
		pool,
		async close() {
			await prisma.$disconnect();
			await pool.end();
		},
	};
}
