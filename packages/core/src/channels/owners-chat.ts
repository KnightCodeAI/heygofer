import type { Sql } from "@heygofer/ports";
import { AccountState } from "../account/state.ts";
import type { ChannelId, ChannelLink } from "./contract.ts";
import { FOLLOW_UP_MS, routeCandidates } from "./router.ts";

const WHATSAPP_WINDOW_MS = 24 * 60 * 60_000;

export async function noteHeard(sql: Sql, link: ChannelLink, now = Date.now()): Promise<void> {
	await sql.query(
		"UPDATE channel_links SET last_heard_at = $4 WHERE channel = $1 AND external_chat = $2 AND account_id = $3 AND mode = 'direct'",
		[link.channel, link.externalChat, link.accountId, now],
	);
}

export async function ownersChat(
	sql: Sql,
	accountId: string,
	botId: string,
	at = Date.now(),
): Promise<ChannelLink | undefined> {
	if ((await new AccountState(sql, accountId).profile()).routinesInChat === false) return undefined;
	const { rows } = await sql.query<{ channel: ChannelId; external_chat: string; bot_id: string | null }>(
		`SELECT channel, external_chat, bot_id FROM channel_links
			WHERE account_id = $1 AND mode = 'direct' AND channel NOT IN ('email', 'api') AND (bot_id IS NULL OR bot_id = $2)
			AND last_heard_at > CASE channel WHEN 'whatsapp' THEN $3::bigint ELSE 0 END
			ORDER BY last_heard_at DESC, channel, external_chat LIMIT 1`,
		[accountId, botId, at - WHATSAPP_WINDOW_MS],
	);
	const [row] = rows;
	if (!row) return undefined;
	const shared = row.bot_id === null && (await routeCandidates(sql, accountId)).filter((bot) => !bot.paused).length > 1;
	return {
		channel: row.channel,
		externalChat: row.external_chat,
		accountId,
		botId,
		mode: "direct",
		...(shared ? { routed: true } : {}),
	};
}

export async function noteAnswered(sql: Sql, link: ChannelLink, now = Date.now()): Promise<void> {
	await sql.query(
		"UPDATE channel_links SET last_routed_at = $1 WHERE channel = $2 AND external_chat = $3 AND account_id = $4 AND bot_id IS NULL AND last_bot_id = $5",
		[now, link.channel, link.externalChat, link.accountId, link.botId],
	);
}

export async function noteSpokeUp(sql: Sql, link: ChannelLink, now = Date.now()): Promise<void> {
	await sql.query(
		`UPDATE channel_links SET last_bot_id = $1, last_routed_at = $2
			WHERE channel = $3 AND external_chat = $4 AND account_id = $5 AND bot_id IS NULL
			AND (last_bot_id = $1 OR last_routed_at IS NULL OR last_routed_at < $6)
			AND NOT EXISTS (SELECT 1 FROM channel_replies WHERE account_id = $5 AND bot_id <> $1 AND NOT parked
				AND link->>'channel' = $3 AND link->>'externalChat' = $4)`,
		[link.botId, now, link.channel, link.externalChat, link.accountId, now - FOLLOW_UP_MS],
	);
}
