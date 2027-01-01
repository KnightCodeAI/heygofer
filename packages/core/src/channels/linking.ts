import type { Sql } from "@heygofer/ports";
import { sha256 } from "../auth/util.ts";
import type { ChannelId, StoredLink } from "./contract.ts";

const CODE_TTL_MS = 10 * 60_000;
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export async function issueLinkCode(
	sql: Sql,
	input: { channel: ChannelId; accountId: string },
	now = Date.now(),
): Promise<{ code: string; expiresAt: number }> {
	const bytes = crypto.getRandomValues(new Uint8Array(8));
	const code = [...bytes].map((b) => ALPHABET[b % ALPHABET.length]).join("");
	const expiresAt = now + CODE_TTL_MS;
	await sql.query("INSERT INTO link_codes (code_hash, channel, account_id, expires_at) VALUES ($1, $2, $3, $4)", [
		await sha256(code),
		input.channel,
		input.accountId,
		expiresAt,
	]);
	return { code, expiresAt };
}

export async function spendSlackCode(sql: Sql, code: string, now = Date.now()): Promise<boolean> {
	if (!/^[\w.-]{1,512}$/.test(code)) return false;
	await sql.query("DELETE FROM slack_codes WHERE seen_at < $1", [now - 2 * CODE_TTL_MS]);
	const { rows } = await sql.query(
		"INSERT INTO slack_codes (code_hash, seen_at) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING code_hash",
		[await sha256(code.toLowerCase()), now],
	);
	return rows.length > 0;
}

export const ROOM_TAKEN =
	"This room is linked to another HeyGofer account. Unlink it there first, then send a new code.";

export async function lockChat(sql: Sql, channel: ChannelId, externalChat: string): Promise<void> {
	await sql.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`chat-link:${channel}:${externalChat}`]);
}

export async function consumeLinkCode(
	sql: Sql,
	input: { channel: ChannelId; code: string; externalChat: string; group?: boolean },
	now = Date.now(),
): Promise<StoredLink | "taken" | undefined> {
	const code = input.code.trim().toUpperCase();
	if (!/^[A-Z2-9]{8}$/.test(code)) return undefined;
	const { rows } = await sql.query<{ account_id: string }>(
		"DELETE FROM link_codes WHERE code_hash = $1 AND channel = $2 AND expires_at > $3 RETURNING account_id",
		[await sha256(code), input.channel, now],
	);
	const row = rows[0];
	if (!row) return undefined;
	// A group (a Telegram group's negative id, a Slack channel) starts with the bot answering only when it is named.
	const mode = (input.group ?? input.externalChat.startsWith("-")) ? "mentions" : "direct";
	if (mode === "mentions") {
		await lockChat(sql, input.channel, input.externalChat);
		const held = await linkFor(sql, input.channel, input.externalChat);
		if (held && held.accountId !== row.account_id) return "taken";
	}
	return setLink(sql, {
		channel: input.channel,
		externalChat: input.externalChat,
		accountId: row.account_id,
		mode,
	});
}

export async function setLink(sql: Sql, link: StoredLink, now = Date.now()): Promise<StoredLink> {
	await sql.query(
		"INSERT INTO channel_links (channel, external_chat, account_id, bot_id, mode, created_at, last_heard_at) VALUES ($1, $2, $3, $4, $5, $6, $6) " +
			"ON CONFLICT (channel, external_chat) DO UPDATE SET account_id = excluded.account_id, bot_id = excluded.bot_id, mode = excluded.mode, last_bot_id = NULL, last_routed_at = NULL, last_heard_at = excluded.last_heard_at, yes_for = excluded.yes_for",
		[link.channel, link.externalChat, link.accountId, link.botId ?? null, link.mode, now],
	);
	await sql.query(
		"DELETE FROM channel_replies WHERE link ->> 'channel' = $1 AND link ->> 'externalChat' = $2 AND account_id <> $3",
		[link.channel, link.externalChat, link.accountId],
	);
	return {
		channel: link.channel,
		externalChat: link.externalChat,
		accountId: link.accountId,
		mode: link.mode,
		...(link.botId ? { botId: link.botId } : {}),
	};
}

export async function unlink(
	sql: Sql,
	accountId: string,
	channel: ChannelId,
	externalChat: string | null = null,
): Promise<void> {
	await sql.query(
		"DELETE FROM channel_links WHERE account_id = $1 AND channel = $2 AND external_chat = COALESCE($3, external_chat)",
		[accountId, channel, externalChat],
	);
	await sql.query(
		"DELETE FROM channel_replies WHERE account_id = $1 AND link ->> 'channel' = $2 AND link ->> 'externalChat' = COALESCE($3, link ->> 'externalChat')",
		[accountId, channel, externalChat],
	);
}

export async function stillLinked(
	sql: Sql,
	link: { channel: ChannelId; externalChat: string; accountId: string },
): Promise<boolean> {
	if (link.channel === "email" || link.channel === "api") return true;
	return (await linkFor(sql, link.channel, link.externalChat))?.accountId === link.accountId;
}

export async function linkFor(sql: Sql, channel: ChannelId, externalChat: string): Promise<StoredLink | undefined> {
	const { rows } = await sql.query<{
		account_id: string;
		bot_id: string | null;
		mode: StoredLink["mode"];
		last_bot_id: string | null;
		last_routed_at: string | null;
	}>(
		"SELECT account_id, bot_id, mode, last_bot_id, last_routed_at FROM channel_links WHERE channel = $1 AND external_chat = $2",
		[channel, externalChat],
	);
	const row = rows[0];
	return row
		? {
				channel,
				externalChat,
				accountId: row.account_id,
				mode: row.mode,
				...(row.bot_id ? { botId: row.bot_id } : {}),
				...(row.last_bot_id ? { lastBotId: row.last_bot_id } : {}),
				...(row.last_routed_at ? { lastRoutedAt: Number(row.last_routed_at) } : {}),
			}
		: undefined;
}

export async function noteRouted(
	sql: Sql,
	channel: ChannelId,
	externalChat: string,
	botId: string,
	now = Date.now(),
): Promise<void> {
	await sql.query(
		"UPDATE channel_links SET last_bot_id = $1, last_routed_at = $2 WHERE channel = $3 AND external_chat = $4",
		[botId, now, channel, externalChat],
	);
}

export async function slackInstaller(
	sql: Sql,
	team: string,
	accountId: string,
): Promise<{ ownerUserId?: string } | undefined> {
	const { rows } = await sql.query<{ owner_user_id: string | null }>(
		"SELECT owner_user_id FROM slack_teams WHERE team_id = $1 AND account_id = $2",
		[team, accountId],
	);
	const row = rows[0];
	return row ? (row.owner_user_id ? { ownerUserId: row.owner_user_id } : {}) : undefined;
}
