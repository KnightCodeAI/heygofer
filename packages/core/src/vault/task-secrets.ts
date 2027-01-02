import type { Sql } from "@heygofer/ports";
import { meta } from "../bots/bots.ts";
import { vaultDelete } from "./items.ts";

const KEY = "once_secrets";

export async function keepForTask(sql: Sql, accountId: string, botId: string, id: string): Promise<void> {
	await sql.query(
		`INSERT INTO bot_meta (account_id, bot_id, key, value) VALUES ($1, $2, $3, $4)
		 ON CONFLICT (bot_id, key) DO UPDATE
		 SET value = (COALESCE(NULLIF(bot_meta.value, ''), '[]')::jsonb || excluded.value::jsonb)::text`,
		[accountId, botId, KEY, JSON.stringify([id])],
	);
}

export async function taskSecrets(sql: Sql, botId: string): Promise<string[]> {
	const ids = JSON.parse((await meta(sql, botId, KEY)) || "[]") as string[];
	if (ids.length === 0) return [];
	const { rows } = await sql.query(
		"SELECT 1 FROM bot_inputs WHERE bot_id = $1 AND starts_with(id, 'secret:') LIMIT 1",
		[botId],
	);
	return rows.length > 0 ? [] : ids;
}

export async function forgetTaskSecrets(
	sql: Sql,
	accountId: string,
	botId: string,
	ids: readonly string[],
): Promise<void> {
	if (ids.length === 0) return;
	await sql.query(
		`UPDATE bot_meta SET value = (
			SELECT COALESCE(jsonb_agg(id), '[]')::text FROM jsonb_array_elements_text(NULLIF(value, '')::jsonb) AS id
			WHERE NOT $3::jsonb ? id)
		 WHERE bot_id = $1 AND key = $2`,
		[botId, KEY, JSON.stringify(ids)],
	);
	for (const id of ids) await vaultDelete(sql, accountId, id);
}
