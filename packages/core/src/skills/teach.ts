import type { Sql } from "@heygofer/ports";
import { jsonbText, type SkillDraft } from "@heygofer/protocol";
import type { Helper } from "../memory/recall.ts";
import { SkillError } from "./library.ts";

export type TeachEvent =
	| { kind: "click"; x: number; y: number; target?: string }
	| { kind: "type"; text: string; target?: string }
	| { kind: "key"; keys: string[] }
	| { kind: "navigate"; url: string }
	| { kind: "scroll"; dy: number }
	| { kind: "protected-input"; target?: string };

interface TeachStep {
	index: number;
	event: TeachEvent;
	screenshot?: string;
	snapshot?: string;
	at: number;
}

const MAX_STEPS = 300;

export class Teaching {
	readonly #sql: Sql;
	readonly #accountId: string;
	readonly #botId: string;

	constructor(sql: Sql, accountId: string, botId: string) {
		this.#sql = sql;
		this.#accountId = accountId;
		this.#botId = botId;
	}

	async start(goal: string): Promise<{ sessionId: string }> {
		if (!goal.trim()) throw new SkillError("Say what result you will show.");
		const sessionId = `teach_${crypto.randomUUID()}`;
		await this.#sql.query("DELETE FROM teach_sessions WHERE bot_id = $1 AND NOT stopped", [this.#botId]);
		await this.#sql.query(
			"INSERT INTO teach_sessions (id, account_id, bot_id, goal, started_at) VALUES ($1, $2, $3, $4, $5)",
			[sessionId, this.#accountId, this.#botId, goal.trim().slice(0, 500), Date.now()],
		);
		return { sessionId };
	}

	async recording(): Promise<string | undefined> {
		const { rows } = await this.#sql.query<{ id: string }>(
			"SELECT id FROM teach_sessions WHERE bot_id = $1 AND NOT stopped",
			[this.#botId],
		);
		return rows[0]?.id;
	}

	async recordStep(sessionId: string, event: TeachEvent): Promise<number | undefined> {
		await this.#holdSteps("shared");
		if ((await this.#session(sessionId)).stopped) throw new SkillError("This teaching session has stopped.");
		if (event.kind === "protected-input") return undefined;
		const { rows } = await this.#sql.query<{ n: number }>(
			"SELECT COUNT(*)::int AS n FROM teach_steps WHERE session_id = $1",
			[sessionId],
		);
		const count = rows[0]!.n;
		if (count >= MAX_STEPS) return undefined;
		await this.#sql.query(
			"INSERT INTO teach_steps (session_id, idx, account_id, event, at) VALUES ($1, $2, $3, $4, $5)",
			[sessionId, count, this.#accountId, jsonbText(event), Date.now()],
		);
		return count;
	}

	async attachCapture(sessionId: string, index: number, screenshot?: string, snapshot?: string): Promise<void> {
		await this.#sql.query("UPDATE teach_steps SET screenshot = $1, snapshot = $2 WHERE session_id = $3 AND idx = $4", [
			screenshot ?? null,
			snapshot?.slice(0, 20_000) ?? null,
			sessionId,
			index,
		]);
	}

	async #steps(sessionId: string): Promise<TeachStep[]> {
		const { rows } = await this.#sql.query<{
			idx: number;
			event: TeachEvent;
			screenshot: string | null;
			snapshot: string | null;
			at: string;
		}>("SELECT idx, event, screenshot, snapshot, at FROM teach_steps WHERE session_id = $1 ORDER BY idx", [sessionId]);
		return rows.map((row) => ({
			index: row.idx,
			event: row.event,
			...(row.screenshot ? { screenshot: row.screenshot } : {}),
			...(row.snapshot ? { snapshot: row.snapshot } : {}),
			at: Number(row.at),
		}));
	}

	async setTyping(sessionId: string, text: string): Promise<void> {
		await this.#holdSteps("shared");
		await this.#sql.query("UPDATE teach_sessions SET typing = $1 WHERE id = $2", [text.slice(0, 2_000), sessionId]);
	}

	async stop(sessionId: string): Promise<{ goal: string; steps: TeachStep[] }> {
		await this.#holdSteps("exclusive");
		const session = await this.#session(sessionId);
		if (session.typing) await this.recordStep(sessionId, { kind: "type", text: session.typing });
		await this.#sql.query("UPDATE teach_sessions SET stopped = true, typing = '' WHERE id = $1", [sessionId]);
		return { goal: session.goal, steps: await this.#steps(sessionId) };
	}

	async discard(sessionId: string): Promise<void> {
		await this.#sql.query("DELETE FROM teach_sessions WHERE id = $1 AND bot_id = $2", [sessionId, this.#botId]);
	}

	async forgetDrafted(): Promise<void> {
		await this.#sql.query("DELETE FROM teach_sessions WHERE bot_id = $1 AND stopped", [this.#botId]);
	}

	async #holdSteps(mode: "shared" | "exclusive"): Promise<void> {
		const lock = mode === "shared" ? "pg_advisory_xact_lock_shared" : "pg_advisory_xact_lock";
		await this.#sql.query(`SELECT ${lock}(hashtextextended($1, 0))`, [`teach-steps:${this.#botId}`]);
	}

	async #session(sessionId: string): Promise<{ goal: string; stopped: boolean; typing: string }> {
		const { rows } = await this.#sql.query<{ goal: string; stopped: boolean; typing: string }>(
			"SELECT goal, stopped, typing FROM teach_sessions WHERE id = $1 AND bot_id = $2",
			[sessionId, this.#botId],
		);
		if (!rows[0]) throw new SkillError("no such teaching session");
		return rows[0];
	}
}

