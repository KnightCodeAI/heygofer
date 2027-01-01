import type { Database, Sql } from "@heygofer/ports";
import { AccountState } from "../account/state.ts";
import { SettingsStore } from "../bots/settings.ts";
import { approvalReply, isOnlyNo } from "./commands.ts";
import { type ChannelDelivery, type ChannelId, type ChannelLink, DRAWS_BUTTONS } from "./contract.ts";
import { FOLLOW_UP_MS, sharedByBots, withoutName } from "./router.ts";

const DAY_MS = 24 * 60 * 60_000;

export async function noteHeard(sql: Sql, link: ChannelLink, now = Date.now()): Promise<void> {
	await sql.query(
		"UPDATE channel_links SET last_heard_at = $4 WHERE channel = $1 AND external_chat = $2 AND account_id = $3 AND mode = 'direct'",
		[link.channel, link.externalChat, link.accountId, now],
	);
}

const IN_CHAT = "channel = $1 AND external_chat = $2 AND account_id = $3 AND mode = 'direct'";

const NO_FOR = "no:";
const RUN = "run:";

export const wordsOfRun = (submissionId: string) => `${RUN}${submissionId}`;

const yesIsFor = (sql: Sql, link: ChannelLink, marks: readonly string[], instead?: string) =>
	sql.query(`UPDATE channel_links SET yes_for = $4 WHERE ${IN_CHAT} AND ($5::text IS NULL OR yes_for ? $5)`, [
		link.channel,
		link.externalChat,
		link.accountId,
		JSON.stringify(marks),
		instead ?? null,
	]);

export async function askInChat(
	database: Database,
	link: ChannelLink,
	marks: readonly string[],
	send: () => Promise<ChannelDelivery | undefined>,
): Promise<void> {
	const sending = `sending:${crypto.randomUUID()}`;
	const ofRuns = marks.filter((mark) => mark.startsWith(RUN));
	const noted = await database
		.account(link.accountId, (sql) => yesIsFor(sql, link, [sending, ...ofRuns]))
		.catch((error: unknown) => void console.error(`chat of ${link.accountId}: noting a question`, error));
	const sent = await send();
	if (sent?.ok && noted) await database.account(link.accountId, (sql) => yesIsFor(sql, link, marks, sending));
}

export async function otherWordsCame(sql: Sql, link: ChannelLink, own: readonly string[] = []): Promise<void> {
	await sql.query(
		`UPDATE channel_links SET yes_for = '[]' WHERE ${IN_CHAT} AND yes_for <> '[]'
			AND NOT yes_for ?| ARRAY(SELECT jsonb_array_elements_text($4::jsonb))`,
		[link.channel, link.externalChat, link.accountId, JSON.stringify(own)],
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
export const OLD_BUTTON = "That button no longer works. Type yes or no, or answer in HeyGofer.";

const NAMES_MAX = 3;

export interface TypedAnswer {
	said?: string;
	marks?: string[];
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
	const mark = (id: string) => (decision === "deny" ? `${NO_FOR}${id}` : id);
	const meant = card && (card.yes || (decision === "deny" && card.no));
	const saysMore = decision === "deny" && !isOnlyNo(words);
	if (!decision || (saysMore && (which || another || !meant)))
		return { questions: own.filter((one) => one.question).map((one) => one.id) };
	if (which) {
		const marks: string[] = [];
		const ways = await Promise.all(
			bots.slice(0, NAMES_MAX).map(async (id) => {
				const { name: bot } = await new SettingsStore(sql, link.accountId, id).read();
				const [only, more] = shown.filter((one) => one.botId === id);
				if (!more) marks.push(mark(only!.id));
				return `"${bot}, ${words.toLowerCase()}" for ${more ? "one of its cards" : `"${only!.title}"`}`;
			}),
		);
		return { said: `Which one is that for? Reply ${ways.join(" or ")}.`, marks, questions: [] };
	}
	if (!card) return { questions: [] };
	if (another) {
		const how = DRAWS_BUTTONS.includes(link.channel) ? "Tap the button on the one you mean, or answer" : "Answer";
		return { said: `${own.length} cards from ${name} wait for you here. ${how} in HeyGofer: ${where}`, questions: [] };
	}
	if (card.question) return { questions: [card.id] };
	if (!meant) {
		const does = decision === "deny" ? "decline" : "approve";
		return { said: `To ${does} "${card.title}", reply "${typed}" once more.`, marks: [mark(card.id)], questions: [] };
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
}

async function shownCards(sql: Sql, link: ChannelLink, now = Date.now()): Promise<ShownCard[]> {
	const { rows } = await sql.query<ShownCard>(
		`SELECT asked.card AS id, r.bot_id AS "botId", bool_or(e.id IS NOT NULL) AS question,
				COALESCE(max(a.action->>'title'), max(e.entry->'card'->>'question')) AS title,
				bool_or(l.yes_for ? asked.card) AS yes,
				bool_or(l.yes_for ? ('${NO_FOR}' || asked.card)) AS no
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
