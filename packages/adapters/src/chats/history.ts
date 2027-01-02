import { BotError, meta } from "@heygofer/core/bots";
import { redactSecrets, searchInTurn } from "@heygofer/core/memory";
import {
	entriesBefore,
	entriesFrom,
	fromTurnStart,
	project,
	QUOTE_SHOWN,
	restOfTurn,
	sinceCleared,
	startsTurn,
	viewOfFrames,
} from "@heygofer/core/threads";
import { framesSince } from "@heygofer/db";
import type { Database } from "@heygofer/ports";
import type { ConversationView, Entry } from "@heygofer/protocol";
import { type EntryRecord, UserEntry } from "@knightcode/durable";
import type pg from "pg";
import { viewExtras } from "../bots/actions.ts";
import { indexNewMessages } from "./message-index.ts";

export interface ChatHistoryConfig {
	pool: pg.Pool;
	database: Database;
}

const READ_ROWS = 120;
const READ_MAX = 2_000;
const PAGE_MAX = 500;
const AFTER_FOUND_ROWS = 60;

const storedId = (entryId: string) => Number(/^(\d{1,15})(?:-forward-\d+)?$/.exec(entryId)?.[1] ?? Number.NaN);
const timeOf = (record: EntryRecord | undefined) =>
	(record?.model?.[0] as { timestamp?: number } | undefined)?.timestamp;

type Page = { entries: Entry[]; from?: string };

async function olderPage(
	{ database }: ChatHistoryConfig,
	accountId: string,
	botId: string,
	before: number,
	enough: (entries: Entry[]) => boolean,
): Promise<Page> {
	const extras = await viewExtras(database, accountId, botId);
	const posted = extras.entries.map((entry) => {
		if (entry.kind !== "event" || !entry.retry) return entry;
		const { retry: _over, ...plain } = entry;
		return plain;
	});
	const [next] = await database.account(accountId, (sql) => entriesBefore(sql, botId, before + 1, 1));
	let records: EntryRecord[] = [];
	for (let size = READ_ROWS; ; size = Math.min(size * 2, READ_MAX)) {
		const end = records[0] ? Number(records[0].id) : before;
		const read = await database.account(accountId, (sql) => entriesBefore(sql, botId, end, size));
		records = [...read, ...records];
		const cleared =
			extras.clearedAt !== undefined && (timeOf(records.find(startsTurn)) ?? Number.MAX_VALUE) < extras.clearedAt;
		const more = read.length === size && !cleared;
		const whole = more ? fromTurnStart(records) : records;
		if (more && !(whole[0] && startsTurn(whole[0]))) continue;
		const since = more ? (timeOf(whole[0]) ?? 0) : 0;
		const until = timeOf(next) ?? timeOf(whole.findLast((record) => timeOf(record) !== undefined)) ?? 0;
		const { entries } = project({ docs: {} }, whole, false, {
			...extras,
			entries: posted.filter((entry) => entry.createdAt >= since && entry.createdAt < until),
		});
		if (more && !enough(entries) && records.length < READ_MAX) continue;
		return { entries, ...(more ? { from: String(whole[0]!.id) } : {}) };
	}
}

async function pageAround(
	config: ChatHistoryConfig,
	accountId: string,
	botId: string,
	view: ConversationView,
	id: number,
	wanted: number,
	keep: (entries: Entry[]) => Entry[],
): Promise<ConversationView> {
	const nothing = { entries: [], running: view.running, hasEarlier: false };
	if (Number.isNaN(id)) return nothing;
	const after = await config.database.account(accountId, (sql) => entriesFrom(sql, botId, id, AFTER_FOUND_ROWS));
	if (Number(after[0]?.id) !== id) return nothing;
	const turns = after.slice(1).filter(startsTurn);
	const end = turns.at(-1)?.id;
	const last =
		end ??
		(await config.database.account(accountId, (sql) => restOfTurn(sql, botId, id + 1))).at(-1)?.id ??
		after[0]!.id;
	const { entries, from } = await olderPage(
		config,
		accountId,
		botId,
		Number(last) + (end === undefined ? 1 : 0),
		(entries) => keep(entries).length >= wanted,
	);
	return {
		entries: keep(entries),
		running: view.running,
		hasEarlier: from !== undefined,
		...(from === undefined ? {} : { from }),
	};
}

async function sinceStored(
	{ database }: ChatHistoryConfig,
	accountId: string,
	botId: string,
	{ entries }: ConversationView,
	from: string,
): Promise<Entry[]> {
	const at = entries.findIndex((entry) => entry.id === from);
	if (at >= 0) return entries.slice(at);
	const [begins] = await database.account(accountId, (sql) => entriesFrom(sql, botId, storedId(from), 1));
	return entries.filter((entry) => entry.createdAt >= (timeOf(begins) ?? 0));
}