export async function recordingSessions(
	sql: Sql,
	accountId: string,
	botId?: string,
): Promise<{ botId: string; sessionId: string; startedAt: number }[]> {
	const { rows } = await sql.query<{ id: string; bot_id: string; started_at: string }>(
		"SELECT id, bot_id, started_at FROM teach_sessions WHERE account_id = $1 AND NOT stopped AND ($2::text IS NULL OR bot_id = $2) ORDER BY started_at",
		[accountId, botId ?? null],
	);
	return rows.map((row) => ({ botId: row.bot_id, sessionId: row.id, startedAt: Number(row.started_at) }));
}

export async function draftFromDemonstration(
	demonstration: { goal: string; steps: TeachStep[] },
	helper: Helper,
): Promise<SkillDraft> {
	const reply = await helper(
		`The owner demonstrated a task so you can do it yourself later. Write a skill from the steps: the general steps, ` +
			`when to use it, what to check, and when to ask first. ${DRAFT_FORMAT}`,
		`Result shown: ${demonstration.goal}\n\nSteps:\n${demonstration.steps.map(describeStep).join("\n")}`,
	);
	return parseDraft(reply, demonstration.goal.slice(0, 80));
}

const DRAFT_FORMAT =
	'Reply with JSON only: {"name": "short name", "description": "when to use it, one line", "content": "the steps, ' +
	'numbered, then what to check and when to ask the owner first"}.';

function describeStep(step: TeachStep): string {
	const event = step.event;
	const what =
		event.kind === "click"
			? `click${event.target ? ` "${event.target}"` : ` at ${event.x},${event.y}`}`
			: event.kind === "type"
				? `type "${event.text}"${event.target ? ` into "${event.target}"` : ""}`
				: event.kind === "key"
					? `press ${event.keys.join("+")}`
					: event.kind === "navigate"
						? `open ${event.url}`
						: event.kind === "scroll"
							? `scroll ${event.dy > 0 ? "down" : "up"}`
							: "protected input";
	const page = step.snapshot ? `\n   page: ${step.snapshot.split("\n").slice(0, 15).join(" | ").slice(0, 600)}` : "";
	return `${step.index + 1}. ${what}${page}`;
}

function parseDraft(reply: string, fallbackName: string): SkillDraft {
	try {
		const value = JSON.parse(reply.slice(reply.indexOf("{"), reply.lastIndexOf("}") + 1)) as Partial<SkillDraft>;
		if (typeof value.content === "string" && value.content.trim())
			return {
				name: typeof value.name === "string" && value.name.trim() ? value.name.trim().slice(0, 80) : fallbackName,
				description: typeof value.description === "string" ? value.description.replace(/\s+/g, " ").slice(0, 300) : "",
				content: value.content.trim(),
			};
	} catch {}
	return { name: fallbackName, description: "", content: reply.trim() };
}
