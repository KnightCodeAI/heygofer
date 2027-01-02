import { BotError, meta } from "@heygofer/core/bots";
import { redactSecrets } from "@heygofer/core/memory";
import {
	entriesBefore,
	entriesFrom,
	fromTurnStart,
	project,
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

const plain = (text: string) =>
	text
		.replace(/\]\([^()\s]*\)/g, "]")
		.replace(/^\s*\d{1,3}[.)]\s/gm, " ")
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim();

async function outsideAuthor(
	{ database }: ChatHistoryConfig,
	accountId: string,
	botId: string,
	quote: string,
): Promise<string | undefined> {
	const words = plain(redactSecrets(quote));
	if (!words) return undefined;
	const whole = await indexNewMessages(database, accountId, botId);
	const until = Date.now() + OUTSIDE_MS;
	let before = Number.MAX_SAFE_INTEGER;
	for (let size = OUTSIDE_ROWS; ; size = Math.min(size * 4, OUTSIDE_ROWS_MAX)) {
		const { rows } = await database.account(accountId, (sql) =>
			sql.query<{ entry: string; text: string }>(
				`SELECT entry, text FROM history_search
				 WHERE bot_id = $1 AND role = 'user' AND entry < $2 AND text LIKE '%~~~ outside text from %'
					AND text LIKE ALL(ARRAY(SELECT jsonb_array_elements_text($3::jsonb)))
				 ORDER BY entry DESC LIMIT ${size}`,
				[botId, before, JSON.stringify(words.split(" ").map((word) => `%${word}%`))],
			),
		);
		const records = rows.map(
			({ entry, text }) =>
				({
					id: Number(entry),
					kind: UserEntry.kind,
					model: [{ role: "user", content: text }],
				}) as unknown as EntryRecord,
		);
		const author = saidIn(project({ docs: {} }, records, false).entries).find(
			({ from, text }) => from && plain(text).includes(words),
		);
		if (author) return author.from;
		if (rows.length < size) return whole ? undefined : AN_EARLIER_MESSAGE;
		if (Date.now() > until) return AN_EARLIER_MESSAGE;
		before = Number(rows.at(-1)!.entry);
	}
}

export async function quotedFrom(
	config: ChatHistoryConfig,
	accountId: string,
	botId: string,
	quote: string,
	messageId?: string,
): Promise<string | undefined> {
	if (!quote.trim()) return undefined;
	const named = messageId ? await chatMessage(config, accountId, botId, messageId) : undefined;
	if (named?.from) return named.from;
	const words = plain(quote);
	const holds = ({ text }: Said) => (words ? plain(text).includes(words) : text.includes(quote.trim()));
	const said = saidIn(viewOfFrames(await framesSince(config.pool, accountId, botId, undefined)).entries);
	const outside =
		said.find((message) => message.from && holds(message))?.from ??
		(await outsideAuthor(config, accountId, botId, quote));
	if (outside) return outside;
	return (named ? [named] : said).some(holds) ? undefined : AN_EARLIER_MESSAGE;
}