export async function chatHistory(
	config: ChatHistoryConfig,
	accountId: string,
	botId: string,
	{
		before,
		around,
		limit = 50,
		keep = (entries) => entries,
	}: { before?: string; around?: string; limit?: number; keep?: (entries: Entry[]) => Entry[] } = {},
): Promise<ConversationView> {
	const cleared = await config.database.account(accountId, (sql) => meta(sql, botId, "cleared_at"));
	const view = sinceCleared(
		viewOfFrames(await framesSince(config.pool, accountId, botId, undefined)),
		cleared ? Number(cleared) : undefined,
	);
	const wanted = Math.max(1, Math.min(limit, PAGE_MAX));
	const older = view.hasEarlier ? view.from : undefined;
	if (around !== undefined) return pageAround(config, accountId, botId, view, storedId(around), wanted, keep);
	const live = keep(older === undefined ? view.entries : await sinceStored(config, accountId, botId, view, older));
	const at = before === undefined ? live.length : live.findIndex((entry) => entry.id === before);
	const shown = live.slice(Math.max(0, at - wanted), Math.max(0, at));
	const page = (entries: Entry[], from: string | undefined): ConversationView => ({
		entries,
		running: view.running,
		...(view.activity ? { activity: view.activity } : {}),
		hasEarlier: from !== undefined,
		...(from === undefined ? {} : { from }),
	});
	if (at > wanted) return page(shown, shown[0]!.id);
	const start = at >= 0 ? older : before;
	if (start === undefined) return page(shown, undefined);
	if (Number.isNaN(storedId(start)))
		throw new BotError(400, "unknown_place", "There is no such place in this chat. Send the last page's `from`.");
	if (shown.length === wanted) return page(shown, start);
	const earlier = await olderPage(
		config,
		accountId,
		botId,
		storedId(start),
		(entries) => keep(entries).length >= wanted - shown.length,
	);
	return page([...keep(earlier.entries), ...shown], earlier.from);
}

type Said = { id: string; role: "user" | "assistant"; text: string; from?: string };

const saidIn = (entries: readonly Entry[]): Said[] =>
	entries.flatMap((entry): Said[] =>
		entry.kind === "message"
			? [entry]
			: entry.kind === "routine-run"
				? entry.messages.map(({ id, text }) => ({
						id: entry.id.startsWith("alongside-") ? `${entry.id}:${id}` : id,
						role: "assistant",
						text,
					}))
				: [],
	);

export async function chatMessage(
	config: ChatHistoryConfig,
	accountId: string,
	botId: string,
	messageId: string,
): Promise<Said | undefined> {
	const view = viewOfFrames(await framesSince(config.pool, accountId, botId, undefined));
	const wanted = ({ id }: Said) => id === messageId;
	const here = saidIn(view.entries).find(wanted);
	if (here || !view.hasEarlier) return here;
	const id = storedId(messageId);
	if (!Number.isNaN(id))
		return saidIn((await olderPage(config, accountId, botId, id + 1, () => true)).entries).find(wanted);
	const { entries, clearedAt = 0 } = await viewExtras(config.database, accountId, botId);
	return saidIn(entries.filter((entry) => entry.createdAt >= clearedAt)).find(wanted);
}

const AN_EARLIER_MESSAGE = "an earlier message";
const OUTSIDE_ROWS = 50;
const OUTSIDE_ROWS_MAX = 1_000;
const OUTSIDE_MS = 5_000;
const OUTSIDE_WORDS_MAX = 40;

const LINK_TARGET = /\]\([^()\s]*\)/g;
const LIST_NUMBER = /^[^\S\n]*\d{1,3}[.)]\s/gm;
const NOT_A_WORD = /[^\p{L}\p{N}]+/gu;
const wordsOf = (text: string) => text.replace(NOT_A_WORD, " ").trim();
const ownWords = (text: string) => wordsOf(text.replace(LINK_TARGET, "]").replace(LIST_NUMBER, " "));
const foldedWords = (text: string) => wordsOf(text.normalize("NFKC").toLowerCase());

type Quote = { own: string; folded: string; raw: string };
const quoteOf = (text: string): Quote => ({ own: ownWords(text), folded: foldedWords(text), raw: text.trim() });
const holdsOwn = (quote: Quote, text: string) =>
	quote.own ? ownWords(text).includes(quote.own) : text.includes(quote.raw);
