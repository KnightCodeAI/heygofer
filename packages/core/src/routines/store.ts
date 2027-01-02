import { isDeepStrictEqual } from "node:util";
import { sha256 } from "../auth/util.ts";
import {
	freeRoutineColor,
	hasReminded,
	isReminder,
	jsonbText,
	storedText,
	type Grant,
	type ModelRef,
	type Routine,
	type RoutineChain,
	type RoutineColor,
	type RoutineWatch,
	type Trigger,
} from "@heygofer/protocol";
import type { Sql } from "@heygofer/ports";
import { runCosts } from "../billing/usage.ts";
import type { ChainRead, ChainRoutine } from "./chain.ts";
import { reasonForBot } from "./verdict.ts";
import type { WatchState } from "./watch.ts";
import { nextFire } from "./schedule.ts";

let clock: () => number = () => Date.now();
export function setRoutineClock(next: (() => number) | undefined): void {
	clock = next ?? (() => Date.now());
}
export const routineNow = () => clock();

export interface RoutineInput {
	name: string;
	prompt: string;
	triggers: Trigger[];
	grant: Grant;
	active?: boolean;
	color?: RoutineColor;
	model?: ModelRef | null;
	endsAt?: number | null;
	until?: string | null;
	tellOnly?: boolean;
	whenBusy?: "alongside" | "wait";
	chain?: RoutineChain | null;
	watch?: RoutineWatch | null;
}

export interface RoutineRun {
	id: string;
	routineId: string;
	firedAt: number;
	title: string;
	startedBy: "routine" | "email" | "webhook" | "channel";
	lateMs: number;
	requestId?: string;
	failed?: boolean;
	failReason?: string;
	endedAt?: number;
	stopped?: boolean;
	quiet?: boolean;
	report?: string;
	chainHops?: number;
}

type Row = {
	id: string;
	bot_id: string;
	name: string;
	prompt: string;
	triggers: Trigger[];
	grant_json: Grant;
	active: boolean;
	model: ModelRef | null;
	next_at: string | null;
	last_run_at: string | null;
	created_at: string;
	updated_at: string;
	made_by_bot: boolean;
	ends_at: string | null;
	until_text: string | null;
	tell_only: boolean;
	when_busy: string | null;
	ended: string | null;
	last_check: NonNullable<Routine["lastCheck"]> | null;
	color: RoutineColor;
	chain: RoutineChain | null;
	watch: RoutineWatch | null;
};

const toRoutine = (row: Row): Routine => ({
	id: row.id,
	botId: row.bot_id,
	name: row.name,
	prompt: row.prompt,
	triggers: row.triggers,
	grant: row.grant_json,
	active: row.active,
	color: row.color,
	...(row.model ? { model: row.model } : {}),
	...(row.next_at ? { nextRunAt: Number(row.next_at) } : {}),
	...(row.last_run_at ? { lastRunAt: Number(row.last_run_at) } : {}),
	updatedAt: Number(row.updated_at),
	...(row.made_by_bot ? { madeByBot: true } : {}),
	...(row.ends_at ? { endsAt: Number(row.ends_at) } : {}),
	...(row.until_text ? { until: row.until_text } : {}),
	...(row.tell_only ? { tellOnly: true } : {}),
	...(row.when_busy === "wait" ? { whenBusy: "wait" as const } : {}),
	...(row.ended ? { ended: row.ended } : {}),
	...(row.last_check ? { lastCheck: row.last_check } : {}),
	...(row.chain ? { chain: row.chain } : {}),
	...(row.watch ? { watch: row.watch } : {}),
});

export function nextRunBefore(
	triggers: Trigger[],
	after: number,
	endsAt: number | null | undefined,
): number | undefined {
	const next = nextScheduledAt(triggers, after);
	return next !== undefined && (endsAt == null || next < endsAt) ? next : undefined;
}

export const CALENDAR_SPAN_MS = 42 * 24 * 60 * 60 * 1000;
export const CALENDAR_RUNS_MAX = 1_000;

export function routineCalendar(
	routines: readonly Routine[],
	from: number,
	to: number,
): { routineId: string; botId: string; at: number }[] {
	const runs: { routineId: string; botId: string; at: number }[] = [];
	for (const routine of routines) {
		if (!routine.active) continue;
		for (let at = from - 1; runs.length < CALENDAR_RUNS_MAX;) {
			const next = nextRunBefore(routine.triggers, at, routine.endsAt);
			if (next === undefined || next >= to) break;
			runs.push({ routineId: routine.id, botId: routine.botId, at: next });
			at = next;
		}
	}
	return runs.sort((a, b) => a.at - b.at).slice(0, CALENDAR_RUNS_MAX);
}

