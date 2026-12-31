import { GROUP_EVENT } from "@heygofer/core/groups";
import { askedTerms, searchInTurn, type SearchTerm, spellings } from "@heygofer/core/memory";
import { project, splitAttachments, turnOf, type ViewExtras } from "@heygofer/core/threads";
import type { Database, Sql } from "@heygofer/ports";
import { type Entry, previewLine, type SearchHit } from "@heygofer/protocol";
import type { EntryRecord } from "@knightcode/durable";
import { viewExtras } from "../bots/actions.ts";
import { indexNewMessages } from "./message-index.ts";

export const MESSAGES_FOUND_MAX = 50;
const TERMS_MAX = 10;
const SEARCH_MS = 5_000;
const SNIPPET = 140;
const SNIPPET_BEFORE = 40;

type MessageHit = SearchHit & { at: number };
type Shown = { id: string; text: string; files: string[]; routineId?: string };

export async function searchChats(
	database: Database,
	accountId: string,
	query: string,
	names: { bots: ReadonlyMap<string, string>; groups: ReadonlyMap<string, string> },
): Promise<{ hits: SearchHit[]; more: boolean; late: boolean }> {
	const terms = askedTerms(query)
		.filter((term) => !term.part)
		.slice(0, TERMS_MAX);
	if (terms.length === 0) return { hits: [], more: false, late: false };
	const late = !(await indexNewMessages(database, accountId));
	const read = async (sql: Sql) => {
		await sql.query(`SET LOCAL statement_timeout = ${SEARCH_MS}`);
		return {
			said: await saidToBots(sql, terms, [...names.bots.keys()]),
			posted: await postedByHost(sql, terms, [...names.bots.keys()]),
			groups: await saidInGroups(sql, terms, [...names.groups.keys()]),
		};
	};
	const found = await searchInTurn(accountId, () => database.account(accountId, read));
	const words = terms.map((term) => new RegExp(beginning(term, "(?<![\\p{L}\\p{N}])"), "v"));
	const hits: MessageHit[] = [];
	for (const [botId, rows] of Map.groupBy(found.said, (row) => row.id)) {
		const title = names.bots.get(botId);
		if (title === undefined) continue;
		const extras = await viewExtras(database, accountId, botId);
		const turns = await database.account(accountId, (sql) =>
			turnsOf(
				sql,
				botId,
				rows.map((row) => Number(row.entry)),
			),
		);
		const all = turns.flatMap((turn) => shownIn(turn, extras));
		for (const row of rows) {
			const shown = all.find(({ id }) => id === row.entry || id.startsWith(`${row.entry}-forward-`));
			const snippet = shown && snippetOf(shown, words);
			if (!shown || snippet === undefined) continue;
			const routine = shown.routineId ? { routineId: shown.routineId } : {};
			hits.push({ kind: "message", id: shown.id, botId, title, snippet, at: Number(row.at), ...routine });
		}
	}
	for (const row of found.posted) {
		const title = names.bots.get(row.id);
		if (title === undefined) continue;
		for (const shown of wordsOf(row.entry)) {
			const snippet = snippetOf(shown, words);
			if (snippet !== undefined)
				hits.push({ kind: "message", id: shown.id, botId: row.id, title, snippet, at: Number(row.at) });
		}
	}
	for (const row of found.groups) {
		const title = names.groups.get(row.id);
		const { text, files } = row.author === "user" ? splitAttachments(row.text) : { text: row.text };
		const snippet = snippetOf({ text, files: (files ?? []).map((file) => file.name) }, words);
		if (title !== undefined && snippet !== undefined)
			hits.push({ kind: "message", id: `${row.id}-${row.seq}`, groupId: row.id, title, snippet, at: Number(row.at) });
	}
	hits.sort((a, b) => b.at - a.at);
	const cut = [found.said, found.posted, found.groups].some((rows) => rows.length === MESSAGES_FOUND_MAX);
	return { hits: hits.slice(0, MESSAGES_FOUND_MAX), more: cut || hits.length > MESSAGES_FOUND_MAX, late };
}

