import type { Note, NoteLetGo } from "@heygofer/protocol";
import type { Sql } from "@heygofer/ports";
import { SettingsStore } from "../bots/settings.ts";
import { Inbox } from "../inbox/inbox.ts";
import { redactSecrets } from "./redact.ts";

export type LetGoReason = NoteLetGo["reason"];

export const LET_GO_KEPT_MS = 30 * 86_400_000;

export function noteEndDate(value: string | undefined): string | undefined {
	const day = value?.trim();
	return day && /^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(Date.parse(`${day}T00:00:00Z`)) ? day : undefined;
}

export function lastDayEverywhere(now = Date.now()): string {
	return new Date(now - 12 * 3_600_000).toISOString().slice(0, 10);
}

const VISIBLE = "NOT pending AND archived_at IS NULL AND (ends_on IS NULL OR ends_on >= $today)";

export type NoteType = Note["type"];

export interface NoteInput {
	name: string;
	description: string;
	body: string;
	type?: NoteType;
	evergreen?: boolean;
	outside?: boolean;
	pending?: boolean;
	endsOn?: string;
	quote?: string;
	site?: string;
}

export interface StoredNote extends Note {
	version: number;
	evergreen: boolean;
	createdAt: number;
	pending: boolean;
	endsOn?: string;
	letGo?: NoteLetGo;
	quote?: string;
}

type Row = {
	name: string;
	description: string;
	type: NoteType;
	body: string;
	version: string;
	evergreen: boolean;
	outside: boolean;
	pending: boolean;
	ends_on: string | null;
	archived_at: string | null;
	archived_reason: LetGoReason | null;
	quote: string | null;
	site: string | null;
	created_at: string;
	updated_at: string;
};

const COLUMNS =
	"name, description, type, body, version, evergreen, outside, pending, ends_on, archived_at, archived_reason, quote, site, created_at, updated_at";

const toNote = (row: Row): StoredNote => ({
	name: row.name,
	description: row.description,
	type: row.type,
	body: row.body,
	version: Number(row.version),
	evergreen: row.evergreen,
	outside: row.outside,
	pending: row.pending,
	shared: false,
	...(row.ends_on ? { endsOn: row.ends_on } : {}),
	...(row.archived_at ? { letGo: { at: Number(row.archived_at), reason: row.archived_reason ?? "forgotten" } } : {}),
	...(row.quote ? { quote: row.quote } : {}),
	...(row.site ? { site: row.site } : {}),
	createdAt: Number(row.created_at),
	updatedAt: Number(row.updated_at),
});

export const SITE_NOTES_SHOWN = 5;