export const endsWithSchedule = (routine: Pick<Routine, "endsAt" | "triggers" | "chain">): boolean =>
	routine.endsAt !== undefined &&
	routine.triggers.length > 0 &&
	routine.triggers.every((trigger) => trigger.kind === "schedule") &&
	!routine.chain?.after?.length;

export const overWithSchedule = (routine: Pick<Routine, "endsAt" | "triggers" | "chain">): boolean =>
	endsWithSchedule(routine) || isReminder(routine.triggers);

export const END_DATE_PASSED = "Its end date passed";
export const TIME_PASSED = "Its time has passed";
const noTimeLeft = ({ triggers }: Pick<Routine, "triggers">) =>
	isReminder(triggers) && nextScheduledAt(triggers, routineNow()) === undefined ? TIME_PASSED : END_DATE_PASSED;

const cleanUntil = (until: string | null | undefined) => until?.trim().slice(0, 500) || null;

export function nextScheduledAt(triggers: Trigger[], after: number): number | undefined {
	const times = triggers.flatMap((trigger) => {
		if (trigger.kind !== "schedule") return [];
		if (trigger.cron) {
			const next = nextFire(trigger.cron, trigger.timeZone, after);
			return next === undefined ? [] : [next];
		}
		return trigger.at !== undefined && trigger.at > after ? [trigger.at] : [];
	});
	return times.length ? Math.min(...times) : undefined;
}

export class RoutineConflict extends Error {
	readonly current: Routine;
	constructor(current: Routine) {
		super("This routine was changed since it was read.");
		this.current = current;
	}
}

const DELIVERY_MAX = 256;

const deliveryName = async (delivery: string) => (delivery.length > DELIVERY_MAX ? await sha256(delivery) : delivery);

export class RoutineStore {
	readonly #sql: Sql;
	readonly #accountId: string;
	readonly #botId: string;

	constructor(sql: Sql, accountId: string, botId: string) {
		this.#sql = sql;
		this.#accountId = accountId;
		this.#botId = botId;
	}

