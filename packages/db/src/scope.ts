import type pg from "pg";

export type ScopedClient = Pick<pg.PoolClient, "query">;

type Ask = (...args: unknown[]) => Promise<unknown>;

export class DatabaseUnavailable extends Error {
	constructor(cause: unknown) {
		super(`the database did not answer: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
		this.name = "DatabaseUnavailable";
	}
}

export async function answered<T>(asked: Promise<T>): Promise<T> {
	try {
		return await asked;
	} catch (error) {
		if (error instanceof DatabaseUnavailable) throw error;
		if (error instanceof Error && (error as { severity?: unknown }).severity !== undefined) throw error;
		throw new DatabaseUnavailable(error);
	}
}

export function inAccount<T>(pool: pg.Pool, accountId: string, work: (client: ScopedClient) => Promise<T>): Promise<T> {
	if (accountId === "") throw new Error("inAccount needs an account id");
	return inTransaction(pool, [["app.account_id", accountId]], work);
}

export function asSystem<T>(pool: pg.Pool, label: string, work: (client: ScopedClient) => Promise<T>): Promise<T> {
	if (label.trim() === "") throw new Error("asSystem needs a label");
	console.info(`system scope: ${label}`);
	return inTransaction(pool, [["app.system", "on"]], work);
}

async function inTransaction<T>(
	pool: pg.Pool,
	settings: [string, string][],
	work: (client: ScopedClient) => Promise<T>,
): Promise<T> {
	const client = await answered(pool.connect());
	let broken: Error | undefined;
	try {
		await answered(client.query("BEGIN"));
		// set_config(..., true) is SET LOCAL with a bound value: it ends with the transaction.
		const asked = {
			query: (...args: unknown[]) => answered((client.query as Ask)(...args)),
		} as unknown as ScopedClient;
		for (const [name, value] of settings) await asked.query("SELECT set_config($1, $2, true)", [name, value]);
		const result = await work(asked);
		await answered(client.query("COMMIT"));
		return result;
	} catch (error) {
		try {
			await client.query("ROLLBACK");
		} catch (rollbackError) {
			broken = rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError));
		}
		throw error;
	} finally {
		client.release(broken);
	}
}
