import type { Database as ScopedDatabase, Sql } from "@heygofer/ports";
import type pg from "pg";
import { answered, asSystem, inAccount, type ScopedClient } from "./scope.ts";

export function scopedDatabase(pool: pg.Pool): ScopedDatabase {
	return {
		account: (accountId, work) => inAccount(pool, accountId, (client) => work(sqlOf(client))),
		system: (label, work) => asSystem(pool, label, (client) => work(sqlOf(client))),
	};
}

function sqlOf(client: ScopedClient): Sql {
	return {
		async query<T extends object>(text: string, params: readonly (null | number | string | boolean)[] = []) {
			const result = await answered(client.query<T>(text, [...params]));
			return { rows: result.rows, rowCount: result.rowCount };
		},
	};
}
