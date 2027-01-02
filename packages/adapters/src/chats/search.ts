import { GROUP_EVENT } from "@heygofer/core/groups";
import {
	askedTerms,
	lowered,
	SEARCH_TEXT_MAX,
	searchInTurn,
	type SearchTerm,
	spellings,
	UNSPACED,
} from "@heygofer/core/memory";
import {
	project,
	ROUTINE_RUN_ENTRY,
	splitAttachments,
	splitReplyContext,
	turnOf,
	type ViewExtras,
} from "@heygofer/core/threads";
import type { Database, Sql } from "@heygofer/ports";
import { type Entry, previewLine, type SearchHit } from "@heygofer/protocol";
import { type EntryRecord, ROOT_CONVERSATION_ID } from "@knightcode/durable";
import { viewExtras } from "../bots/actions.ts";
import { indexNewMessages } from "./message-index.ts";

export const MESSAGES_FOUND_MAX = 50;
const ROWS = 500;
const HITS_AT_ONCE = 10;
const TERMS_MAX = 10;
const SEARCH_MS = 5_000;
const SNIPPET = 140;
const SNIPPET_BEFORE = 40;

type MessageHit = SearchHit & { at: number };
type Shown = { id: string; text: string; files: string[]; routineId?: string };
type SaidRow = { id: string; entry: string; at: string; headed: string | null; prompt: boolean };

class OutOfTime extends Error {}

export async function searchChats(
	database: Database,
	accountId: string,
	query: string,
	names: { bots: ReadonlyMap<string, string>; groups: ReadonlyMap<string, string> },
	signal?: AbortSignal,
): Promise<{ hits: SearchHit[]; more: boolean; late: boolean; noWord?: true }> {
	const terms = termsOf(query);
	if (terms.length === 0) return { hits: [], more: false, late: false, noWord: true };
	const late = !(await indexNewMessages(database, accountId));
	const words = terms.map((term) => new RegExp(pattern(term, IN_JS), "v"));
	const found = await searchInTurn(
		accountId,
		async () => {
			const until = Date.now() + SEARCH_MS;
			const inTime = <T>(read: (sql: Sql) => Promise<T>): Promise<T> => {
				signal?.throwIfAborted();
				const left = until - Date.now();
				if (left <= 0) throw new OutOfTime();
				return database.account(accountId, async (sql) => {
					await sql.query(`SET LOCAL statement_timeout = ${left}`);
					return read(sql);
				});
			};
			const extras = new Map<string, ViewExtras>();
			const lastTurns = new Map<string, EntryRecord[][]>();
			const extrasOf = async (botId: string) => {
				const known = extras.get(botId) ?? (await viewExtras(database, accountId, botId));
				extras.set(botId, known);
				return known;
			};
			async function* said() {
				for await (const rows of pagesOf((skip) =>
					inTime((sql) => saidToBots(sql, terms, [...names.bots.keys()], skip)),
				)) {
					yield [];
					const mayShow = rows.filter(
						(row) => !row.prompt && (row.headed === null || ownWordsMatch(row.headed, words)),
					);
					for (let from = 0; from < mayShow.length; from += HITS_AT_ONCE)
						yield await saidHits(mayShow.slice(from, from + HITS_AT_ONCE));
				}
			}
			async function saidHits(rows: readonly SaidRow[]): Promise<MessageHit[]> {
				const hits: MessageHit[] = [];
				for (const [botId, ofBot] of Map.groupBy(rows, (row) => row.id)) {
					const title = names.bots.get(botId);
					if (title === undefined) continue;
					const known = await extrasOf(botId);
					const ids = ofBot.map((row) => Number(row.entry));
					const turns = await inTime((sql) => turnsOf(sql, botId, ids, until, lastTurns.get(botId) ?? []));
					lastTurns.set(botId, turns);
					const all = turns.flatMap((turn) => shownIn(turn, known));
					for (const row of ofBot) {
						for (const shown of all) {
							if (shown.id !== row.entry && !shown.id.startsWith(`${row.entry}-forward-`)) continue;
							const snippet = snippetOf(shown, words);
							if (snippet === undefined) continue;
							const routine = shown.routineId ? { routineId: shown.routineId } : {};
							hits.push({ kind: "message", id: shown.id, botId, title, snippet, at: Number(row.at), ...routine });
						}
					}
				}
				return hits;
			}
			async function* posted() {
				for await (const rows of pagesOf((skip) =>
					inTime((sql) => postedByHost(sql, terms, [...names.bots.keys()], skip)),
				))
					yield rows.flatMap((row) =>
						wordsOf(row.entry).flatMap((shown): MessageHit[] => {
							const title = names.bots.get(row.id);
							const snippet = snippetOf(shown, words);
							if (title === undefined || snippet === undefined) return [];
							return [{ kind: "message", id: shown.id, botId: row.id, title, snippet, at: Number(row.at) }];
						}),
					);
			}
			async function* inGroups() {
				for await (const rows of pagesOf((skip) =>
					inTime((sql) => saidInGroups(sql, terms, [...names.groups.keys()], skip)),
				))
					yield rows.flatMap((row): MessageHit[] => {
						const title = names.groups.get(row.id);
						const { text, files } = row.author === "user" ? splitAttachments(row.text) : { text: row.text };
						const snippet = snippetOf({ text, files: (files ?? []).map((file) => file.name) }, words);
						if (title === undefined || snippet === undefined) return [];
						const id = `${row.id}-${row.seq}`;
						return [{ kind: "message", id, groupId: row.id, title, snippet, at: Number(row.at) }];
					});
			}
			return [await newest(posted()), await newest(inGroups()), await newest(said())];
		},
		signal,
	);
	const hits = found.flatMap((source) => source.hits).sort((a, b) => b.at - a.at);
	return {
		hits: hits.slice(0, MESSAGES_FOUND_MAX),
		more: hits.length > MESSAGES_FOUND_MAX || found.some((source) => source.more),
		late,
	};
}