const SINCE_CLEARED =
	"COALESCE((SELECT NULLIF(value, '')::bigint FROM bot_meta m WHERE m.bot_id = h.bot_id AND m.key = 'cleared_at'), 0)";

const beginning = (term: SearchTerm, before: string) =>
	term.within ? term.word.replaceAll(".", "[.]") : `${before}(${spellings(term).join("|")})`;

const CHATS = "ANY(ARRAY(SELECT jsonb_array_elements_text($1::jsonb)))";

function matching(terms: readonly SearchTerm[], chats: readonly string[]): { where: string; values: string[] } {
	return {
		where: terms.map((_, index) => `lower(text) ~ $${index + 2}`).join(" AND "),
		values: [JSON.stringify(chats), ...terms.map((term) => beginning(term, "(^|[^[:alnum:]])"))],
	};
}

async function saidToBots(sql: Sql, terms: readonly SearchTerm[], bots: readonly string[]) {
	const { where, values } = matching(terms, bots);
	const { rows } = await sql.query<{ id: string; entry: string; at: string }>(
		`SELECT bot_id AS id, entry, at FROM history_search h
		 WHERE bot_id = ${CHATS} AND ${where} AND at >= ${SINCE_CLEARED}
		 ORDER BY at DESC LIMIT ${MESSAGES_FOUND_MAX}`,
		values,
	);
	return rows;
}

async function postedByHost(sql: Sql, terms: readonly SearchTerm[], bots: readonly string[]) {
	const { where, values } = matching(terms, bots);
	const { rows } = await sql.query<{ id: string; entry: Entry; at: string }>(
		`SELECT bot_id AS id, entry, created_at AS at FROM (
			SELECT bot_id, entry, created_at, concat_ws(' ', entry ->> 'text',
				(SELECT string_agg(value ->> 'name', ' ') FROM jsonb_array_elements(COALESCE(entry -> 'attachments', '[]'))),
				(SELECT string_agg(value ->> 'text', ' ') FROM jsonb_array_elements(COALESCE(entry -> 'messages', '[]')))) AS text
			FROM host_entries WHERE bot_id = ${CHATS} AND entry ->> 'kind' IN ('message', 'routine-run')) h
		 WHERE ${where} AND created_at >= ${SINCE_CLEARED} ORDER BY created_at DESC LIMIT ${MESSAGES_FOUND_MAX}`,
		values,
	);
	return rows;
}

async function saidInGroups(sql: Sql, terms: readonly SearchTerm[], groups: readonly string[]) {
	const { where, values } = matching(terms, groups);
	const { rows } = await sql.query<{ id: string; seq: number; author: string; text: string; at: string }>(
		`SELECT group_id AS id, seq, author, text, at FROM group_messages
		 WHERE group_id = ${CHATS} AND ${where} AND author <> $${values.length + 1}
		 ORDER BY at DESC LIMIT ${MESSAGES_FOUND_MAX}`,
		[...values, GROUP_EVENT],
	);
	return rows;
}

async function turnsOf(sql: Sql, botId: string, ids: readonly number[]): Promise<EntryRecord[][]> {
	const turns: EntryRecord[][] = [];
	for (const id of ids)
		if (!turns.some((turn) => turn.some((record) => Number(record.id) === id)))
			turns.push(await turnOf(sql, botId, id));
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
	const all = [text, ...files].join("\n").toLowerCase();
	if (!words.every((word) => word.test(all))) return undefined;
	const line = previewLine(text, Number.MAX_SAFE_INTEGER);
	const lower = line.toLowerCase();
	const places = words.map((word) => lower.search(word)).filter((place) => place >= 0);
	if (places.length === 0)
		return files.find((name) => words.some((word) => word.test(name.toLowerCase()))) ?? previewLine(text, SNIPPET);
	const at = Math.min(...places);
	if (at <= SNIPPET - SNIPPET_BEFORE) return previewLine(text, SNIPPET);
	const start = line.indexOf(" ", at - SNIPPET_BEFORE) + 1;
	const part = line.slice(start > at || start === 0 ? at : start);
	return `…${part.length > SNIPPET ? `${part.slice(0, SNIPPET).trimEnd()}…` : part}`;
}
