import type { InboxItem, InboxKind, Task } from "@heygofer/protocol";
import type { Sql } from "@heygofer/ports";

export const APPROVAL_TTL_MS = 24 * 60 * 60_000;

export function lastDayEverywhere(now = Date.now()): string {
	return new Date(now - 12 * 3_600_000).toISOString().slice(0, 10);
}

type ItemRow = {
	id: string;
	kind: InboxKind;
	bot_id: string;
	title: string;
	detail: string | null;
	entry_id: string | null;
	approval_id: string | null;
	created_at: string | number;
	pinned: boolean;
	done: boolean;
	read: boolean;
};

type TaskRow = {
	id: string;
	title: string;
	owner_bot: string | null;
	status: Task["status"];
	due: string | number | null;
	source: Task["source"];
	created_at: string | number;
};

const toItem = (row: ItemRow): InboxItem => ({
	id: row.id,
	kind: row.kind,
	botId: row.bot_id,
	title: row.title,
	...(row.detail ? { detail: row.detail } : {}),
	...(row.entry_id ? { entryId: row.entry_id } : {}),
	...(row.approval_id ? { approvalId: row.approval_id } : {}),
	createdAt: Number(row.created_at),
	pinned: row.pinned,
	done: row.done,
	read: row.read,
});

const toTask = (row: TaskRow): Task => ({
	id: row.id,
	title: row.title,
	...(row.owner_bot ? { ownerBotId: row.owner_bot } : {}),
	status: row.status,
	...(row.due ? { due: Number(row.due) } : {}),
	source: row.source,
	createdAt: Number(row.created_at),
});

const WAITING_KINDS = "('approval', 'question', 'takeover')";

export interface InboxInput {
	kind: InboxKind;
	botId: string;
	title: string;
	detail?: string;
	entryId?: string;
	approvalId?: string;
}

export class Inbox {
	readonly #sql: Sql;
	readonly #accountId: string;

	constructor(sql: Sql, accountId: string) {
		this.#sql = sql;
		this.#accountId = accountId;
	}