	async get(id: string): Promise<Routine | undefined> {
		const { rows } = await this.#sql.query<Row>("SELECT * FROM routines WHERE id = $1 AND bot_id = $2", [
			id,
			this.#botId,
		]);
		return rows[0] && toRoutine(rows[0]);
	}

	async list(): Promise<Routine[]> {
		const { rows } = await this.#sql.query<Row>("SELECT * FROM routines WHERE bot_id = $1 ORDER BY created_at", [
			this.#botId,
		]);
		return rows.map(toRoutine);
	}

	async create(input: RoutineInput, options: { madeByBot?: boolean } = {}): Promise<Routine> {
		const id = `rt_${crypto.randomUUID()}`;
		const now = routineNow();
		const nextAt = nextRunBefore(input.triggers, now, input.endsAt);
		const planned = {
			triggers: input.triggers,
			chain: input.chain ?? undefined,
			endsAt: input.endsAt ?? undefined,
		};
		const over = input.active !== false && nextAt === undefined && overWithSchedule(planned);
		const color =
			input.color ??
			freeRoutineColor(
				(
					await this.#sql.query<{ color: string }>("SELECT color FROM routines WHERE account_id = $1", [
						this.#accountId,
					])
				).rows.map((row) => row.color),
			);
		await this.#sql.query(
			"INSERT INTO routines (id, account_id, bot_id, name, prompt, triggers, grant_json, active, model, next_at, created_at, updated_at, made_by_bot, ends_at, until_text, tell_only, when_busy, color, chain, watch, ended) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)",
			[
				id,
				this.#accountId,
				this.#botId,
				input.name.trim().slice(0, 120) || "Routine",
				input.prompt.slice(0, 20_000),
				jsonbText(input.triggers),
				jsonbText(input.grant),
				input.active !== false && !over,
				input.model ? JSON.stringify(input.model) : null,
				nextAt ?? null,
				now,
				options.madeByBot === true,
				input.endsAt ?? null,
				cleanUntil(input.until),
				input.tellOnly === true,
				input.whenBusy === "wait" ? "wait" : null,
				color,
				input.chain ? JSON.stringify(input.chain) : null,
				input.watch ? jsonbText(input.watch) : null,
				over ? noTimeLeft(planned) : null,
			],
		);
		return (await this.get(id))!;
	}

	async update(id: string, patch: Partial<RoutineInput>, ifUpdatedAt?: number): Promise<Routine> {
		const { rows } = await this.#sql.query<Row>("SELECT * FROM routines WHERE id = $1 AND bot_id = $2 FOR UPDATE", [
			id,
			this.#botId,
		]);
		if (!rows[0]) throw new Error("no such routine");
		const current = toRoutine(rows[0]);
		if (ifUpdatedAt !== undefined && current.updatedAt !== ifUpdatedAt) throw new RoutineConflict(current);
		const next = { ...current, ...patch, model: patch.model === undefined ? current.model : patch.model };
		const endsAt = "endsAt" in patch ? (patch.endsAt ?? null) : (current.endsAt ?? null);
		const until = "until" in patch ? cleanUntil(patch.until) : (current.until ?? null);
		const times = (triggers: Trigger[]) => triggers.filter((trigger) => trigger.kind === "schedule");
		const sameTimes = current.active && next.active && isDeepStrictEqual(times(next.triggers), times(current.triggers));
		const kept = sameTimes && (current.nextRunAt ?? Infinity) < (endsAt ?? Infinity) ? current.nextRunAt : undefined;
		const nextAt = kept ?? nextRunBefore(next.triggers, routineNow(), endsAt);
		const planned = {
			triggers: next.triggers,
			chain: ("chain" in patch ? patch.chain : current.chain) ?? undefined,
			endsAt: endsAt ?? undefined,
		};
		const over = next.active && nextAt === undefined && overWithSchedule(planned);
		const reopened = patch.active === true || ("endsAt" in patch && (endsAt === null || endsAt > routineNow()));
		const why = hasReminded({ ...planned, lastRunAt: current.lastRunAt }) ? null : noTimeLeft(planned);
		const ended = over
			? isReminder(planned.triggers)
				? (current.ended ?? why)
				: END_DATE_PASSED
			: reopened
				? null
				: (current.ended ?? null);
		await this.#sql.query(
			"UPDATE routines SET name = $1, prompt = $2, triggers = $3, grant_json = $4, active = $5, model = $6, next_at = $7, updated_at = $8, ends_at = $10, until_text = $11, tell_only = $12, ended = $13, when_busy = $14, color = $15, chain = $16, watch = $17, watch_state = CASE WHEN $17::jsonb IS DISTINCT FROM watch THEN NULL ELSE watch_state END WHERE id = $9",
			[
				next.name,
				next.prompt,
				jsonbText(next.triggers),
				jsonbText(next.grant),
				next.active && !over,
				next.model ? JSON.stringify(next.model) : null,
				nextAt ?? null,
				Math.max(routineNow(), (current.updatedAt ?? 0) + 1),
				id,
				endsAt,
				until,
				next.tellOnly === true,
				ended,
				next.whenBusy === "wait" ? "wait" : null,
				next.color,
				"chain" in patch
					? patch.chain
						? JSON.stringify(patch.chain)
						: null
					: current.chain
						? JSON.stringify(current.chain)
						: null,
				"watch" in patch
					? patch.watch
						? jsonbText(patch.watch)
						: null
					: current.watch
						? jsonbText(current.watch)
						: null,
			],
		);
		return (await this.get(id))!;
	}

	async end(id: string, why: string): Promise<Routine | undefined> {
		await this.#sql.query(
			"UPDATE routines SET active = false, next_at = NULL, ended = $1, updated_at = $2 WHERE id = $3 AND bot_id = $4",
			[why.slice(0, 300), routineNow(), id, this.#botId],
		);
		return this.get(id);
	}

	async recordCheck(id: string, check: NonNullable<Routine["lastCheck"]>): Promise<void> {
		await this.#sql.query("UPDATE routines SET last_check = $1 WHERE id = $2 AND bot_id = $3", [
			jsonbText(check),
			id,
			this.#botId,
		]);
	}

	async endRetry(routineId: string, requestId: string): Promise<number> {
		const { rows } = await this.#sql.query<{ failures: number }>(
			"DELETE FROM routine_retries WHERE routine_id = $1 AND (request_id = $2 OR (request_id = '' AND due_at IS NULL AND $2 ~ (':retry' || failures || '-[0-9]+$'))) RETURNING failures",
			[routineId, requestId],
		);
		return Math.max(0, ...rows.map((row) => row.failures));
	}

	async dropRetries(routineId: string): Promise<void> {
		await this.#sql.query("DELETE FROM routine_retries WHERE routine_id = $1", [routineId]);
	}

	async lastRunsFailed(routine: Routine, count: number): Promise<boolean> {
		const { rows } = await this.#sql.query<{ failed: boolean }>(
			"SELECT failed AND fail_reason IS NULL AS failed FROM routine_runs WHERE routine_id = $1 AND ended_at IS NOT NULL AND NOT withdrawn AND fired_at >= $2 ORDER BY ended_at DESC, fired_at DESC LIMIT $3",
			[routine.id, routine.updatedAt ?? 0, count],
		);
		return rows.length === count && rows.every((row) => row.failed);
	}

	async delete(id: string): Promise<void> {
		await this.#sql.query("DELETE FROM routines WHERE id = $1 AND bot_id = $2", [id, this.#botId]);
	}

	async underRate(routineId: string, now: number, perMinute: number): Promise<boolean> {
		const { rows } = await this.#sql.query<{ n: string }>(
			"SELECT COUNT(*) AS n FROM routine_runs WHERE routine_id = $1 AND fired_at > $2",
			[routineId, now - 60_000],
		);
		return Number(rows[0]!.n) < perMinute;
	}

	async recordRun(
		routine: Routine,
		run: Omit<RoutineRun, "id" | "routineId"> & { delivery?: string | undefined },
		requestId: string,
		scheduled: boolean,
	): Promise<RoutineRun> {
		const id = `run_${crypto.randomUUID()}`;
		await this.#sql.query(
			"INSERT INTO routine_runs (id, account_id, bot_id, routine_id, fired_at, title, started_by, late_ms, delivery, chain_hops, request_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)",
			[
				id,
				this.#accountId,
				this.#botId,
				routine.id,
				run.firedAt,
				storedText(run.title).slice(0, 200),
				run.startedBy,
				run.lateMs,
				run.delivery ? await deliveryName(run.delivery) : null,
				run.chainHops ?? 0,
				requestId,
			],
		);
		await this.#sql.query("UPDATE routines SET last_run_at = $1 WHERE id = $2", [run.firedAt, routine.id]);
		if (scheduled) await this.timeUsed(routine, true);
		const { delivery: _named, ...recorded } = run;
		return { id, routineId: routine.id, ...recorded };
	}

	async withdrawRun(routineId: string, requestId: string, test = false): Promise<void> {
		await this.#sql.query("UPDATE routine_runs SET withdrawn = true WHERE request_id = $1 AND bot_id = $2", [
			requestId,
			this.#botId,
		]);
		await this.#sql.query(
			"UPDATE routines SET last_run_at = (SELECT max(fired_at) FROM routine_runs WHERE routine_id = $1 AND NOT withdrawn) WHERE id = $1",
			[routineId],
		);
		const routine = await this.get(routineId);
		if (!routine || routine.active || routine.ended || !isReminder(routine.triggers) || hasReminded(routine)) return;
		if (nextRunBefore(routine.triggers, routineNow(), routine.endsAt) !== undefined) return;
		if (test && !(await this.#withdrawnBeside(routineId, requestId))) return;
		await this.#sql.query("UPDATE routines SET ended = $1, updated_at = updated_at + 1 WHERE id = $2", [
			noTimeLeft(routine),
			routineId,
		]);
	}

	async #withdrawnBeside(routineId: string, requestId: string): Promise<boolean> {
		const { rows } = await this.#sql.query(
			"SELECT 1 FROM routine_runs WHERE routine_id = $1 AND request_id <> $2 AND withdrawn LIMIT 1",
			[routineId, requestId],
		);
		return rows.length > 0;
	}

	async timeUsed(routine: Routine, ran: boolean): Promise<"later" | "idle" | "over"> {
		if ((await this.skipRun(routine)) !== undefined) return "later";
		if (!overWithSchedule(routine)) return "idle";
		await this.#sql.query(
			"UPDATE routines SET active = false, ended = COALESCE($1, ended), updated_at = updated_at + 1 WHERE id = $2",
			[ran && isReminder(routine.triggers) ? null : noTimeLeft(routine), routine.id],
		);
		return "over";
	}

	async ranDelivery(routineId: string, delivery: string): Promise<boolean> {
		const { rows } = await this.#sql.query("SELECT 1 FROM routine_runs WHERE routine_id = $1 AND delivery = $2", [
			routineId,
			await deliveryName(delivery),
		]);
		return rows.length > 0;
	}

	async lockDelivery(routineId: string, delivery: string): Promise<void> {
		await this.#sql.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
			`routine delivery:${routineId}:${delivery}`,
		]);
	}

	async markFailed(requestId: string, reason?: string): Promise<void> {
		await this.#sql.query(
			"UPDATE routine_runs SET failed = true, fail_reason = COALESCE($2, fail_reason) WHERE request_id = $1 AND bot_id = $3",
			[requestId, reason === undefined ? null : storedText(reason), this.#botId],
		);
	}

	async noteStop(requestId: string, why = ""): Promise<void> {
		await this.#sql.query(
			"UPDATE routine_runs SET fail_reason = COALESCE(fail_reason, $1) WHERE request_id = $2 AND bot_id = $3 AND ended_at IS NULL",
			[why, requestId, this.#botId],
		);
	}

	async stopNoted(requestId: string): Promise<boolean> {
		const { rowCount } = await this.#sql.query(
			"SELECT 1 FROM routine_runs WHERE request_id = $1 AND bot_id = $2 AND ended_at IS NULL AND fail_reason IS NOT NULL",
			[requestId, this.#botId],
		);
		return rowCount === 1;
	}

	async markEnded(requestId: string, stopped: boolean, at = Date.now(), quiet = false): Promise<void> {
		await this.#sql.query(
			"UPDATE routine_runs SET ended_at = $1, stopped = $2, quiet = $4, fail_reason = CASE WHEN $2 OR failed THEN NULLIF(fail_reason, '') END WHERE request_id = $3 AND bot_id = $5 AND ended_at IS NULL",
			[at, stopped, requestId, quiet, this.#botId],
		);
	}

	async noteOnRun(requestId: string, note: string): Promise<void> {
		await this.#sql.query(
			"UPDATE routine_runs SET fail_reason = $1 WHERE request_id = $2 AND bot_id = $3 AND NOT failed AND NOT stopped",
			[note, requestId, this.#botId],
		);
	}

	async watchState(id: string): Promise<WatchState | undefined> {
		const { rows } = await this.#sql.query<{ watch_state: WatchState | null }>(
			"SELECT watch_state FROM routines WHERE id = $1 AND bot_id = $2",
			[id, this.#botId],
		);
		return rows[0]?.watch_state ?? undefined;
	}

	async setWatchState(id: string, state: WatchState): Promise<void> {
		await this.#sql.query("UPDATE routines SET watch_state = $1 WHERE id = $2 AND bot_id = $3", [
			jsonbText(state),
			id,
			this.#botId,
		]);
	}

	async skipRun(routine: Routine, notLaterThan = Infinity): Promise<number | undefined> {
		const later = nextRunBefore(routine.triggers, routineNow(), routine.endsAt) ?? Infinity;
		const next = Math.min(later, notLaterThan);
		await this.#sql.query("UPDATE routines SET next_at = $1 WHERE id = $2 AND bot_id = $3", [
			Number.isFinite(next) ? next : null,
			routine.id,
			this.#botId,
		]);
		return Number.isFinite(next) ? next : undefined;
	}

	async recordReport(routineId: string, requestId: string, report: string): Promise<RoutineRun | undefined> {
		const { rows } = await this.#sql.query<{ id: string }>(
			"UPDATE routine_runs SET report = $1 WHERE request_id = $2 AND bot_id = $3 AND ended_at IS NOT NULL RETURNING id",
			[report.slice(0, 20_000), requestId, this.#botId],
		);
		return rows[0] ? (await this.runs(routineId)).find((run) => run.id === rows[0]!.id) : undefined;
	}

	async health(routineId: string, count = 5): Promise<string> {
		const runs = (await this.runs(routineId)).slice(0, count);
		if (!runs.length) return "no runs yet";
		const word = (run: RoutineRun) =>
			run.endedAt === undefined
				? "running"
				: run.failed
					? `failed${run.failReason ? ` (${reasonForBot(run.failReason)})` : ""}`
					: run.stopped
						? `stopped${run.failReason ? ` (${run.failReason})` : ""}`
						: run.quiet
							? "quiet"
							: run.failReason
								? `ok (${reasonForBot(run.failReason)})`
								: "ok";
		const said = runs.find((run) => run.endedAt !== undefined && !run.failed && !run.stopped && !run.quiet);
		const costs = [
			...(
				await runCosts(
					this.#sql,
					runs.map((run) => ({
						id: run.id,
						routineId,
						startedAt: run.firedAt,
						...(run.endedAt !== undefined ? { endedAt: run.endedAt } : {}),
					})),
				)
			).values(),
		];
		const cost = costs.length
			? `; about $${(costs.reduce((sum, one) => sum + one, 0) / costs.length).toFixed(2)} a run`
			: "";
		return `last runs: ${runs.map(word).join(", ")}${said ? `; last report ${new Date(said.firedAt).toISOString()}` : "; no report among them"}${cost}`;
	}

	async closeLegacy(at = Date.now()): Promise<void> {
		await this.#sql.query(
			"UPDATE routine_runs SET ended_at = $1 WHERE bot_id = $2 AND legacy AND ended_at IS NULL AND fired_at <= $1",
			[at, this.#botId],
		);
	}

	async runs(routineId: string): Promise<RoutineRun[]> {
		const { rows } = await this.#sql.query<{
			id: string;
			routine_id: string;
			fired_at: string;
			title: string;
			started_by: RoutineRun["startedBy"];
			late_ms: string;
			failed: boolean;
			fail_reason: string | null;
			request_id: string | null;
			ended_at: string | null;
			stopped: boolean;
			quiet: boolean;
			report: string | null;
			chain_hops: number;
		}>("SELECT * FROM routine_runs WHERE routine_id = $1 AND bot_id = $2 ORDER BY fired_at DESC", [
			routineId,
			this.#botId,
		]);
		return rows.map((row) => ({
			id: row.id,
			routineId: row.routine_id,
			firedAt: Number(row.fired_at),
			title: row.title,
			startedBy: row.started_by,
			lateMs: Number(row.late_ms),
			...(row.request_id !== null ? { requestId: row.request_id } : {}),
			...(row.failed ? { failed: true } : {}),
			...(row.fail_reason ? { failReason: row.fail_reason } : {}),
			...(row.ended_at !== null ? { endedAt: Number(row.ended_at) } : {}),
			...(row.stopped ? { stopped: true } : {}),
			...(row.quiet ? { quiet: true } : {}),
			...(row.report ? { report: row.report } : {}),
			...(row.chain_hops ? { chainHops: row.chain_hops } : {}),
		}));
	}
}

