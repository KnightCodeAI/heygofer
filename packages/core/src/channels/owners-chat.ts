import type { Sql } from "@heygofer/ports";
import { AccountState } from "../account/state.ts";
import { SettingsStore } from "../bots/settings.ts";
import { approvalReply, isOnlyNo } from "./commands.ts";
import { type ChannelId, type ChannelLink, DRAWS_BUTTONS } from "./contract.ts";
import { FOLLOW_UP_MS, sharedByBots, withoutName } from "./router.ts";

const DAY_MS = 24 * 60 * 60_000;

export async function noteHeard(sql: Sql, link: ChannelLink, now = Date.now()): Promise<void> {
	await sql.query(
		"UPDATE channel_links SET last_heard_at = $4 WHERE channel = $1 AND external_chat = $2 AND account_id = $3 AND mode = 'direct'",
		[link.channel, link.externalChat, link.accountId, now],
	);
}

const IN_CHAT = "channel = $1 AND external_chat = $2 AND account_id = $3 AND mode = 'direct'";

async function yesIsFor(sql: Sql, link: ChannelLink, marks: readonly string[]): Promise<void> {
	await sql.query(`UPDATE channel_links SET yes_for = $4 WHERE ${IN_CHAT}`, [
		link.channel,
		link.externalChat,
		link.accountId,
		JSON.stringify(marks),
	]);
}

const NO_FOR = "no:";
const NAMED = "named:";

export const wordsOfRun = (submissionId: string) => `run:${submissionId}`;

export async function cardShown(sql: Sql, link: ChannelLink, marks: readonly string[]): Promise<void> {
	const ofOthers = (await shownCards(sql, link)).filter(
		(card) => card.botId !== link.botId && (card.yes || card.named),
	);
	await yesIsFor(sql, link, [...marks, ...ofOthers.map((card) => `${NAMED}${card.id}`)]);
}

export async function otherWordsCame(sql: Sql, link: ChannelLink, own: readonly string[] = []): Promise<void> {
	const { rows } = await sql.query(
		`SELECT 1 FROM channel_links WHERE ${IN_CHAT} AND yes_for <> '[]'
			AND NOT yes_for ?| ARRAY(SELECT jsonb_array_elements_text($4::jsonb)) FOR UPDATE`,
		[link.channel, link.externalChat, link.accountId, JSON.stringify(own)],
	);
	if (rows.length) await cardShown(sql, link, []);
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
export const OLD_BUTTON = "That button no longer works. Type yes or no, or answer in HeyGofer.";

const NAMES_MAX = 3;

export interface TypedAnswer {
	said?: string;
	decision?: "allow" | "deny";
	card?: string;
	questions: string[];
}

export async function typedAnswer(
	sql: Sql,
	link: ChannelLink,
	text: string,
	name: string,
	where: string,
): Promise<TypedAnswer> {
	const typed = text.trim();
	const words = withoutName(typed, name);
	const decision = approvalReply(typed) ?? approvalReply(words);
	const shown = await shownCards(sql, link);
	const own = shown.filter((card) => card.botId === link.botId);
	const named = words !== typed;
	const [card, another] = own;
	const bots = [...new Set(shown.map((one) => one.botId))];
	const which = !named && bots.length > 1;
	const meant = card && (card.yes || (named && card.named) || (decision === "deny" && card.no));
	const saysMore = decision === "deny" && !isOnlyNo(words);
	if (!decision || (saysMore && (which || another || !meant)))
		return { questions: own.filter((one) => one.question).map((one) => one.id) };
	if (which) {
		const ways = await Promise.all(
			bots.slice(0, NAMES_MAX).map(async (id) => {
				const { name: bot } = await new SettingsStore(sql, link.accountId, id).read();
				const [only, more] = shown.filter((one) => one.botId === id);
				return `"${bot}, ${words.toLowerCase()}" for ${more ? "one of its cards" : `"${only!.title}"`}`;
			}),
		);
		await yesIsFor(
			sql,
			link,
			shown.map((one) => `${NAMED}${one.id}`),
		);
		return { said: `Which one is that for? Reply ${ways.join(" or ")}.`, questions: [] };
	}
	if (!card) return { questions: [] };
	if (another) {
		const how = DRAWS_BUTTONS.includes(link.channel) ? "Tap the button on the one you mean, or answer" : "Answer";
		return { said: `${own.length} cards from ${name} wait for you here. ${how} in HeyGofer: ${where}`, questions: [] };
	}
	if (card.question) return { questions: [card.id] };
	if (!meant) {
		await yesIsFor(sql, link, [decision === "deny" ? `${NO_FOR}${card.id}` : card.id]);
		const does = decision === "deny" ? "decline" : "approve";
		return { said: `To ${does} "${card.title}", reply "${typed}" once more.`, questions: [] };
	}
	return { decision, card: card.id, questions: [] };
}

interface ShownCard {
	id: string;
	botId: string;
	question: boolean;
	title: string;
	yes: boolean;
	no: boolean;
	named: boolean;
}

async function shownCards(sql: Sql, link: ChannelLink, now = Date.now()): Promise<ShownCard[]> {
	const { rows } = await sql.query<ShownCard>(
		`SELECT asked.card AS id, r.bot_id AS "botId", bool_or(e.id IS NOT NULL) AS question,
				COALESCE(max(a.action->>'title'), max(e.entry->'card'->>'question')) AS title,
				bool_or(l.yes_for ? asked.card) AS yes,
				bool_or(l.yes_for ? ('${NO_FOR}' || asked.card)) AS no,
				bool_or(l.yes_for ? ('${NAMED}' || asked.card)) AS named
			FROM channel_replies r
			CROSS JOIN LATERAL jsonb_array_elements_text(r.cards) AS asked(card)
			JOIN channel_links l ON l.channel = $2 AND l.external_chat = $3 AND l.account_id = $1
			LEFT JOIN approvals a ON a.id = asked.card AND a.bot_id = r.bot_id AND a.state = 'pending' AND a.expires_at > $5
			LEFT JOIN host_entries e ON e.id = asked.card AND e.bot_id = r.bot_id
				AND e.entry->'card'->>'type' = 'question' AND e.entry->'card'->>'answer' IS NULL
			WHERE r.account_id = $1 AND r.link->>'channel' = $2 AND r.link->>'externalChat' = $3
			AND (l.bot_id IS NULL OR r.bot_id = $4) AND (a.id IS NOT NULL OR e.id IS NOT NULL)
			GROUP BY asked.card, r.bot_id ORDER BY r.bot_id, asked.card`,
		[link.accountId, link.channel, link.externalChat, link.botId, now],
	);
	return rows;
}