	async add(item: InboxInput): Promise<InboxItem> {
		const id = `inbox_${crypto.randomUUID()}`;
		await this.#sql.query(
			`INSERT INTO inbox_items (id, account_id, kind, bot_id, title, detail, entry_id, approval_id, created_at)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (approval_id) DO NOTHING`,
			[
				id,
				this.#accountId,
				item.kind,
				item.botId,
				item.title.slice(0, 200),
				item.detail?.slice(0, 2_000) ?? null,
				item.entryId ?? null,
				item.approvalId ?? null,
				Date.now(),
			],
		);
		const { rows } = item.approvalId
			? await this.#sql.query<ItemRow>("SELECT * FROM inbox_items WHERE approval_id = $1", [item.approvalId])
			: await this.#sql.query<ItemRow>("SELECT * FROM inbox_items WHERE id = $1", [id]);
		return toItem(rows[0]!);
	}

	async addOnce(item: InboxInput & { entryId: string }): Promise<InboxItem | undefined> {
		await this.#sql.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
			`inbox:${this.#accountId}:${item.entryId}`,
		]);
		const { rowCount } = await this.#sql.query("SELECT 1 FROM inbox_items WHERE entry_id = $1 AND NOT done", [
			item.entryId,
		]);
		return rowCount ? undefined : this.add(item);
	}

	async #closeExpired(now = Date.now()): Promise<void> {
		await this.#sql.query(
			"UPDATE inbox_items SET done = true WHERE kind = 'approval' AND NOT done AND created_at < $1",
			[now - APPROVAL_TTL_MS],
		);
	}

	async list(options: { includeDone?: boolean } = {}): Promise<InboxItem[]> {
		const now = Date.now();
		await this.#closeExpired(now);
		const { rows } = await this.#sql.query<ItemRow & { settled: boolean }>(
			`SELECT item.*, NOT done AND entry_id LIKE 'note:%' AND NOT EXISTS (
			   SELECT 1 FROM notes WHERE notes.bot_id = item.bot_id AND notes.name = substr(item.entry_id, length('note:' || item.bot_id) + 2)
			   AND pending AND archived_at IS NULL AND (ends_on IS NULL OR ends_on >= $1)) AS settled
			 FROM inbox_items item ${options.includeDone ? "" : "WHERE NOT done"} ORDER BY pinned DESC, created_at DESC`,
			[lastDayEverywhere(now)],
		);
		return rows
			.map((row) => toItem(row.settled ? { ...row, done: true, read: true } : row))
			.filter((item) => options.includeDone || !item.done);
	}

	async get(id: string): Promise<InboxItem | undefined> {
		const { rows } = await this.#sql.query<ItemRow>("SELECT * FROM inbox_items WHERE id = $1", [id]);
		return rows[0] ? toItem(rows[0]) : undefined;
	}

	async resolveApproval(approvalId: string): Promise<string[]> {
		const { rows } = await this.#sql.query<{ bot_id: string }>(
			"UPDATE inbox_items SET done = true, read = true WHERE approval_id = $1 AND NOT done RETURNING bot_id",
			[approvalId],
		);
		return rows.map((row) => row.bot_id);
	}

	async resolveEntry(entryId: string): Promise<string[]> {
		const { rows } = await this.#sql.query<{ bot_id: string }>(
			"UPDATE inbox_items SET done = true, read = true WHERE entry_id = $1 AND NOT done RETURNING bot_id",
			[entryId],
		);
		return rows.map((row) => row.bot_id);
	}

	async closeEntries(entryIds: string[]): Promise<InboxItem[]> {
		const { rows } = await this.#sql.query<ItemRow>(
			"UPDATE inbox_items SET done = true, read = true WHERE entry_id IN (SELECT jsonb_array_elements_text($1::jsonb)) AND NOT done RETURNING *",
			[JSON.stringify(entryIds)],
		);
		return rows.map(toItem);
	}

	async waiting(): Promise<Set<string>> {
		await this.#closeExpired();
		const { rows } = await this.#sql.query<{ bot_id: string }>(
			`SELECT DISTINCT bot_id FROM inbox_items WHERE NOT done AND kind IN ${WAITING_KINDS}`,
		);
		return new Set(rows.map((row) => row.bot_id));
	}

	async endedApps(): Promise<number> {
		const { rows } = await this.#sql.query<{ apps: number }>(
			"SELECT count(DISTINCT split_part(entry_id, ':', 2))::int AS apps FROM inbox_items WHERE NOT done AND starts_with(entry_id, 'app:')",
		);
		return rows[0]!.apps;
	}

	async mark(id: string, patch: { pinned?: boolean; done?: boolean; read?: boolean }): Promise<InboxItem | undefined> {
		const { rows } = await this.#sql.query<ItemRow>(
			"UPDATE inbox_items SET pinned = COALESCE($2, pinned), done = COALESCE($3, done), read = COALESCE($4, read) WHERE id = $1 RETURNING *",
			[id, patch.pinned ?? null, patch.done ?? null, patch.read ?? null],
		);
		return rows[0] ? toItem(rows[0]) : undefined;
	}

	async markAllRead(): Promise<InboxItem[]> {
		const { rows } = await this.#sql.query<ItemRow>("UPDATE inbox_items SET read = true WHERE NOT read RETURNING *");
		return rows.map(toItem);
	}

	async since(since: number): Promise<InboxItem[]> {
		const { rows } = await this.#sql.query<ItemRow>(
			"SELECT * FROM inbox_items WHERE created_at > $1 ORDER BY created_at",
			[since],
		);
		return rows.map(toItem);
	}

	async addTask(task: { title: string; ownerBotId?: string; due?: number; source: Task["source"] }): Promise<Task> {
		const { rows } = await this.#sql.query<TaskRow>(
			"INSERT INTO inbox_tasks (id, account_id, title, owner_bot, status, due, source, created_at) VALUES ($1, $2, $3, $4, 'open', $5, $6, $7) RETURNING *",
			[
				`task_${crypto.randomUUID()}`,
				this.#accountId,
				task.title.slice(0, 300),
				task.ownerBotId ?? null,
				task.due ?? null,
				task.source,
				Date.now(),
			],
		);
		return toTask(rows[0]!);
	}

	async tasks(): Promise<Task[]> {
		const { rows } = await this.#sql.query<TaskRow>(
			"SELECT * FROM inbox_tasks ORDER BY status, COALESCE(due, created_at)",
		);
		return rows.map(toTask);
	}

	async updateTask(
		id: string,
		patch: { title?: string; status?: Task["status"]; due?: number },
	): Promise<Task | undefined> {
		const { rows } = await this.#sql.query<TaskRow>(
			"UPDATE inbox_tasks SET title = COALESCE($2, title), status = COALESCE($3, status), due = COALESCE($4, due) WHERE id = $1 RETURNING *",
			[id, patch.title ?? null, patch.status ?? null, patch.due ?? null],
		);
		return rows[0] ? toTask(rows[0]) : undefined;
	}
}

export async function botWaitingCount(sql: Sql, botId: string, now = Date.now()): Promise<number> {
	const { rows } = await sql.query<{ count: string }>(
		`SELECT count(*) AS count FROM inbox_items WHERE bot_id = $1 AND NOT done AND kind IN ${WAITING_KINDS}
		 AND (kind <> 'approval' OR created_at >= $2)`,
		[botId, now - APPROVAL_TTL_MS],
	);
	return Number(rows[0]?.count ?? 0);
}

export async function botWaits(sql: Sql, botId: string, now = Date.now()): Promise<boolean> {
	const { rows } = await sql.query(
		`SELECT 1 FROM inbox_items WHERE bot_id = $1 AND NOT done AND kind IN ${WAITING_KINDS}
		 AND (kind <> 'approval' OR created_at >= $2) LIMIT 1`,
		[botId, now - APPROVAL_TTL_MS],
	);
	return rows.length > 0;
}