export const STOPPED_BY_HAND = "Stopped by hand.";
export const HANDOVER_MS = 5 * 60_000;
export const HANDOVER_AT = "routine_handover_at";
export const HANDOVER = "routine_handover";

export async function routineDeadline(sql: Sql, botId: string): Promise<number | undefined> {
	const { rows } = await sql.query<{ at: string | null }>(
		`SELECT LEAST((SELECT MIN(next_at) FROM routines WHERE bot_id = $1 AND active AND next_at IS NOT NULL), (SELECT MIN(due_at) FROM routine_retries WHERE bot_id = $1 AND due_at IS NOT NULL), (SELECT NULLIF(value, '')::bigint FROM bot_meta WHERE bot_id = $1 AND key = '${HANDOVER_AT}')) AS at`,
		[botId],
	);
	return rows[0]?.at ? Number(rows[0].at) : undefined;
}

export async function accountRoutines(sql: Sql, accountId: string): Promise<ChainRoutine[]> {
	const { rows } = await sql.query<{
		id: string;
		bot_id: string;
		name: string;
		active: boolean;
		chain: RoutineChain | null;
	}>("SELECT id, bot_id, name, active, chain FROM routines WHERE account_id = $1 ORDER BY created_at", [accountId]);
	return rows.map((row) => ({
		id: row.id,
		botId: row.bot_id,
		name: row.name,
		active: row.active,
		...(row.chain ? { chain: row.chain } : {}),
	}));
}

export async function latestReports(sql: Sql, accountId: string, routineIds: readonly string[]): Promise<ChainRead[]> {
	if (!routineIds.length) return [];
	const { rows } = await sql.query<{ routine_id: string; name: string; report: string; ended_at: string }>(
		`SELECT DISTINCT ON (runs.routine_id) runs.routine_id, routines.name, runs.report, runs.ended_at FROM routine_runs runs JOIN routines ON routines.id = runs.routine_id WHERE runs.account_id = $1 AND runs.routine_id IN (${routineIds.map((_, i) => `$${i + 2}`).join(", ")}) AND runs.report IS NOT NULL ORDER BY runs.routine_id, runs.fired_at DESC`,
		[accountId, ...routineIds],
	);
	return routineIds.flatMap((id) => {
		const row = rows.find((candidate) => candidate.routine_id === id);
		return row ? [{ name: row.name, at: Number(row.ended_at), report: row.report }] : [];
	});
}
