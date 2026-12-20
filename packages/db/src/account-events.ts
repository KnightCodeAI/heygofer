import type pg from "pg";
import { publish, topics } from "./fanout.ts";
import { inAccount } from "./scope.ts";
import { jsonbText } from "@heygofer/protocol";

const KEEP_MS = 5 * 60_000;

export async function appendAccountEvent(pool: pg.Pool, accountId: string, event: object): Promise<void> {
	await inAccount(pool, accountId, async (db) => {
		const { rows } = await db.query<{ seq: string }>(
			"INSERT INTO account_events (account_id, event, at) VALUES ($1, $2::jsonb, $3) RETURNING seq",
			[accountId, jsonbText(event), Date.now()],
		);
		await db.query("DELETE FROM account_events WHERE account_id = $1 AND at < $2", [accountId, Date.now() - KEEP_MS]);
		await publish(db, { topic: topics.account(accountId), detail: rows[0]!.seq });
	});
}

export async function latestAccountEvent(pool: pg.Pool, accountId: string): Promise<number> {
	const { rows } = await inAccount(pool, accountId, (db) =>
		db.query<{ seq: string | null }>("SELECT max(seq) AS seq FROM account_events WHERE account_id = $1", [accountId]),
	);
	return Number(rows[0]?.seq ?? 0);
}

export async function accountEventsSince(
	pool: pg.Pool,
	accountId: string,
	seq: number,
): Promise<{ seq: number; event: object }[]> {
	const { rows } = await inAccount(pool, accountId, (db) =>
		db.query<{ seq: string; event: object }>(
			"SELECT seq, event FROM account_events WHERE account_id = $1 AND seq > $2 ORDER BY seq",
			[accountId, seq],
		),
	);
	return rows.map((row) => ({ seq: Number(row.seq), event: row.event }));
}