async function* pagesOf<Row>(read: (skip: number) => Promise<Row[]>): AsyncGenerator<Row[]> {
	for (let skip = 0; ; skip += ROWS) {
		const rows = await read(skip);
		yield rows;
		if (rows.length < ROWS) return;
	}
}

async function newest(found: AsyncIterable<MessageHit[]>): Promise<{ hits: MessageHit[]; more: boolean }> {
	const hits = new Map<string, MessageHit>();
	let searched = false;
	try {
		for await (const some of found) {
			searched = true;
			for (const hit of some) hits.set(`${hit.botId ?? hit.groupId} ${hit.id}`, hit);
			if (hits.size > MESSAGES_FOUND_MAX) return { hits: [...hits.values()], more: true };
		}
	} catch (error) {
		const late = error instanceof OutOfTime || (error as { code?: unknown }).code === "57014";
		if (!searched || !late) throw error;
		return { hits: [...hits.values()], more: true };
	}
	return { hits: [...hits.values()], more: false };
}

function ownWordsMatch(stored: string, words: readonly RegExp[]): boolean {
	const { text, files = [] } = splitAttachments(stored);
	const own = lowered([splitReplyContext(text).text, ...files.map((file) => file.name)].join("\n"));
	return words.every((word) => word.test(own));
}

const SINCE_CLEARED =
	"COALESCE((SELECT NULLIF(value, '')::bigint FROM bot_meta m WHERE m.bot_id = h.bot_id AND m.key = 'cleared_at'), 0)";

const withSeparateAccents = (words: readonly string[]) =>
	[...new Set(words.flatMap((word) => [word, word.normalize("NFD")]))].join("|");

const DIGIT = /^\p{Nd}$/u;
const WRITTEN_ONTO_A_WORD: readonly [RegExp, string][] = [
	[/^\p{Script=Arabic}/u, "(?:[وف]?[بكل]?(?:ال)?|[وف]?لل)"],
	[/^\p{Script=Hebrew}/u, "[ושהבכלמ]{0,4}"],
];

function termsOf(query: string): SearchTerm[] {
	const words = askedTerms(query).filter((term) => !term.part);
	if (words.length === 0) return [];
	const digits = query.slice(0, SEARCH_TEXT_MAX).match(LONE_DIGIT) ?? [];
	const numbers = [...new Set(digits)].map((word) => ({ word, within: false, forms: [word], wholes: [] }));
	return [...words, ...numbers].slice(0, TERMS_MAX);
}

