import { asSystem } from "@heygofer/db";
import type pg from "pg";
import type { BotRunner } from "./runner.ts";

const HELD_FOR_MS = 10 * 60_000;
const AFTER_START_MS = 5 * 60_000;
const HELD_BEFORE_START_MS = 24 * 60 * 60_000;

export async function botsToRecover(
	pool: pg.Pool,
	heldForMs = HELD_FOR_MS,
	limit = 100,
): Promise<{ botId: string; accountId: string }[]> {
	const { rows } = await asSystem(pool, "recovery scan", (db) =>
		db.query<{ storage_key: string; account_id: string }>(
			`(SELECT s.storage_key, s.account_id FROM durable_storages s
			 WHERE s.storage_key LIKE 'bot:%'
			   AND NOT EXISTS (SELECT 1 FROM deleted_accounts d WHERE d.account_id = s.account_id)
			   AND EXISTS (SELECT 1 FROM durable_tasks t WHERE t.storage_key = s.storage_key AND t.status <> 'terminal')
			   AND NOT EXISTS (SELECT 1 FROM leases l WHERE l.key = s.storage_key AND l.expires_at > clock_timestamp())
			 ORDER BY s.storage_key LIMIT $1)
			 UNION
			 (SELECT 'bot:' || i.bot_id, i.account_id FROM bot_inputs i
			 WHERE i.created_at BETWEEN now() - $2 * interval '1 millisecond' AND now() - interval '1 minute'
			   AND NOT EXISTS (SELECT 1 FROM leases l WHERE l.key = 'bot:' || i.bot_id AND l.expires_at > clock_timestamp())
			   AND NOT EXISTS (SELECT 1 FROM deleted_accounts d WHERE d.account_id = i.account_id)
			   AND (i.input ~ '"kind":"(stop|configure|clear)"' OR NOT EXISTS (
			     SELECT 1 FROM account_docs p
			     WHERE p.account_id = i.account_id AND p.key = 'sidebar' AND p.value -> 'bots' -> i.bot_id ->> 'paused' = 'true'
			   ))
			 GROUP BY i.bot_id, i.account_id ORDER BY min(i.created_at) LIMIT $1)`,
			[limit, heldForMs],
		),
	);
	return rows.map((row) => ({ botId: row.storage_key.slice("bot:".length), accountId: row.account_id }));
}

export async function recoverBots(pool: pg.Pool, runner: BotRunner, heldForMs?: number): Promise<string[]> {
	const taken: string[] = [];
	for (const { botId, accountId } of await botsToRecover(pool, heldForMs)) {
		const outcome = await runner.wake(botId, accountId).catch((error: unknown) => {
			console.error(`recovery: bot ${botId} did not wake`, error);
			return undefined;
		});
		if (outcome?.where === "here") taken.push(botId);
	}
	return taken;
}

export function startRecovery(pool: pg.Pool, runner: BotRunner, everyMs = 30_000): () => void {
	let stopped = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const started = Date.now();
	const pass = async () => {
		if (stopped) return;
		const heldForMs = Date.now() - started < AFTER_START_MS ? HELD_BEFORE_START_MS : HELD_FOR_MS;
		await recoverBots(pool, runner, heldForMs).catch((error: unknown) => console.error("recovery pass failed", error));
		if (!stopped) timer = setTimeout(pass, everyMs);
	};
	void pass();
	return () => {
		stopped = true;
		if (timer) clearTimeout(timer);
	};
}
