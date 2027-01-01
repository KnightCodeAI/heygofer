import { cardsBeside, ownersChat } from "@heygofer/core/channels";
import { deliveryTime, isQuietTime, preparationState } from "@heygofer/core/nudges";
import type { Database } from "@heygofer/ports";
import type pg from "pg";
import { cardsChanged } from "../bots/actions.ts";
import { type BotChannelsConfig, sendReply, voiceNotesFor } from "../bots/channels.ts";
import type { JobAdder } from "../providers/jobs/graphile/index.ts";

export interface RoutineSaid {
	requestId: string;
	text: string;
	result?: { answer: string | undefined; since: number };
}

export async function sayInOwnersChat(
	config: { pool: pg.Pool; database: Database; channels: BotChannelsConfig; jobs: Pick<JobAdder, "add"> },
	bot: { accountId: string; botId: string },
	{ requestId, text, result }: RoutineSaid,
	delivered: ReadonlySet<string> = new Set(),
): Promise<void> {
	const { database, channels, jobs } = config;
	const { accountId, botId } = bot;
	const { link, later, cards } = await database.account(accountId, async (sql) => {
		const now = Date.now();
		const prefs = result && (await preparationState(sql, accountId));
		const later = prefs && isQuietTime(prefs) ? (deliveryTime(prefs, now) ?? undefined) : undefined;
		return {
			link: await ownersChat(sql, accountId, botId, later?.getTime() ?? now),
			later,
			cards: result ? await cardsBeside(sql, botId, requestId) : [],
		};
	});
	if (!link || (result && delivered.has(`${link.channel}:${link.externalChat}:${result.answer}`))) return;
	const reply = {
		requestId,
		link,
		text,
		byItself: true,
		own: cards,
		attempt: 1,
		...(result ? { createdAt: result.since } : {}),
	};
	const voiceNotes = await voiceNotesFor(database, channels, bot, reply);
	if (!text && voiceNotes.length === 0) return;
	if (later)
		await jobs.add(
			"chat-reply",
			{ accountId, botId, reply: { ...reply, attempt: 2 } },
			{ jobKey: `chat-reply:${requestId}`, runAt: later, maxAttempts: 1 },
		);
	else if (await sendReply(database, channels, jobs, bot, reply, voiceNotes)) await cardsChanged(config.pool, botId);
}