interface Dialect {
	before: string;
	digit: string;
	letter: string;
}
const IN_JS: Dialect = {
	before: "(?<![\\p{L}\\p{N}])",
	digit: "\\p{Nd}",
	letter: `[[\\p{L}\\p{M}\\p{N}]--${UNSPACED}]`,
};
export const UNSPACED_IN_POSTGRES =
	"[\\u0e01-\\u0edf\\u1000-\\u109f\\u1780-\\u17f9\\u19e0-\\u19ff\\u2e80-\\u302d\\u3030-\\u30ff\\u3190-\\u319f\\u31c0-\\u3247\\u3280-\\u32b0\\u32c0-\\u9fff\\ua9e0-\\ua9fe\\uaa60-\\uaa7f\\uf900-\\ufad9\\ufe45-\\ufe46\\uff61-\\uff9f\\U000116d0-\\U000116e3\\U00016fe2-\\U00016fe3\\U00016ff0-\\U00016ff6\\U0001aff0-\\U0001b167\\U0001d360-\\U0001d371\\U0001f200-\\U0001f251\\U00020000-\\U00033479]";
const IN_POSTGRES: Dialect = {
	before: "(^|[^[:alnum:]])",
	digit: "\\d",
	letter: `(?!${UNSPACED_IN_POSTGRES})[[:alnum:]]`,
};
const SIGN = "[@._:\\/,\\-]?";
const loneDigit = (digit: string, letter: string) => `(?<!${letter}${SIGN})${digit}(?!${SIGN}${letter})`;
const LONE_DIGIT = new RegExp(loneDigit(IN_JS.digit, IN_JS.letter), "gv");

function pattern(term: SearchTerm, { before, digit, letter }: Dialect): string {
	const { word } = term;
	if (DIGIT.test(word)) return loneDigit(word, letter);
	const joined = /[@._:/-]/.test(word);
	if (term.within && !joined) return `(${withSeparateAccents([word])})`;
	const onto = word.length > 2 ? (WRITTEN_ONTO_A_WORD.find(([script]) => script.test(word))?.[1] ?? "") : "";
	const words = withSeparateAccents(joined ? [word.replaceAll(".", "[.]")] : spellings(term));
	const openStart = joined && /^\P{L}/u.test(word);
	const wholeEnd = joined && /\p{Nd}$/u.test(word);
	return `${openStart ? "" : before + onto}(${words})${wholeEnd ? `(?!${SIGN}${digit})` : ""}`;
}

const CHATS = "ANY(ARRAY(SELECT jsonb_array_elements_text($1::jsonb)))";

function matching(terms: readonly SearchTerm[], chats: readonly string[]): { where: string; values: string[] } {
	return {
		where: terms.map((_, index) => `lower(text) ~ $${index + 2}`).join(" AND "),
		values: [JSON.stringify(chats), ...terms.map((term) => pattern(term, IN_POSTGRES))],
	};
}

async function saidToBots(sql: Sql, terms: readonly SearchTerm[], bots: readonly string[], skip: number) {
	const { where, values } = matching(terms, bots);
	const { rows } = await sql.query<SaidRow>(
		`SELECT id, entry, at, CASE WHEN role = 'user' AND text LIKE '<%' THEN text END AS headed,
			role = 'user' AND text LIKE 'Routine "%' AND EXISTS (SELECT 1 FROM durable_entries e
				WHERE e.storage_key = 'bot:' || h.id AND e.conversation_id = $${values.length + 1} AND e.id = h.entry
					AND e.record::json ->> 'kind' = $${values.length + 2}) AS prompt
		 FROM (SELECT bot_id AS id, entry, at, role, text FROM history_search h
			WHERE bot_id = ${CHATS} AND ${where} AND at >= ${SINCE_CLEARED}
			ORDER BY at DESC, bot_id, entry DESC LIMIT ${ROWS} OFFSET ${skip}) h
		 ORDER BY at DESC, id, entry DESC`,
		[...values, ROOT_CONVERSATION_ID, ROUTINE_RUN_ENTRY],
	);
	return rows;
}

