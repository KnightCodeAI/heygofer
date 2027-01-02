import type { Sql } from "@heygofer/ports";
import { lockStatus, meta, setMeta } from "../bots/bots.ts";
import { CARD_SECRETS, TASK_SECRETS, vaultDelete } from "./items.ts";

const NEEDED = `FROM approvals
	JOIN actions ON actions.id = approvals.action_id
	JOIN vault_items ON vault_items.id = actions.intent -> 'args' ->> 'itemId'
		OR (actions.intent ->> 'tool' = 'vault.call' AND vault_items.kind = 'api' AND vault_items.name = actions.intent -> 'args' ->> 'name')
	WHERE approvals.bot_id = $1 AND $2::jsonb ? vault_items.id`;

const idsOf = async (sql: Sql, botId: string, key: string) =>
	JSON.parse((await meta(sql, botId, key)) || "[]") as string[];

export async function keepForTask(sql: Sql, accountId: string, botId: string, id: string): Promise<void> {
	await sql.query(
		`INSERT INTO bot_meta (account_id, bot_id, key, value) VALUES ($1, $2, $3, $4)
		 ON CONFLICT (bot_id, key) DO UPDATE
		 SET value = (COALESCE(NULLIF(bot_meta.value, ''), '[]')::jsonb || excluded.value::jsonb)::text`,
		[accountId, botId, TASK_SECRETS, JSON.stringify([id])],
	);
}

async function answerQueued(sql: Sql, botId: string): Promise<boolean> {
	const { rows } = await sql.query(
		"SELECT 1 FROM bot_inputs WHERE bot_id = $1 AND input::jsonb ->> 'afterCard' IS NOT NULL LIMIT 1",
		[botId],
	);
	return rows.length > 0;
}

export async function taskSecrets(sql: Sql, botId: string): Promise<string[]> {
	const ids = await idsOf(sql, botId, TASK_SECRETS);
	return ids.length === 0 || (await answerQueued(sql, botId)) ? [] : ids;
}

export async function forgetTaskSecrets(
	sql: Sql,
	accountId: string,
	botId: string,
	ended: readonly string[] = [],
): Promise<"kept" | "none"> {
	await lockStatus(sql, botId);
	const carded = await idsOf(sql, botId, CARD_SECRETS);
	const ids = [...new Set([...carded, ...ended])];
	if (ids.length === 0) return "none";
	if (ended.length > 0)
		await sql.query(
			`UPDATE bot_meta SET value = (
				SELECT COALESCE(jsonb_agg(id), '[]')::text FROM jsonb_array_elements_text(NULLIF(value, '')::jsonb) AS id
				WHERE NOT $3::jsonb ? id)
			 WHERE bot_id = $1 AND key = $2`,
			[botId, TASK_SECRETS, JSON.stringify(ended)],
		);
	const { rows } = await sql.query<{ id: string }>(
		`SELECT vault_items.id ${NEEDED} AND (
			(approvals.state = 'pending' AND approvals.expires_at > $3)
			OR (approvals.state = 'allowed' AND (actions.state = 'pending' OR (actions.state = 'unknown' AND actions.sending_until IS NOT NULL))))`,
		[botId, JSON.stringify(ids), Date.now()],
	);
	const needed = new Set(rows.map((row) => row.id));
	const answered = await answerQueued(sql, botId);
	const working = Boolean(await meta(sql, botId, "working_since"));
	const kept = ids.filter((id) => needed.has(id) || answered || (working && carded.includes(id)));
	await setMeta(sql, accountId, botId, CARD_SECRETS, JSON.stringify(kept));
	for (const id of ids) if (!kept.includes(id)) await vaultDelete(sql, accountId, id);
	return kept.length > 0 ? "kept" : "none";
}

export async function forgetAllTaskSecrets(sql: Sql, accountId: string, botId: string): Promise<void> {
	for (const key of [TASK_SECRETS, CARD_SECRETS]) {
		for (const id of await idsOf(sql, botId, key)) await vaultDelete(sql, accountId, id);
		await sql.query("DELETE FROM bot_meta WHERE bot_id = $1 AND key = $2", [botId, key]);
	}
}

export async function cardSecretsUntil(sql: Sql, botId: string): Promise<number | undefined> {
	const ids = await idsOf(sql, botId, CARD_SECRETS);
	if (ids.length === 0) return undefined;
	const { rows } = await sql.query<{ until: string | null }>(
		`SELECT min(approvals.expires_at) AS until ${NEEDED} AND approvals.state = 'pending' AND approvals.expires_at > $3`,
		[botId, JSON.stringify(ids), Date.now()],
	);
	return rows[0]?.until ? Number(rows[0].until) : undefined;
}
