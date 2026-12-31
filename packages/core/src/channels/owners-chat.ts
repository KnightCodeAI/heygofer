import type { Sql } from "@heygofer/ports";
import { AccountState } from "../account/state.ts";
import { SettingsStore } from "../bots/settings.ts";
import { approvalReply } from "./commands.ts";
import type { ChannelId, ChannelLink, InboundMessage } from "./contract.ts";
import { FOLLOW_UP_MS, sharedByBots, withoutName } from "./router.ts";

const DAY_MS = 24 * 60 * 60_000;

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
		[accountId, botId, at - DAY_MS],
	);
	const [row] = rows;
	if (!row) return undefined;
	const shared = row.bot_id === null && (await sharedByBots(sql, accountId));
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
			AND NOT EXISTS (SELECT 1 FROM channel_replies WHERE account_id = $5 AND bot_id <> $1 AND created_at > $7
				AND link->>'channel' = $3 AND link->>'externalChat' = $4)`,
		[link.botId, now, link.channel, link.externalChat, link.accountId, now - FOLLOW_UP_MS, now - DAY_MS],
	);
}

export const CARD_ENDED = "That card was already answered or has expired.";

const NAMES_MAX = 3;

export async function unclearAnswer(
	sql: Sql,
	link: ChannelLink,
	{ text, tap }: Pick<InboundMessage, "text" | "tap">,
	name: string,
): Promise<string | undefined> {
	const words = text.trim();
	if (tap ? withoutName(words, name) !== words : !approvalReply(words)) return undefined;
	const waiting = await waitingInChat(sql, link);
	if (waiting.length < 2 && !(tap && link.routed)) return undefined;
	if (waiting.length === 0) return CARD_ENDED;
	const ways = waiting.slice(0, NAMES_MAX).map((bot) => `"${bot}, ${words.toLowerCase()}"`);
	return `Which bot is that for? Start with its name, such as ${ways.join(" or ")}.`;
}

async function waitingInChat(sql: Sql, link: ChannelLink, now = Date.now()): Promise<string[]> {
	const { rows } = await sql.query<{ bot_id: string }>(
		`SELECT DISTINCT bot_id FROM (
				SELECT r.bot_id, c.card FROM channel_replies r, jsonb_array_elements_text(r.cards) AS c(card)
					WHERE r.account_id = $1 AND r.link->>'channel' = $2 AND r.link->>'externalChat' = $3
				UNION ALL SELECT bot_id, id FROM approvals WHERE bot_id = $4
				UNION ALL SELECT bot_id, id FROM host_entries WHERE bot_id = $4
			) asked
			WHERE EXISTS (SELECT 1 FROM channel_links WHERE channel = $2 AND external_chat = $3 AND bot_id IS NULL)
			AND (EXISTS (SELECT 1 FROM approvals a WHERE a.id = asked.card AND a.state = 'pending' AND a.expires_at > $5)
				OR EXISTS (SELECT 1 FROM host_entries e WHERE e.id = asked.card
					AND e.entry->'card'->>'type' = 'question' AND e.entry->'card'->>'answer' IS NULL))
			ORDER BY bot_id`,
		[link.accountId, link.channel, link.externalChat, link.botId, now],
	);
	return Promise.all(rows.map(async (row) => (await new SettingsStore(sql, link.accountId, row.bot_id).read()).name));
}