const holdsOutside = (quote: Quote, text: string) =>
	quote.folded ? foldedWords(text).includes(quote.folded) || holdsOwn(quote, text) : text.includes(quote.raw);

class OutOfTime extends Error {}

async function outsideAuthor(
	{ database }: ChatHistoryConfig,
	accountId: string,
	botId: string,
	said: string,
	clearedAt: number | undefined,
): Promise<string | undefined> {
	const quote = quoteOf(redactSecrets(said));
	if (!quote.folded) return undefined;
	const until = Date.now() + OUTSIDE_MS;
	const whole = await indexNewMessages(database, accountId, botId);
	const patterns = [...new Set(foldedWords(quote.own).split(" "))]
		.filter((word) => word && (/^[\x20-\x7e]*$/.test(word) || word.toUpperCase() === word))
		.sort((a, b) => b.length - a.length)
		.slice(0, OUTSIDE_WORDS_MAX)
		.map((word) => `%${word}%`);
	try {
		const signal = AbortSignal.timeout(Math.max(1, until - Date.now()));
		return await searchInTurn(
			accountId,
			async () => {
				let before = Number.MAX_SAFE_INTEGER;
				for (let size = OUTSIDE_ROWS; ; size = Math.min(size * 4, OUTSIDE_ROWS_MAX)) {
					const left = until - Date.now();
					if (left <= 0) throw new OutOfTime();
					const { rows } = await database.account(accountId, async (sql) => {
						await sql.query(`SET LOCAL statement_timeout = ${Math.ceil(left)}`);
						return sql.query<{ entry: string; at: string; text: string }>(
							`SELECT entry, at, text FROM history_search
						 WHERE bot_id = $1 AND role = 'user' AND entry < $2 AND text LIKE '%~~~ outside text from %'
							AND lower(normalize(text, NFKC)) LIKE ALL(ARRAY(SELECT jsonb_array_elements_text($3::jsonb)))
						 ORDER BY entry DESC LIMIT ${size}`,
							[botId, before, JSON.stringify(patterns)],
						);
					});
					const records = rows.map(
						({ entry, text }) =>
							({
								id: Number(entry),
								kind: UserEntry.kind,
								model: [{ role: "user", content: text }],
							}) as unknown as EntryRecord,
					);
					const at = new Map(rows.map((row) => [row.entry, Number(row.at)]));
					const author = saidIn(project({ docs: {} }, records, false).entries).find(
						({ from, text }) => from && holdsOutside(quote, text),
					);
					if (author) {
						const when = at.get(author.id.split("-")[0]!) ?? 0;
						return clearedAt !== undefined && when < clearedAt ? AN_EARLIER_MESSAGE : author.from;
					}
					if (rows.length < size) return whole ? undefined : AN_EARLIER_MESSAGE;
					before = Number(rows.at(-1)!.entry);
				}
			},
			signal,
		);
	} catch (error) {
		if (
			!(error instanceof OutOfTime) &&
			!(error instanceof DOMException) &&
			(error as { code?: string }).code !== "57014"
		)
			console.error(`chat ${botId}: a quote's author could not be looked up`, error);
		return AN_EARLIER_MESSAGE;
	}
}

export async function quotedFrom(
	config: ChatHistoryConfig,
	accountId: string,
	botId: string,
	said: string,
	messageId?: string,
): Promise<string | undefined> {
	const shown = said.slice(0, QUOTE_SHOWN);
	if (!shown.trim()) return undefined;
	const cleared = await config.database.account(accountId, (sql) => meta(sql, botId, "cleared_at"));
	const clearedAt = cleared ? Number(cleared) : undefined;
	const live = viewOfFrames(await framesSince(config.pool, accountId, botId, undefined)).entries;
	const kept = saidIn(clearedAt === undefined ? live : live.filter((entry) => entry.createdAt >= clearedAt));
	const gone = saidIn(clearedAt === undefined ? [] : live.filter((entry) => entry.createdAt < clearedAt));
	const named = messageId ? await chatMessage(config, accountId, botId, messageId) : undefined;
	if (named?.from) return gone.some(({ id }) => id === named.id) ? AN_EARLIER_MESSAGE : named.from;
	const quote = quoteOf(shown);
	const outside =
		kept.find((message) => message.from && holdsOutside(quote, message.text))?.from ??
		(gone.some((message) => message.from && holdsOutside(quote, message.text)) ? AN_EARLIER_MESSAGE : undefined) ??
		(await outsideAuthor(config, accountId, botId, shown, clearedAt));
	if (outside) return outside;
	return (named ? [named] : kept).some((message) => holdsOwn(quote, message.text)) ? undefined : AN_EARLIER_MESSAGE;
}
