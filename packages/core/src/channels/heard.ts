import type { Database, Sql } from "@heygofer/ports";

const HEARING_MS = 60_000;
const DELIVERED_AGAIN_MS = 8 * 24 * 60 * 60_000;

export class StillHearing extends Error {
	constructor() {
		super("This message is still being read.");
		this.name = "StillHearing";
	}
}

export async function hearOnce(
	database: Database,
	accountId: string,
	id: string,
	hear: (heard: (sql: Sql) => Promise<boolean>) => Promise<void>,
): Promise<void> {
	let until = Date.now() + HEARING_MS;
	const found = await database.account(accountId, async (sql) => {
		const now = Date.now();
		await sql.query("DELETE FROM chat_messages_heard WHERE account_id = $1 AND at < $2", [
			accountId,
			now - DELIVERED_AGAIN_MS,
		]);
		const taken = await sql.query(
			`INSERT INTO chat_messages_heard AS h (account_id, id, hearing_until, at) VALUES ($1, $2, $3, $4)
			 ON CONFLICT (account_id, id) DO UPDATE SET hearing_until = excluded.hearing_until, at = excluded.at
			 WHERE h.hearing_until < excluded.at`,
			[accountId, id, until, now],
		);
		if (taken.rowCount === 1) return "new";
		const { rows } = await sql.query(
			"SELECT 1 FROM chat_messages_heard WHERE account_id = $1 AND id = $2 AND hearing_until IS NULL",
			[accountId, id],
		);
		return rows.length ? "heard" : "being heard";
	});
	if (found === "heard") return;
	if (found === "being heard") throw new StillHearing();
	const mine = "account_id = $1 AND id = $2 AND hearing_until = $3";
	let marked = false;
	const heard = async (sql: Sql) => {
		const { rowCount } = await sql.query(
			"UPDATE chat_messages_heard SET hearing_until = NULL WHERE account_id = $1 AND id = $2 AND hearing_until IS NOT NULL",
			[accountId, id],
		);
		marked = rowCount === 1;
		return marked;
	};
	const pushOn = async () => {
		const next = Date.now() + HEARING_MS;
		const { rowCount } = await database.account(accountId, (sql) =>
			sql.query(`UPDATE chat_messages_heard SET hearing_until = $4 WHERE ${mine}`, [accountId, id, until, next]),
		);
		if (rowCount === 1) until = next;
	};
	let pushed = Promise.resolve();
	const pushing = setInterval(() => {
		pushed = pushed
			.then(pushOn)
			.catch((error: unknown) => console.error("a chat message's reading was not pushed on", error));
	}, HEARING_MS / 3);
	try {
		await hear(heard);
	} catch (error) {
		clearInterval(pushing);
		await pushed;
		await database
			.account(accountId, (sql) => sql.query(`DELETE FROM chat_messages_heard WHERE ${mine}`, [accountId, id, until]))
			.catch((left: unknown) => console.error("a chat message that was not heard keeps its row for a minute", left));
		throw error;
	} finally {
		clearInterval(pushing);
	}
	if (!marked)
		await database
			.account(accountId, heard)
			.catch((error: unknown) => console.error("a chat message that was heard is not marked as heard", error));
}