export function siteOf(value: string): string | undefined {
	const trimmed = value.trim().toLowerCase();
	if (!trimmed) return undefined;
	try {
		const host = new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`).hostname;
		return /^[a-z0-9.-]+\.[a-z0-9-]+$|^localhost$/.test(host) ? host.replace(/^www\./, "") : undefined;
	} catch {
		return undefined;
	}
}

const DAY = 86_400_000;
export const isoDay = (time: number) => new Date(time).toISOString().slice(0, 10);

export function absoluteDates(text: string, writtenAt: number): string {
	return text
		.replace(/\byesterday\b/gi, `on ${isoDay(writtenAt - DAY)}`)
		.replace(/\btomorrow\b/gi, `on ${isoDay(writtenAt + DAY)}`)
		.replace(/\btoday\b/gi, `on ${isoDay(writtenAt)}`);
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

export const noteName = (name: string) => oneLine(redactSecrets(name));

export function anyWord(query: string): string | undefined {
	const words = query.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [];
	return words.length > 0 ? [...new Set(words)].join(" | ") : undefined;
}

const pendingNoteEntry = (botId: string, name: string) => `note:${botId}:${name}`;

export class NotesStore {
	readonly #sql: Sql;
	readonly #accountId: string;
	readonly #botId: string;

	constructor(sql: Sql, accountId: string, botId: string) {
		this.#sql = sql;
		this.#accountId = accountId;
		this.#botId = botId;
	}

	async write(note: NoteInput, at = Date.now()): Promise<StoredNote> {
		const name = noteName(note.name);
		if (!name) throw new Error("a note needs a name");
		const pending = note.pending ?? note.outside ?? false;
		const { rows } = await this.#sql.query<{ version: string }>(
			"INSERT INTO notes_state (bot_id, account_id, version) VALUES ($1, $2, 1) ON CONFLICT (bot_id) DO UPDATE SET version = notes_state.version + 1 RETURNING version",
			[this.#botId, this.#accountId],
		);
		const stored = await this.#sql.query<Row>(
			`INSERT INTO notes (account_id, bot_id, name, description, type, body, version, evergreen, outside, pending, ends_on, quote, site, created_at, updated_at)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $12, $13, $14, $11, $11)
			 ON CONFLICT (bot_id, name) DO UPDATE SET description = excluded.description, type = excluded.type, body = excluded.body,
			   version = excluded.version, evergreen = excluded.evergreen, outside = excluded.outside, pending = excluded.pending,
			   ends_on = excluded.ends_on, quote = excluded.quote, site = COALESCE(excluded.site, notes.site),
			   archived_at = NULL, archived_reason = NULL, updated_at = excluded.updated_at
			 RETURNING ${COLUMNS}`,
			[
				this.#accountId,
				this.#botId,
				name,
				oneLine(redactSecrets(note.description)),
				note.type ?? "fact",
				redactSecrets(note.body),
				Number(rows[0]!.version),
				note.evergreen === true,
				note.outside === true,
				pending,
				at,
				noteEndDate(note.endsOn) ?? null,
				note.quote ? redactSecrets(note.quote).slice(0, 400) : null,
				(note.site && siteOf(note.site)) ?? null,
			],
		);
		if (pending) await this.#waiting(name, oneLine(redactSecrets(note.description)));
		else await new Inbox(this.#sql, this.#accountId).resolveEntry(pendingNoteEntry(this.#botId, name));
		return toNote(stored.rows[0]!);
	}

	async #waiting(name: string, description: string): Promise<void> {
		const entryId = pendingNoteEntry(this.#botId, name);
		const { rows } = await this.#sql.query("SELECT 1 FROM inbox_items WHERE entry_id = $1 AND NOT done", [entryId]);
		if (rows.length > 0) return;
		const bot = (await new SettingsStore(this.#sql, this.#accountId, this.#botId).read()).name;
		await new Inbox(this.#sql, this.#accountId).add({
			kind: "review",
			botId: this.#botId,
			title: `${bot} wants to remember: ${description}`.slice(0, 200),
			detail:
				"It was written after reading outside text, so the bot does not use it until you keep it. Keep or delete it in the bot's Memory.",
			entryId,
		});
	}

	async approve(name: string): Promise<StoredNote | undefined> {
		const { rows } = await this.#sql.query<Row>(
			`UPDATE notes SET pending = false WHERE bot_id = $1 AND name = $2 RETURNING ${COLUMNS}`,
			[this.#botId, name],
		);
		await new Inbox(this.#sql, this.#accountId).resolveEntry(pendingNoteEntry(this.#botId, name));
		return rows[0] && toNote(rows[0]);
	}

	async forSite(site: string, now = Date.now()): Promise<StoredNote[]> {
		const host = siteOf(site);
		if (!host) return [];
		const { rows } = await this.#sql.query<Row>(
			`SELECT ${COLUMNS} FROM notes WHERE bot_id = $1 AND site = $3 AND ${VISIBLE.replace("$today", "$2")}
			 ORDER BY updated_at DESC LIMIT ${SITE_NOTES_SHOWN}`,
			[this.#botId, lastDayEverywhere(now), host],
		);
		return rows.map(toNote);
	}

	async active(now = Date.now()): Promise<StoredNote[]> {
		const { rows } = await this.#sql.query<Row>(
			`SELECT ${COLUMNS} FROM notes WHERE bot_id = $1 AND ${VISIBLE.replace("$today", "$2")} ORDER BY updated_at DESC`,
			[this.#botId, lastDayEverywhere(now)],
		);
		return rows.map(toNote);
	}

	async letGo(name: string, reason: LetGoReason, at = Date.now()): Promise<boolean> {
		const { rows } = await this.#sql.query<{ pending: boolean }>(
			"UPDATE notes SET archived_at = $3, archived_reason = $4 WHERE bot_id = $1 AND name = $2 AND archived_at IS NULL RETURNING pending",
			[this.#botId, name, at, reason],
		);
		await this.#reviewed(rows.map((row) => ({ ...row, name })));
		return rows.length > 0;
	}

	async #reviewed(gone: readonly { name: string; pending: boolean }[]): Promise<void> {
		for (const note of gone)
			if (note.pending)
				await new Inbox(this.#sql, this.#accountId).resolveEntry(pendingNoteEntry(this.#botId, note.name));
	}

	async lock(): Promise<void> {
		await this.#sql.query("SELECT 1 FROM notes_state WHERE bot_id = $1 FOR UPDATE", [this.#botId]);
		await this.#sql.query("SELECT 1 FROM notes WHERE bot_id = $1 ORDER BY name FOR UPDATE", [this.#botId]);
	}

	async bringBack(name: string, now = Date.now()): Promise<StoredNote | undefined> {
		await this.lock();
		const note = await this.get(name);
		if (!note) return undefined;
		const { endsOn, ...kept } = note;
		const ended = note.letGo?.reason === "ended" || (endsOn !== undefined && endsOn < lastDayEverywhere(now));
		if (!note.letGo && !ended) return note;
		return this.write(
			{
				...kept,
				...(endsOn && !ended ? { endsOn } : {}),
				body: absoluteDates(note.body, note.updatedAt),
			},
			now,
		);
	}

	async past(query: string | undefined, limit: number, now = Date.now()): Promise<StoredNote[]> {
		const words = query ? anyWord(query) : undefined;
		const { rows } = await this.#sql.query<Row>(
			`SELECT ${COLUMNS} FROM notes WHERE bot_id = $1 AND NOT pending
			 AND (archived_reason IN ('ended', 'contradicted') OR (archived_at IS NULL AND ends_on < $2))
			 ${words ? "AND search @@ to_tsquery('simple', $4)" : ""}
			 ORDER BY COALESCE(archived_at, updated_at) DESC LIMIT $3`,
			[this.#botId, lastDayEverywhere(now), limit, ...(words ? [words] : [])],
		);
		return rows.map(toNote);
	}

	async letGoEnded(now = Date.now()): Promise<string[]> {
		const { rows } = await this.#sql.query<{ name: string; pending: boolean }>(
			"UPDATE notes SET archived_at = $2, archived_reason = 'ended' WHERE bot_id = $1 AND archived_at IS NULL AND ends_on < $3 RETURNING name, pending",
			[this.#botId, now, lastDayEverywhere(now)],
		);
		await this.#reviewed(rows);
		return rows.map((row) => row.name);
	}

	async purgeLetGo(now = Date.now()): Promise<number> {
		const { rows } = await this.#sql.query<{ name: string; pending: boolean }>(
			"DELETE FROM notes WHERE bot_id = $1 AND archived_at < $2 RETURNING name, pending",
			[this.#botId, now - LET_GO_KEPT_MS],
		);
		await this.#reviewed(rows);
		for (const row of rows)
			await this.#sql.query("DELETE FROM note_vectors WHERE bot_id = $1 AND name = $2", [this.#botId, row.name]);
		return rows.length;
	}

	async get(name: string): Promise<StoredNote | undefined> {
		const { rows } = await this.#sql.query<Row>(`SELECT ${COLUMNS} FROM notes WHERE bot_id = $1 AND name = $2`, [
			this.#botId,
			name,
		]);
		return rows[0] && toNote(rows[0]);
	}

	async list(): Promise<StoredNote[]> {
		const { rows } = await this.#sql.query<Row>(
			`SELECT ${COLUMNS} FROM notes WHERE bot_id = $1 ORDER BY updated_at DESC`,
			[this.#botId],
		);
		return rows.map(toNote);
	}

	async delete(name: string): Promise<{ wasPending: boolean } | undefined> {
		const { rows } = await this.#sql.query<{ pending: boolean }>(
			"DELETE FROM notes WHERE bot_id = $1 AND name = $2 RETURNING pending",
			[this.#botId, name],
		);
		await this.#sql.query("DELETE FROM note_vectors WHERE bot_id = $1 AND name = $2", [this.#botId, name]);
		await this.#reviewed(rows.map((row) => ({ ...row, name })));
		return rows[0] && { wasPending: rows[0].pending };
	}

	async indexText(): Promise<string> {
		return (await this.active())
			.map((note) => `- ${note.name}: ${note.description}${note.endsOn ? ` (until ${note.endsOn})` : ""}`)
			.join("\n");
	}

	async keywordMatches(query: string, limit: number): Promise<{ name: string; rank: number }[]> {
		const words = anyWord(query);
		if (!words) return [];
		const { rows } = await this.#sql.query<{ name: string; rank: number }>(
			`SELECT name, ts_rank(search, to_tsquery('simple', $2)) AS rank FROM notes WHERE bot_id = $1 AND ${VISIBLE.replace("$today", "$4")} AND search @@ to_tsquery('simple', $2) ORDER BY rank DESC LIMIT $3`,
			[this.#botId, words, limit, lastDayEverywhere()],
		);
		return rows.map((row) => ({ name: row.name, rank: Number(row.rank) }));
	}

	async vector(name: string, version: number, model: string): Promise<number[] | undefined> {
		const { rows } = await this.#sql.query<{ vector: string }>(
			"SELECT vector FROM note_vectors WHERE bot_id = $1 AND name = $2 AND version = $3 AND model = $4",
			[this.#botId, name, version, model],
		);
		return rows[0] ? (JSON.parse(rows[0].vector) as number[]) : undefined;
	}

	async setVector(name: string, version: number, model: string, vector: number[]): Promise<void> {
		await this.#sql.query(
			"INSERT INTO note_vectors (account_id, bot_id, name, version, model, vector) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (bot_id, name) DO UPDATE SET version = excluded.version, model = excluded.model, vector = excluded.vector",
			[this.#accountId, this.#botId, name, version, model, JSON.stringify(vector)],
		);
	}
}
