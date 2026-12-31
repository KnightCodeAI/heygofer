import { meta, ownerSpokeAt, setMeta } from "@heygofer/core/bots";
import { blockedAdvice, noteSignIn, otherRoutesHint } from "@heygofer/core/computers";
import { answeredCard, answerNote, ownerCardTools } from "@heygofer/core/inbox";
import { cardsEnded } from "@heygofer/core/channels";
import { cardAnswerNote, hostEntries, patchCard } from "@heygofer/core/threads";
import type { Card } from "@heygofer/protocol";
import type { Database } from "@heygofer/ports";
import type { ToolRegistration } from "@knightcode/durable";
import { type BotActionsConfig, cardsChanged, noteCard } from "./actions.ts";
import { botComputerName, LAST_PAGE_KEY } from "./bot-computer.ts";
import { tellWaitingChats } from "./channels.ts";
import { acquireComputer, type BotComputersConfig, handBackControl, releaseHold } from "./computers.ts";
import { computerLook } from "../computers/screen-actions.ts";
import { type BotInboxConfig, needsYouChanged, notifyOwner, resolveInboxItem } from "./inbox.ts";

const TAKEOVER_HOLD_MS = 30 * 60_000;

export function ownerCards(
	actions: BotActionsConfig,
	computers: BotComputersConfig | undefined,
	accountId: string,
	botId: string,
): ToolRegistration[] {
	const { database } = actions;
	return ownerCardTools({
		database,
		accountId,
		botId,
		waiting: (entryId, title, typed, choices) => ownerWaits(actions, accountId, botId, entryId, title, typed, choices),
		takeoverRequested: async () => {
			if (computers)
				await holdForTakeover(computers, database, accountId, botId).catch((error: unknown) =>
					console.error(`bot ${botId}: takeover hold`, error),
				);
		},
		...(computers
			? {
					beforeTakeover: () => lookBeforeTakeover(computers, database, accountId, botId),
					watchCheck: (entryId: string, site: string) => {
						if (!actions.tellBot) return;
						const config: OwnerAnswerConfig = {
							database,
							inbox: {
								pool: actions.pool,
								database,
								jobs: actions.jobs,
								...(actions.push ? { push: actions.push } : {}),
							},
							computers,
							tellBot: actions.tellBot,
						};
						void watchCheck(config, computers, accountId, botId, entryId).catch((error: unknown) =>
							console.error(`bot ${botId}: watching the check on ${site}`, error),
						);
					},
				}
			: {}),
	});
}

export const CHECK_POLL_MS = 2_500;
export const CHECK_WATCH_MS = 20 * 60_000;

async function lookBeforeTakeover(
	computers: BotComputersConfig,
	database: Database,
	accountId: string,
	botId: string,
): Promise<{ refused?: string; site?: string; check?: boolean }> {
	const page = await computerLook(computers, await botComputerName(database, accountId, botId), botId).catch(
		() => undefined,
	);
	const url = page?.url ?? (await database.account(accountId, (sql) => meta(sql, botId, LAST_PAGE_KEY))) ?? undefined;
	const site = siteOf(url);
	if (!site) return {};
	if (page?.blocked)
		return { refused: `Not asked: ${site} refuses automated visitors (${page.blocked}). ${blockedAdvice(page.url)}` };
	const { entries, since } = await database.account(accountId, async (sql) => ({
		entries: await hostEntries(sql, botId),
		since: await ownerSpokeAt(sql, botId),
	}));
	let asked = false;
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index]!;
		if (entry.kind === "message" && entry.role === "user") break;
		if (since !== undefined && entry.createdAt < since) break;
		if (entry.kind === "card" && entry.card.type === "takeover" && entry.card.site === site) {
			asked = true;
			break;
		}
	}
	if (asked)
		return {
			refused: `Not asked: you already asked the owner about ${site} in this task. Do not ask again. ${otherRoutesHint(url)} If none fits, tell the owner in one line what you could not do there.`,
		};
	return { site, check: Boolean(page?.challenge) };
}

async function watchCheck(
	config: OwnerAnswerConfig,
	computers: BotComputersConfig,
	accountId: string,
	botId: string,
	entryId: string,
	clock: { now(): number; sleep(ms: number): Promise<void> } = {
		now: Date.now,
		sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref?.()),
	},
): Promise<void> {
	const until = clock.now() + CHECK_WATCH_MS;
	const waits = async () => {
		const entries = await config.database.account(accountId, (sql) => hostEntries(sql, botId));
		const card = entries.find((entry) => entry.kind === "card" && entry.id === entryId);
		return (
			card?.kind === "card" &&
			card.card.type === "takeover" &&
			(card.card.state === "requested" || card.card.state === "active")
		);
	};
	let clear = 0;
	while (clock.now() < until) {
		await clock.sleep(CHECK_POLL_MS);
		if (!(await waits())) return;
		const page = await computerLook(computers, await botComputerName(config.database, accountId, botId), botId).catch(
			() => undefined,
		);
		clear = page && !page.challenge && !page.blocked ? clear + 1 : 0;
		if (clear >= 2) {
			await answerOwnerCard(config, accountId, botId, entryId, "cleared");
			return;
		}
	}
}

