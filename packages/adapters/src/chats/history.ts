import { meta } from "@heygofer/core/bots";
import {
	entriesBefore,
	entriesFrom,
	fromTurnStart,
	project,
	sinceCleared,
	startsTurn,
	viewOfFrames,
} from "@heygofer/core/threads";
import { framesSince } from "@heygofer/db";
import type { Database } from "@heygofer/ports";
import type { ConversationView, Entry } from "@heygofer/protocol";
import type { EntryRecord } from "@knightcode/durable";
import type pg from "pg";
import { viewExtras } from "../bots/actions.ts";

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
	for (;;) {
		const end = records[0] ? Number(records[0].id) : before;
		const read = await database.account(accountId, (sql) => entriesBefore(sql, botId, end, READ_ROWS));
		records = [...read, ...records];
		const cleared =
			extras.clearedAt !== undefined && (timeOf(records.find(startsTurn)) ?? Number.MAX_VALUE) < extras.clearedAt;
		const more = read.length === READ_ROWS && !cleared;
		const whole = more ? fromTurnStart(records) : records;
		if (more && !(whole[0] && startsTurn(whole[0])) && records.length < READ_MAX) continue;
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
): Promise<ConversationView> {
	const nothing = { entries: [], running: view.running, hasEarlier: false };
	if (Number.isNaN(id)) return nothing;
	const after = await config.database.account(accountId, (sql) => entriesFrom(sql, botId, id, AFTER_FOUND_ROWS));
	if (Number(after[0]?.id) !== id) return nothing;
	const turns = after.slice(1).filter(startsTurn);
	const end = turns.length > 0 ? turns.at(-1)! : after.at(-1)!;
	const { entries, from } = await olderPage(
		config,
		accountId,
		botId,
		Number(end.id) + (turns.length > 0 ? 0 : 1),
		(entries) => entries.length >= wanted,
	);
	return { entries, running: view.running, hasEarlier: from !== undefined, ...(from === undefined ? {} : { from }) };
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
	if (around !== undefined) return pageAround(config, accountId, botId, view, storedId(around), wanted);
	const live = keep(
		older === undefined
			? view.entries
			: view.entries.slice(
					Math.max(
						0,
						view.entries.findIndex((entry) => entry.id === older),
					),
				),
	);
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
	if (start === undefined || Number.isNaN(storedId(start))) return page(shown, undefined);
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

export async function chatEntry(
	config: ChatHistoryConfig,
	accountId: string,
	botId: string,
	entryId: string,
): Promise<Entry | undefined> {
	const view = viewOfFrames(await framesSince(config.pool, accountId, botId, undefined));
	const here = view.entries.find((entry) => entry.id === entryId);
	const id = storedId(entryId);
	if (here || !view.hasEarlier || Number.isNaN(id)) return here;
	const { entries } = await olderPage(config, accountId, botId, id + 1, () => true);
	return entries.find((entry) => entry.id === entryId);
}