async function postedByHost(sql: Sql, terms: readonly SearchTerm[], bots: readonly string[], skip: number) {
	const { where, values } = matching(terms, bots);
	const { rows } = await sql.query<{ id: string; entry: Entry; at: string }>(
		`SELECT bot_id AS id, entry, created_at AS at FROM (
			SELECT bot_id, id, entry, created_at, concat_ws(' ', entry ->> 'text',
				(SELECT string_agg(value ->> 'name', ' ') FROM jsonb_array_elements(COALESCE(entry -> 'attachments', '[]'))),
				(SELECT string_agg(value ->> 'text', ' ') FROM jsonb_array_elements(COALESCE(entry -> 'messages', '[]')))) AS text
			FROM host_entries WHERE bot_id = ${CHATS} AND entry ->> 'kind' IN ('message', 'routine-run')) h
		 WHERE ${where} AND created_at >= ${SINCE_CLEARED}
		 ORDER BY created_at DESC, bot_id, id DESC LIMIT ${ROWS} OFFSET ${skip}`,
		values,
	);
	return rows;
}

async function saidInGroups(sql: Sql, terms: readonly SearchTerm[], groups: readonly string[], skip: number) {
	const { where, values } = matching(terms, groups);
	const { rows } = await sql.query<{ id: string; seq: number; author: string; text: string; at: string }>(
		`SELECT group_id AS id, seq, author, text, at FROM group_messages
		 WHERE group_id = ${CHATS} AND ${where} AND author <> $${values.length + 1}
		 ORDER BY at DESC, group_id, seq DESC LIMIT ${ROWS} OFFSET ${skip}`,
		[...values, GROUP_EVENT],
	);
	return rows;
}

async function turnsOf(
	sql: Sql,
	botId: string,
	ids: readonly number[],
	until: number,
	known: readonly EntryRecord[][],
): Promise<EntryRecord[][]> {
	const turns: EntryRecord[][] = [];
	for (const id of ids) {
		const holds = (turn: EntryRecord[]) => turn.some((record) => Number(record.id) === id);
		if (turns.some(holds)) continue;
		const turn = known.find(holds);
		turns.push(
			turn ??
				(await turnOf(sql, botId, id, () => {
					if (Date.now() > until) throw new OutOfTime();
				})),
		);
	}
	return turns;
}

function shownIn(turn: readonly EntryRecord[], extras: ViewExtras): Shown[] {
	const events = extras.entries.filter((entry) => entry.kind === "event");
	return project({ docs: {} }, turn, false, { ...extras, entries: events }).entries.flatMap(wordsOf);
}

function wordsOf(entry: Entry): Shown[] {
	if (entry.kind === "message")
		return [
			{
				id: entry.id,
				text: entry.text,
				files: (entry.attachments ?? []).map((file) => file.name),
				...(entry.routineId ? { routineId: entry.routineId } : {}),
			},
		];
	if (entry.kind !== "routine-run" || entry.status === "quiet") return [];
	return entry.messages.map((message) => ({
		id: entry.id.startsWith("alongside-") ? `${entry.id}:${message.id}` : message.id,
		text: message.text,
		files: [],
	}));
}

function snippetOf({ text, files }: Pick<Shown, "text" | "files">, words: readonly RegExp[]): string | undefined {
	const all = lowered([text, ...files].join("\n"));
	if (!words.every((word) => word.test(all))) return undefined;
	const line = previewLine(text, Number.MAX_SAFE_INTEGER);
	const lower = lowered(line);
	const places = words.map((word) => lower.search(word)).filter((place) => place >= 0);
	if (places.length === 0)
		return files.find((name) => words.some((word) => word.test(lowered(name)))) ?? previewLine(text, SNIPPET);
	const at = Math.min(...places);
	if (at <= SNIPPET - SNIPPET_BEFORE) return previewLine(text, SNIPPET);
	const start = line.indexOf(" ", at - SNIPPET_BEFORE) + 1;
	const part = line.slice(start > at || start === 0 ? at : start);
	return `…${part.length > SNIPPET ? `${part.slice(0, SNIPPET).trimEnd()}…` : part}`;
}