const siteOf = (url: string | undefined) => {
	try {
		return url && /^https?:/.test(url) ? new URL(url).hostname.replace(/^www\./, "") : undefined;
	} catch {
		return undefined;
	}
};

export async function ownerWaits(
	actions: BotActionsConfig,
	accountId: string,
	botId: string,
	entryId: string,
	title: string,
	typed: boolean,
	choices: readonly string[] = [],
): Promise<void> {
	const asking = await noteCard(actions, accountId, botId, [entryId]);
	await needsYouChanged(actions, accountId, [botId]);
	await cardsChanged(actions.pool, botId);
	await notifyOwner(actions, accountId, botId, "input", title);
	if (actions.channels) await tellWaitingChats(actions.channels, botId, asking, title, typed, choices);
}

async function holdForTakeover(
	computers: BotComputersConfig,
	database: Database,
	accountId: string,
	botId: string,
): Promise<void> {
	await releaseTakeover(computers, database, accountId, botId);
	const computer = await botComputerName(database, accountId, botId);
	const held = await acquireComputer(computers, computer, botId, "run", TAKEOVER_HOLD_MS);
	if (!("holdId" in held)) return;
	await database.account(accountId, (sql) =>
		setMeta(sql, accountId, botId, "takeover_hold", JSON.stringify({ computer, holdId: held.holdId })),
	);
}

export async function releaseTakeover(
	computers: BotComputersConfig,
	database: Database,
	accountId: string,
	botId: string,
): Promise<void> {
	const raw = await database.account(accountId, async (sql) => {
		const value = await meta(sql, botId, "takeover_hold");
		if (value) await setMeta(sql, accountId, botId, "takeover_hold", "");
		return value;
	});
	if (!raw) return;
	const { computer, holdId } = JSON.parse(raw) as { computer: string; holdId: string };
	await releaseHold(computers, computer, holdId).catch(() => undefined);
}

export interface OwnerAnswerConfig {
	database: Database;
	inbox: BotInboxConfig;
	computers?: BotComputersConfig;
	tellBot(accountId: string, botId: string, note: string, requestId: string): Promise<void>;
}

export async function answerOwnerCard(
	config: OwnerAnswerConfig,
	accountId: string,
	botId: string,
	entryId: string,
	value: string,
): Promise<void> {
	const answered = await config.database.account(accountId, (sql) =>
		patchCard(sql, botId, entryId, (card) => answeredCard(card, value)),
	);
	if (!answered) return;
	if (answered.type === "takeover" && answered.state === "released" && !answered.cleared && answered.site)
		await config.database
			.account(accountId, (sql) => noteSignIn(sql, accountId, botId, answered.site!, "owner"))
			.catch((error: unknown) => console.error(`bot ${botId}: sign-in note`, error));
	if (answered.type === "takeover" && config.computers)
		await handBackComputer(config.computers, config.database, accountId, botId).catch((error: unknown) =>
			console.error(`bot ${botId}: handing the computer back`, error),
		);
	await resolveInboxItem(config.inbox, accountId, { entryId });
	await cardsChanged(config.inbox.pool, botId);
	await config.tellBot(accountId, botId, cardAnswerNote(answerNote(answered)), `card:${entryId}`);
}

async function handBackComputer(
	computers: BotComputersConfig,
	database: Database,
	accountId: string,
	botId: string,
): Promise<void> {
	await releaseTakeover(computers, database, accountId, botId);
	await handBackControl(computers, await botComputerName(database, accountId, botId), botId);
}

export async function answerOpenQuestions(
	config: OwnerAnswerConfig,
	accountId: string,
	botId: string,
	text: string,
): Promise<void> {
	const answer = (card: Card) => (card.type === "question" ? answeredCard(card, text) : undefined);
	const answered = await config.database.account(accountId, async (sql) => {
		const ids: string[] = [];
		for (const entry of await hostEntries(sql, botId))
			if (entry.kind === "card" && answer(entry.card) && (await patchCard(sql, botId, entry.id, answer)))
				ids.push(entry.id);
		await cardsEnded(sql, botId, ids);
		return ids;
	});
	for (const entryId of answered) await resolveInboxItem(config.inbox, accountId, { entryId });
	if (answered.length > 0) await cardsChanged(config.inbox.pool, botId);
}
