import type { Database, Sql } from "@heygofer/ports";

export type TurnOutcome = "sent" | "pass" | "skipped" | "timeout" | "cancelled" | "error";

export interface GroupMessage {
	seq: number;
	author: string;
	text: string;
	at: number;
}

export interface TurnRequest {
	since: GroupMessage[];
	left: number;
	peers: string[];
	deadline: number;
	windingDown: boolean;
	signal?: AbortSignal;
}

export type TurnAnswer = { reply: string; handoff?: string } | { pass: true };

export type Asker = (member: string, request: TurnRequest, turnId: string) => Promise<TurnAnswer>;

export const MIN_MEMBERS = 2;
export const MAX_MEMBERS = 10;

export function namedIn(text: string, members: { id: string; name: string }[]): string[] {
	if (/@(?:everyone|all)\b|@所有人/i.test(text)) return members.map((member) => member.id);
	return members
		.filter((member) => new RegExp(`@${member.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text))
		.map((member) => member.id);
}

export function addressees(text: string, members: { id: string; name: string }[], lead: string): string[] {
	const named = namedIn(text, members);
	if (named.length > 0) return named;
	return members.some((member) => member.id === lead) ? [lead] : members.slice(0, 1).map((member) => member.id);
}

const lockMessages = (sql: Sql, groupId: string) =>
	sql.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`group-message:${groupId}`]);

export async function addGroupMessage(
	sql: Sql,
	accountId: string,
	groupId: string,
	message: { author: string; text: string; at: number; requestId?: string },
): Promise<number | undefined> {
	await lockMessages(sql, groupId);
	const { rows } = await sql.query<{ seq: number }>(
		`INSERT INTO group_messages (account_id, group_id, seq, author, text, at, request_id, waiting)
		 VALUES ($1, $2, (SELECT COALESCE(MAX(seq), 0) + 1 FROM group_messages WHERE group_id = $2), $3, $4, $5, $6, $7)
		 ON CONFLICT (group_id, request_id) DO NOTHING RETURNING seq`,
		[
			accountId,
			groupId,
			message.author,
			message.text,
			message.at,
			message.requestId ?? null,
			message.requestId !== undefined,
		],
	);
	return rows[0]?.seq;
}

export class GroupTurns {
	readonly #database: Database;
	readonly #accountId: string;
	readonly #now: () => number;
	readonly #guard: (sql: Sql) => Promise<void>;

	constructor(
		database: Database,
		accountId: string,
		now: () => number = Date.now,
		guard: (sql: Sql) => Promise<void> = async () => undefined,
	) {
		this.#database = database;
		this.#accountId = accountId;
		this.#now = now;
		this.#guard = guard;
	}

	#sql<T>(work: (sql: Sql) => Promise<T>): Promise<T> {
		return this.#database.account(this.#accountId, work);
	}

	#write<T>(work: (sql: Sql) => Promise<T>): Promise<T> {
		return this.#sql(async (sql) => {
			await this.#guard(sql);
			return work(sql);
		});
	}

	async post(groupId: string, author: string, text: string): Promise<GroupMessage> {
		const at = this.#now();
		const seq = await this.#write((sql) => addGroupMessage(sql, this.#accountId, groupId, { author, text, at }));
		return { seq: seq!, author, text, at };
	}

	async ask(groupId: string, text: string, requestId: string): Promise<void> {
		const message = { author: "user", text, at: this.#now(), requestId };
		await this.#sql((sql) => addGroupMessage(sql, this.#accountId, groupId, message));
	}

	async waiting(groupId: string): Promise<boolean> {
		const { rows } = await this.#sql((sql) =>
			sql.query("SELECT 1 FROM group_messages WHERE group_id = $1 AND waiting LIMIT 1", [groupId]),
		);
		return rows.length > 0;
	}

	async take(groupId: string): Promise<{ seq: number; text: string }[]> {
		const { rows } = await this.#write((sql) =>
			sql.query<{ seq: number; text: string }>(
				"UPDATE group_messages SET waiting = false WHERE group_id = $1 AND waiting RETURNING seq, text",
				[groupId],
			),
		);
		return rows.sort((a, b) => a.seq - b.seq);
	}

	async stop(groupId: string, leaseKey: string, said: string): Promise<void> {
		await this.#sql(async (sql) => {
			const held = await sql.query("DELETE FROM leases WHERE key = $1", [leaseKey]);
			await lockMessages(sql, groupId);
			const waiting = await sql.query("UPDATE group_messages SET waiting = false WHERE group_id = $1 AND waiting", [
				groupId,
			]);
			if (held.rowCount)
				await sql.query("UPDATE group_turns SET state = 'cancelled' WHERE group_id = $1 AND state = 'open'", [groupId]);
			if (held.rowCount || waiting.rowCount)
				await addGroupMessage(sql, this.#accountId, groupId, { author: GROUP_EVENT, text: said, at: this.#now() });
		});
	}

	async messages(groupId: string, afterSeq = 0): Promise<GroupMessage[]> {
		const { rows } = await this.#sql((sql) =>
			sql.query<{ seq: number; author: string; text: string; at: string }>(
				`SELECT seq, author, text, at FROM group_messages WHERE group_id = $1 AND seq > $2
				 AND NOT EXISTS (SELECT 1 FROM group_messages w WHERE w.group_id = $1 AND w.waiting AND w.seq <= group_messages.seq)
				 ORDER BY seq`,
				[groupId, afterSeq],
			),
		);
		return rows.map((row) => ({ ...row, at: Number(row.at) }));
	}

	async issue(groupId: string, member: string, seen: number): Promise<string> {
		const turnId = `turn_${crypto.randomUUID()}`;
		await this.#write(async (sql) => {
			await sql.query(
				"UPDATE group_turns SET state = 'superseded' WHERE group_id = $1 AND member = $2 AND state = 'open'",
				[groupId, member],
			);
			await sql.query(
				"INSERT INTO group_turns (turn_id, account_id, group_id, member, state, issued_at, seen) VALUES ($1, $2, $3, $4, 'open', $5, $6)",
				[turnId, this.#accountId, groupId, member, this.#now(), seen],
			);
		});
		return turnId;
	}

	async cancel(turnId: string): Promise<void> {
		await this.#sql((sql) =>
			sql.query("UPDATE group_turns SET state = 'cancelled' WHERE turn_id = $1 AND state = 'open'", [turnId]),
		);
	}

	async close(turnId: string, state: "passed" | "timed_out" | "failed"): Promise<boolean> {
		const closed = await this.#write((sql) =>
			sql.query("UPDATE group_turns SET state = $1 WHERE turn_id = $2 AND state = 'open'", [state, turnId]),
		);
		return closed.rowCount === 1;
	}

	async #answer(turnId: string, groupId: string, member: string, text: string): Promise<boolean> {
		return this.#write(async (sql) => {
			const closed = await sql.query(
				"UPDATE group_turns SET state = 'answered' WHERE turn_id = $1 AND state = 'open'",
				[turnId],
			);
			if (closed.rowCount !== 1) return false;
			await addGroupMessage(sql, this.#accountId, groupId, { author: member, text, at: this.#now() });
			return true;
		});
	}

	async requestTurn(
		groupId: string,
		member: string,
		options: { since: number; peers: string[]; deadline: number; windingDown: boolean; signal?: AbortSignal },
		ask: Asker,
	): Promise<{ outcome: TurnOutcome; turnId?: string; handoff?: string }> {
		const { rows } = await this.#sql((sql) =>
			sql.query<{ seq: number }>(
				"SELECT COALESCE(MAX(seen), 0) AS seq FROM group_turns WHERE group_id = $1 AND member = $2 AND state = 'answered'",
				[groupId, member],
			),
		);
		const unseen = (await this.messages(groupId, Math.max(options.since, rows[0]?.seq ?? 0))).filter(
			(message) => message.author !== member,
		);
		const since = unseen.slice(-GROUP_SINCE_MAX);
		if (!since.some((message) => message.author !== GROUP_EVENT)) return { outcome: "skipped" };
		const turnId = await this.issue(groupId, member, since.at(-1)!.seq);
		const timeout = Math.max(0, options.deadline - this.#now());
		let timer: ReturnType<typeof setTimeout> | undefined;
		const { signal } = options;
		const timedOut = new AbortController();
		let stop = () => undefined as void;
		let answer: TurnAnswer | "timeout" | "stopped";
		try {
			answer = await Promise.race([
				ask(
					member,
					{
						since,
						left: unseen.slice(0, -GROUP_SINCE_MAX).filter((message) => message.author !== GROUP_EVENT).length,
						peers: options.peers,
						deadline: options.deadline,
						windingDown: options.windingDown,
						signal: AbortSignal.any(signal ? [signal, timedOut.signal] : [timedOut.signal]),
					},
					turnId,
				),
				new Promise<"timeout">(
					(resolve) => (timer = setTimeout(() => (resolve("timeout"), timedOut.abort()), timeout)),
				),
				new Promise<"stopped">((resolve) => {
					stop = () => resolve("stopped");
					if (signal?.aborted) stop();
					signal?.addEventListener("abort", stop, { once: true });
				}),
			]);
		} catch {
			return { outcome: (await this.close(turnId, "failed")) ? "error" : "cancelled", turnId };
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", stop);
		}
		if (answer === "stopped") {
			await this.cancel(turnId);
			return { outcome: "cancelled", turnId };
		}
		if (answer === "timeout")
			return { outcome: (await this.close(turnId, "timed_out")) ? "timeout" : "cancelled", turnId };
		if ("pass" in answer) return { outcome: (await this.close(turnId, "passed")) ? "pass" : "cancelled", turnId };
		if (!(await this.#answer(turnId, groupId, member, answer.reply))) return { outcome: "cancelled", turnId };
		return { outcome: "sent", turnId, ...(answer.handoff ? { handoff: answer.handoff } : {}) };
	}
}

export const GROUP_EVENT = "event";
export const GROUP_TURN_BUDGET = 8;
const GROUP_SINCE_MAX = 100;

export function splitHandoff(text: string): { reply: string; handoff?: string } {
	const match = /\n?^[ \t]*HANDOFF:[ \t]*@?(.+?)[ \t]*$/im.exec(text);
	if (!match || text.slice(match.index + match[0].length).trim()) return { reply: text.trim() };
	return { reply: text.slice(0, match.index).trim(), handoff: match[1]!.replace(/[.*_`]+$/g, "").trim() };
}

export function handoffTarget(name: string, from: string, members: { id: string; name: string }[]): string | undefined {
	const wanted = name.toLowerCase();
	return members.find(
		(member) => member.id !== from && (member.name.toLowerCase() === wanted || member.id.toLowerCase() === wanted),
	)?.id;
}
