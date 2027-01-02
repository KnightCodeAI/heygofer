import { isIP } from "node:net";
import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import type { OutsideSource } from "@heygofer/core/approvals";
import { isPublicHost } from "@heygofer/core/web";
import { accountAllows, reachedCap } from "@heygofer/core/billing";
import { noteCap, noteLapsed } from "./caps.ts";
import { isArchived, isPaused, meta, noteRoutineRequest, setMeta } from "@heygofer/core/bots";
import {
	accountRoutines,
	chainReadBlock,
	END_DATE_PASSED,
	groupPost,
	handPrompt,
	HANDOVER,
	HANDOVER_AT,
	HANDOVER_MS,
	indexRoutine,
	holdPost,
	holdsPost,
	latestReports,
	mayRetry,
	nextScheduledAt,
	outsideSourceOf,
	readingOf,
	ROUTINE_MAX_FAILURES,
	ROUTINE_RETRY_MS,
	routineDeadline,
	routineInput,
	routineMatches,
	routineNow,
	type RoutineRunSpec,
	overWithSchedule,
	RoutineStore,
	routesFor,
	startedByOf,
	slackDescribe,
	settleRunItems,
	takeRunVerdict,
	type TriggerEvent,
	withHeldPosts,
	withoutBodyValues,
	TRIGGERS_PER_MINUTE,
	type WatchReading,
	watchStep,
	wokenBy,
} from "@heygofer/core/routines";
import { Inbox } from "@heygofer/core/inbox";
import { addHostEntry, routineRunShown } from "@heygofer/core/threads";
import { type Grant, isReminder, jsonbText, type Routine, type RoutineWatch, storedText } from "@heygofer/protocol";
import type { Database, Sql } from "@heygofer/ports";
import { LiveDoc, type Wake } from "@knightcode/durable";
import { appendAccountEvent, publish, topics } from "@heygofer/db";
import { addGroupMessage, groupOf } from "@heygofer/core/groups";
import type pg from "pg";
import type { JobAdder } from "../providers/jobs/graphile/index.ts";
import { publicOnlyFetch } from "../network/public-fetch.ts";
import { armBotAlarm } from "../runs/alarm.ts";
import type { BotRunner, RunningBot } from "../runs/runner.ts";
import { type BotInput, queueInput, recallText, wakeBot } from "../runs/wake.ts";
import { reportId } from "@heygofer/core/channels";
import type { RoutineSaid } from "../channels/routine-chat.ts";
import { markFromOthers } from "../channels/turn-marks.ts";
import { cardsChanged } from "./actions.ts";
import {
	answersOwner,
	answerText,
	claimBeside,
	limitsAdmitted,
	lockLane,
	lockSettling,
	type PendingRoutine,
	pendingRoutine,
	ROUTINE_INPUT,
	routineRecord,
	runningBeside,
	tellUnread,
	withdrawRun,
} from "./lane.ts";
import { needsYouChanged, notifyOwner, type PushKeys } from "./inbox.ts";

const context = BACKGROUND_CONTEXT;

export interface BotRoutinesConfig {
	pool: pg.Pool;
	database: Database;
	runner(): BotRunner;
	jobs: Pick<JobAdder, "add" | "remove">;
	appEventsChanged?(accountId: string): Promise<void>;
	push?: PushKeys;
	readPage?(url: string): Promise<string>;
	inOwnersChat?(bot: { accountId: string; botId: string }, said: RoutineSaid): Promise<void>;
}

const WATCH_MAX_BYTES = 2 * 1024 * 1024;
const WATCH_TIMEOUT_MS = 15_000;

const watchKey = (watch: RoutineWatch): string => JSON.stringify(watch, Object.keys(watch).sort());

const WATCH_MAX_REDIRECTS = 5;

async function readPublicPage(url: string): Promise<string> {
	const fetchPublic = publicOnlyFetch();
	const signal = AbortSignal.timeout(WATCH_TIMEOUT_MS);
	let target = new URL(url);
	let response: Response;
	for (let hops = 0; ; hops++) {
		if (target.protocol !== "https:" && target.protocol !== "http:")
			throw new Error("only web addresses can be watched");
		// A name is checked as the connection resolves it; an address written as an IP never is, so it is checked here.
		const host = target.hostname.replace(/^\[|\]$/g, "");
		if (isIP(host) && !isPublicHost(host))
			throw new Error(`${host} is a private address; only public pages can be watched`);
		response = await fetchPublic(target, {
			redirect: "manual",
			signal,
			headers: {
				"user-agent": "HeyGofer-Watch/1.0",
				accept: "text/html,application/xhtml+xml,application/xml,*/*",
			},
		});
		const location = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
		if (!location) break;
		await response.body?.cancel();
		if (hops >= WATCH_MAX_REDIRECTS) throw new Error("the site redirected too many times");
		target = new URL(location, target);
	}
	if (!response.ok) throw new Error(`the site answered ${response.status}`);
	const reader = response.body?.getReader();
	if (!reader) return "";
	const chunks: Uint8Array[] = [];
	let size = 0;
	while (size < WATCH_MAX_BYTES) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks.push(value);
		size += value.byteLength;
	}
	await reader.cancel().catch(() => undefined);
	return new TextDecoder().decode(Buffer.concat(chunks).subarray(0, WATCH_MAX_BYTES));
}

async function readWatch(config: BotRoutinesConfig, watch: RoutineWatch): Promise<WatchReading | { error: string }> {
	try {
		return readingOf(watch, await (config.readPage ?? readPublicPage)(watch.url));
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { error: /abort|timeout/i.test(message) ? "it took too long to answer" : message };
	}
}

export type Fired =
	| { ran: true; runId?: string }
	| { ran: false; why?: string; noted?: boolean; tooOften?: true; over?: true; before?: true };

const RATE_WAIT_MS = 60_000;
const RATE_WAITS_MAX = 10;

async function offReason(
	sql: Sql,
	accountId: string,
	botId: string,
): Promise<{ why: string; lapsed?: true } | undefined> {
	if (!(await accountAllows(sql, accountId, "routines")))
		return { why: "your plan has lapsed, so routines are off", lapsed: true };
	if (await isArchived(sql, accountId, botId)) return { why: "its bot is archived" };
	if (await isPaused(sql, accountId, botId)) return { why: "its bot is paused" };
	return undefined;
}

const noteEvent = (sql: Sql, accountId: string, botId: string, text: string) =>
	addHostEntry(sql, accountId, botId, {
		kind: "event",
		id: `event-${crypto.randomUUID()}`,
		text,
		createdAt: Date.now(),
	});

async function missedLastTime(sql: Sql, accountId: string, store: RoutineStore, routine: Routine, why: string) {
	const ended = await store.end(routine.id, `It was due and did not run: ${why}`);
	if (ended) await indexRoutine(sql, ended, accountId);
	await noteEvent(
		sql,
		accountId,
		routine.botId,
		`Routine "${routine.name}" was due and did not run: ${why}. It has no later time, so it is over. To run it, turn it on again with a new time.`,
	);
	await publish(sql as never, { topic: topics.botCards(routine.botId) });
}

export async function fireRoutine(
	config: BotRoutinesConfig,
	accountId: string,
	routine: Routine,
	run: RoutineRunSpec,
	attempt = 0,
): Promise<Fired> {
	const fired = await config.database.account(accountId, (sql) => fireIn(sql, accountId, routine, run, attempt));
	if (fired.ran || fired.noted) wakeBot(config.pool, config.runner(), accountId, routine.botId);
	if (!fired.ran) {
		if (fired.over) await routinesChanged(config.pool, accountId, routine.botId);
		return fired;
	}
	await rearmBot(config, accountId, routine.botId).catch((error: unknown) =>
		console.error(`routine ${routine.id}: alarm after its run was queued`, error),
	);
	await routinesChanged(config.pool, accountId, routine.botId);
	return fired;
}

async function fireIn(
	sql: Sql,
	accountId: string,
	routine: Routine,
	run: RoutineRunSpec,
	attempt: number,
	admitted?: (requestId: string) => Promise<unknown>,
): Promise<Fired> {
	const botId = routine.botId;
	await lockLane(sql, botId);
	const store = new RoutineStore(sql, accountId, botId);
	const due =
		attempt === 0 &&
		!run.test &&
		!run.event &&
		!run.after &&
		routine.nextRunAt !== undefined &&
		routine.nextRunAt <= routineNow();
	const notRun = async (why: string, note?: () => Promise<boolean>): Promise<Fired> => {
		const over = due && (await store.skipRun(routine)) === undefined;
		if (!over || !overWithSchedule(routine)) return { ran: false, why, noted: (await note?.()) ?? false };
		await missedLastTime(sql, accountId, store, routine, why);
		return { ran: false, why, noted: true, over: true };
	};
	const off = await offReason(sql, accountId, botId);
	if (off) return notRun(off.why, off.lapsed ? () => noteLapsed(sql, accountId, botId, routine.name) : undefined);
	const cap = await reachedCap(sql, accountId, botId, run.test === true);
	if (cap)
		return notRun("a usage cap is reached", () =>
			noteCap(sql, accountId, botId, cap, `Routine "${routine.name}" did not run.`),
		);
	if (routine.endsAt !== undefined && routineNow() >= routine.endsAt && !run.test) {
		const current = await store.get(routine.id);
		const missed = current?.nextRunAt !== undefined && current.nextRunAt <= routineNow();
		if (current?.active) {
			const ended = await store.end(routine.id, END_DATE_PASSED);
			if (ended) await indexRoutine(sql, ended, accountId);
			if (missed)
				await noteEvent(
					sql,
					accountId,
					botId,
					run.watched?.found
						? `Routine "${routine.name}": ${run.watched.found} Its end date has passed, so it did not run and is over.`
						: `Routine "${routine.name}" was due and did not run: its end date passed before it could. It is over. To run it, ${nextScheduledAt(routine.triggers, routineNow()) === undefined && isReminder(routine.triggers) ? "turn it on again with a new time" : "give it a later end date"}.`,
				);
		}
		if (attempt === 0) return { ran: false, ...(current?.active ? { noted: missed, over: true } : {}) };
	}
	const delivery = run.event?.fields.delivery;
	if (delivery && attempt === 0) {
		await store.lockDelivery(routine.id, delivery);
		if (await store.ranDelivery(routine.id, delivery)) return { ran: false, before: true };
	}
	if (!(await store.underRate(routine.id, routineNow(), TRIGGERS_PER_MINUTE))) {
		if (due) await store.skipRun(routine, routineNow() + RATE_WAIT_MS);
		return { ran: false, why: "it ran too often in the last minute", tooOften: true };
	}
	const readFrom = routine.chain?.readFrom?.filter((id) => id !== routine.id) ?? [];
	const reads = readFrom.length ? chainReadBlock(await latestReports(sql, accountId, readFrom)) : "";
	if (run.event && attempt === 0) run = { ...run, event: await withHeldPosts(sql, accountId, routine, run.event) };
	const input = await routineInput(routine, run, attempt, reads);
	const busy = (await meta(sql, botId, "status")) === "working";
	const beside = { requestId: input.requestId, routineId: routine.id, name: routine.name };
	if (busy && routine.whenBusy !== "wait" && (await claimBeside(sql, accountId, botId, beside))) {
		if (run.event) await markFromOthers(sql, accountId, botId, outsideSourceOf(run.event));
		if (run.watched) await markFromOthers(sql, accountId, botId, "web");
		if (reads.trim()) await markFromOthers(sql, accountId, botId, "bot");
		await queueInput(sql, accountId, botId, {
			kind: "alongside",
			...beside,
			prompt: input.content,
			grant: routine.tellOnly ? ({ ...routine.grant, tellOnly: true } as Grant) : routine.grant,
			shown: routineRunShown(input.entry.data),
		});
		await admitted?.(input.requestId);
		const { id: runId } = await store.recordRun(
			routine,
			{ ...run, ...hops(run), delivery: attempt === 0 ? delivery : undefined },
			input.requestId,
			due,
		);
		return { ran: true, runId };
	}
	if (busy) {
		await setMeta(sql, accountId, botId, HANDOVER_AT, String(routineNow() + HANDOVER_MS));
		await setMeta(sql, accountId, botId, HANDOVER, JSON.stringify({ requestId: input.requestId, name: routine.name }));
	}
	const outside: OutsideSource[] = [
		...(run.event ? [outsideSourceOf(run.event)] : []),
		...(run.watched ? (["web"] as const) : []),
		...(reads.trim() ? (["bot"] as const) : []),
	];
	await queueInput(sql, accountId, botId, {
		requestId: input.requestId,
		content: input.content,
		recall: recallText([routine.prompt, run.event?.text, run.watched?.change].filter(Boolean).join("\n\n")),
		entry: input.entry,
		whenBusy: "idle",
		grant: routine.tellOnly ? ({ ...routine.grant, tellOnly: true } as Grant) : routine.grant,
		routine: { routineId: routine.id, run, ownerRequest: input.ownerRequest, outside },
	});
	await admitted?.(input.requestId);
	const { id: runId } = await store.recordRun(
		routine,
		{ ...run, ...hops(run), delivery: attempt === 0 ? delivery : undefined },
		input.requestId,
		due,
	);
	return { ran: true, runId };
}

const hops = (run: RoutineRunSpec) => (run.after ? { chainHops: run.after.hops } : {});

type ChainFollowUp = {
	name: string;
	runId: string;
	hops: number;
	woken: { id: string; botId: string }[];
	handedTo?: string;
	postedIn?: string;
};

async function chainAfterReport(
	sql: Sql,
	accountId: string,
	store: RoutineStore,
	ran: { routineId: string; requestId: string },
	report: string,
): Promise<ChainFollowUp | undefined> {
	const { routineId } = ran;
	const run = await store.recordReport(routineId, ran.requestId, report);
	const routine = run ? await store.get(routineId) : undefined;
	if (!run || !routine) return undefined;
	const hopsSoFar = run.chainHops ?? 0;
	const woken = wokenBy(routineId, hopsSoFar, await accountRoutines(sql, accountId)).map(({ id, botId }) => ({
		id,
		botId,
	}));
	let handedTo: string | undefined;
	let postedIn: string | undefined;
	const hand = routine.chain?.handTo;
	if (hand && "groupId" in hand) {
		const group = await groupOf(sql, accountId, hand.groupId);
		if (group?.memberIds.includes(routine.botId)) {
			await addGroupMessage(sql, accountId, group.id, {
				author: routine.botId,
				text: groupPost(routine.name, report),
				at: run.endedAt ?? Date.now(),
			});
			postedIn = group.id;
		}
	}
	const to = hand && "botId" in hand ? hand.botId : undefined;
	const names = await sql.query<{ id: string; name: string }>("SELECT id, name FROM bots WHERE id IN ($1, $2)", [
		routine.botId,
		to ?? routine.botId,
	]);
	if (
		to &&
		to !== routine.botId &&
		names.rows.some((row) => row.id === to) &&
		!(await isArchived(sql, accountId, to))
	) {
		const from = names.rows.find((row) => row.id === routine.botId)?.name ?? "another bot";
		await queueInput(sql, accountId, to, {
			requestId: `routine-hand:${run.id}`,
			content: handPrompt({ routine: routine.name, bot: from, at: run.endedAt ?? Date.now(), report }),
			whenBusy: "followUp",
			outside: "bot",
		});
		handedTo = to;
	}
	return woken.length || handedTo || postedIn
		? {
				name: routine.name,
				runId: run.id,
				hops: hopsSoFar + 1,
				woken,
				...(handedTo ? { handedTo } : {}),
				...(postedIn ? { postedIn } : {}),
			}
		: undefined;
}

export async function chainedReport(
	config: BotRoutinesConfig,
	sql: Sql,
	accountId: string,
	store: RoutineStore,
	ran: { routineId: string; requestId: string },
	report: string,
): Promise<(() => Promise<void>) | undefined> {
	const chained = await chainAfterReport(sql, accountId, store, ran, report);
	return chained && (() => followChain(config, accountId, chained));
}

async function followChain(config: BotRoutinesConfig, accountId: string, chained: ChainFollowUp): Promise<void> {
	for (const next of chained.woken) {
		const routine = await config.database.account(accountId, (sql) =>
			new RoutineStore(sql, accountId, next.botId).get(next.id),
		);
		if (!routine?.active) continue;
		await fireRoutine(config, accountId, routine, {
			firedAt: routineNow(),
			title: `After "${chained.name}"`,
			startedBy: "routine",
			lateMs: 0,
			after: { name: chained.name, hops: chained.hops, runId: chained.runId },
		}).catch((error: unknown) => console.error(`routine ${next.id}: after "${chained.name}"`, error));
	}
	if (chained.handedTo) wakeBot(config.pool, config.runner(), accountId, chained.handedTo);
	if (chained.postedIn) {
		await publish(config.pool, { topic: topics.group(chained.postedIn) });
		const group = await config.database.account(accountId, (sql) => groupOf(sql, accountId, chained.postedIn!));
		if (group) await appendAccountEvent(config.pool, accountId, { kind: "group", group });
	}
}

export async function dispatchEvent(
	config: BotRoutinesConfig,
	event: TriggerEvent,
	perAccount?: (accountId: string) => Promise<Record<string, string | undefined>>,
): Promise<{ fired: number; before: number; why?: string }> {
	const routes = await config.database.system(`routines: route ${event.kind}`, (sql) =>
		routesFor(sql, event.kind, event.routeKey),
	);
	let fired = 0;
	let before = 0;
	let answered = 0;
	let why: string | undefined;
	const failures: unknown[] = [];
	const lost: EventLost[] = [];
	const extras = new Map<string, Record<string, string | undefined>>();
	for (const route of routes) {
		try {
			if (
				event.kind === "github" &&
				!(await holdsInstallation(config.database, route.accountId, event.fields.installation))
			)
				continue;
			const extra = extras.get(route.accountId) ?? (await perAccount?.(route.accountId)) ?? {};
			extras.set(route.accountId, extra);
			const fields = { ...event.fields, ...extra };
			const result = await routineEvent(config, route.accountId, route.routineId, { ...event, fields });
			answered++;
			if (result.ran) fired++;
			else if (result.before) before++;
			else why ??= result.why;
		} catch (error) {
			console.error(`routine ${route.routineId}: ${event.kind} event`, error);
			failures.push(error);
			if (error instanceof EventLost) lost.push(error);
		}
	}
	const sentAgain = failures.length > 0 && answered === 0;
	if (!sentAgain || event.kind === "github")
		for (const { accountId, routine } of lost)
			await noteLostEvent(config, accountId, routine, event.title).catch((error: unknown) =>
				console.error(`routine ${routine.id}: lost event note`, error),
			);
	if (sentAgain) throw failures[0];
	return { fired, before, ...(why ? { why } : {}) };
}

class EventLost extends Error {
	readonly accountId: string;
	readonly routine: Routine;

	constructor(accountId: string, routine: Routine, cause: unknown) {
		super("the event's run was not recorded", { cause });
		this.accountId = accountId;
		this.routine = routine;
	}
}

async function noteLostEvent(
	config: BotRoutinesConfig,
	accountId: string,
	routine: Routine,
	title: string,
): Promise<void> {
	await config.database.account(accountId, async (sql) => {
		await addHostEntry(sql, accountId, routine.botId, {
			kind: "event",
			id: `event-${crypto.randomUUID()}`,
			text: `Routine "${routine.name}" missed an event (${title.slice(0, 120)}): something failed on our side, and it is not sent again.`,
			createdAt: Date.now(),
		});
		await publish(sql as never, { topic: topics.botCards(routine.botId) });
	});
	wakeBot(config.pool, config.runner(), accountId, routine.botId);
}

async function holdsInstallation(
	database: Database,
	accountId: string,
	installation: string | undefined,
): Promise<boolean> {
	if (!installation) return false;
	const { rows } = await database.account(accountId, (sql) =>
		sql.query("SELECT 1 FROM source_control_installations WHERE installation_id = $1", [installation]),
	);
	return rows.length > 0;
}

export async function routineEvent(
	config: BotRoutinesConfig,
	accountId: string,
	routineId: string,
	event: TriggerEvent,
): Promise<Fired> {
	const taken = await config.database.account(accountId, async (sql) => {
		const { rows } = await sql.query<{ bot_id: string }>("SELECT bot_id FROM routines WHERE id = $1", [routineId]);
		if (!rows[0]) return undefined;
		const store = new RoutineStore(sql, accountId, rows[0].bot_id);
		const routine = await store.get(routineId);
		if (!routine?.active || !routineMatches(routine, event)) return undefined;
		if (event.fields.delivery && (await store.ranDelivery(routineId, event.fields.delivery))) return "before";
		const next = withoutBodyValues(event);
		if (!holdsPost(routine, next))
			return { routine, event: next.kind === "slack" ? { ...next, ...slackDescribe(next.fields) } : next };
		await lockLane(sql, routine.botId);
		await holdPost(sql, accountId, routine, next);
		return "held";
	});
	if (!taken) return { ran: false };
	if (taken === "held") return { ran: true };
	if (taken === "before") return { ran: false, before: true };
	return fireRoutine(config, accountId, taken.routine, {
		firedAt: routineNow(),
		title: taken.event.title,
		startedBy: startedByOf(taken.event),
		lateMs: 0,
		event: taken.event,
	}).catch((error: unknown) => {
		throw new EventLost(accountId, taken.routine, error);
	});
}

async function handOver(sql: Sql, botId: string, requestId: string, handover: string): Promise<boolean> {
	const { rows } = await sql.query<{ input: string }>(
		"SELECT input FROM bot_inputs WHERE id = $1 AND bot_id = $2 FOR UPDATE",
		[requestId, botId],
	);
	const input = rows[0] && (JSON.parse(rows[0].input) as BotInput);
	if (!input || !("whenBusy" in input) || input.whenBusy !== "idle") return false;
	await sql.query("UPDATE bot_inputs SET input = $1 WHERE id = $2", [
		JSON.stringify({ ...input, whenBusy: "steer", handover }),
		requestId,
	]);
	return true;
}

export async function fireDue(config: BotRoutinesConfig, accountId: string, botId: string): Promise<void> {
	const now = routineNow();
	const readings = new Map<string, { watch: string; reading: WatchReading | { error: string } }>();
	const watched = await config.database.account(accountId, async (sql) => {
		if (await offReason(sql, accountId, botId)) return [];
		const { rows } = await sql.query<{ id: string; watch: RoutineWatch }>(
			"SELECT id, watch FROM routines WHERE bot_id = $1 AND active AND watch IS NOT NULL AND next_at IS NOT NULL AND next_at <= $2",
			[botId, now],
		);
		return rows;
	});
	for (const row of watched)
		readings.set(row.id, { watch: watchKey(row.watch), reading: await readWatch(config, row.watch) });
	const told = await config.database.account(accountId, async (sql) => {
		await lockLane(sql, botId);
		const store = new RoutineStore(sql, accountId, botId);
		let count = 0;
		const { rows: retries } = await sql.query<{
			routine_id: string;
			request_id: string;
			failures: number;
			due_at: string;
			run: RoutineRunSpec;
		}>(
			"SELECT routine_id, request_id, failures, due_at, run FROM routine_retries WHERE bot_id = $1 AND due_at IS NOT NULL AND due_at <= $2 ORDER BY due_at, request_id FOR UPDATE SKIP LOCKED",
			[botId, now],
		);
		const givenUp = new Map<string, string>();
		for (const retry of retries) {
			const routine = await store.get(retry.routine_id);
			const { waits = 0, ...before } = retry.run;
			const retryOf = retry.request_id || `routine:${retry.routine_id}:legacy-${retry.due_at}`;
			const again = { ...before, firedAt: now, title: `Retry of ${routine?.name}`, retryOf };
			const row = [retry.routine_id, retry.request_id];
			const move = (requestId: string) =>
				sql.query(
					"UPDATE routine_retries SET request_id = $3, due_at = NULL WHERE routine_id = $1 AND request_id = $2",
					[...row, requestId],
				);
			const fired: Fired =
				routine && mayRetry(routine, now)
					? await fireIn(sql, accountId, routine, again, retry.failures, move)
					: { ran: false };
			if (fired.ran || fired.noted) count++;
			if (fired.ran) continue;
			if (fired.tooOften && waits < RATE_WAITS_MAX)
				await sql.query("UPDATE routine_retries SET due_at = $3, run = $4 WHERE routine_id = $1 AND request_id = $2", [
					...row,
					now + RATE_WAIT_MS,
					jsonbText({ ...retry.run, waits: waits + 1 }),
				]);
			else {
				if (fired.tooOften) givenUp.set(retry.routine_id, routine!.name);
				await sql.query("DELETE FROM routine_retries WHERE routine_id = $1 AND request_id = $2", row);
			}
		}
		for (const name of givenUp.values()) {
			await noteEvent(
				sql,
				accountId,
				botId,
				`Routine "${name}" had a failed run that is not tried again: the routine has run too often for ${RATE_WAITS_MAX} minutes.`,
			);
			count++;
		}
		const handoverAt = Number((await meta(sql, botId, HANDOVER_AT)) || 0);
		if (handoverAt && handoverAt <= now) {
			const waiting = JSON.parse((await meta(sql, botId, HANDOVER)) || "null") as {
				requestId: string;
				name: string;
			} | null;
			await setMeta(sql, accountId, botId, HANDOVER_AT, "");
			await setMeta(sql, accountId, botId, HANDOVER, "");
			const handed = waiting
				? await handOver(
						sql,
						botId,
						waiting.requestId,
						`Routine "${waiting.name}" waited ${HANDOVER_MS / 60_000} minutes behind the work under way, so it was handed to it.`,
					)
				: false;
			if (handed) count++;
		}
		const { rows: due } = await sql.query<{ id: string }>(
			"SELECT id FROM routines WHERE bot_id = $1 AND active AND next_at IS NOT NULL AND next_at <= $2 ORDER BY next_at FOR UPDATE SKIP LOCKED",
			[botId, now],
		);
		for (const row of due) {
			const routine = (await store.get(row.id))!;
			const run: RoutineRunSpec = {
				firedAt: now,
				title: `Scheduled run of ${routine.name}`,
				startedBy: "routine",
				lateMs: now - (routine.nextRunAt ?? now),
			};
			if (routine.watch && !(await offReason(sql, accountId, botId))) {
				const prefetched = readings.get(routine.id);
				const reading =
					prefetched?.watch === watchKey(routine.watch) ? prefetched.reading : await readWatch(config, routine.watch);
				const step = watchStep(routine.watch, await store.watchState(routine.id), reading);
				if (step.kind !== "run") {
					await store.setWatchState(routine.id, step.state);
					const next = await store.timeUsed(routine, false);
					if (next !== "over" && !(step.kind === "failed" && step.stuck)) continue;
					const then = {
						over: "That was its last check, so it is over.",
						idle: "It has no later time to check.",
						later: "It keeps checking at its times.",
					}[next];
					await noteEvent(sql, accountId, botId, `Routine "${routine.name}": ${step.found} ${then}`);
					count++;
					continue;
				}
				run.watched = { title: step.title, change: step.change, url: routine.watch.url, found: step.found };
				const keepState = () => store.setWatchState(routine.id, step.state);
				const fired = await fireIn(sql, accountId, routine, run, 0, keepState);
				if (fired.ran || fired.noted) count++;
				continue;
			}
			const fired = await fireIn(sql, accountId, routine, run, 0);
			if (fired.ran || fired.noted) count++;
		}
		return count;
	});
	if (told === 0) return;
	wakeBot(config.pool, config.runner(), accountId, botId);
	await routinesChanged(config.pool, accountId, botId);
}

export async function routineInputAdmitted(
	database: Database,
	bot: RunningBot,
	input: BotInput,
	submissionId: string,
): Promise<void> {
	if (input.kind && input.kind !== "input" && input.kind !== "retry") return;
	await database.account(bot.accountId, async (sql) => {
		await limitsAdmitted(sql, bot.botId, input.requestId, submissionId);
		if ("routine" in input && input.routine)
			await setMeta(
				sql,
				bot.accountId,
				bot.botId,
				ROUTINE_INPUT,
				JSON.stringify({
					requestId: input.requestId,
					routineId: input.routine.routineId,
					run: input.routine.run,
					submission: submissionId,
				} satisfies PendingRoutine),
			);
		else if ("spoke" in input && input.spoke)
			await sql.query(
				"UPDATE bot_meta SET value = jsonb_set(value::jsonb, '{typed}', coalesce(value::jsonb->'typed', '[]') || to_jsonb($3::text))::text WHERE bot_id = $1 AND key = $2 AND value <> ''",
				[bot.botId, ROUTINE_INPUT, submissionId],
			);
	});
}

export async function routineWaits(
	database: Database,
	bot: RunningBot,
	input: Extract<BotInput, { content: unknown }>,
): Promise<boolean> {
	if (!input.routine && input.whenBusy !== "followUp") return false;
	return Boolean(await database.account(bot.accountId, (sql) => meta(sql, bot.botId, ROUTINE_INPUT)));
}

export async function withdrawIfOff(
	config: Pick<BotRoutinesConfig, "pool" | "database">,
	bot: RunningBot,
	input: Extract<BotInput, { content: unknown } | { kind: "alongside" }>,
): Promise<boolean> {
	const beside = input.kind === "alongside";
	const routineId = beside ? input.routineId : input.routine?.routineId;
	const test = beside ? input.shown.source === "test" : input.routine?.run.test;
	if (!routineId || test) return false;
	const why = "Stopped because its routine was turned off.";
	const found = await withdrawRun(config.database, bot, input.requestId, why, async (store) => {
		const routine = await store.get(routineId);
		return !routine || !mayRetry(routine, routineNow());
	});
	if (found === "withdrawn") await routinesChanged(config.pool, bot.accountId, bot.botId);
	return found === "withdrawn" || found === "over";
}

export async function routineStarting(
	database: Database,
	bot: RunningBot,
	input: Extract<BotInput, { content: unknown }>,
): Promise<void> {
	const start = input.routine;
	if (!start) return;
	const { accountId, botId } = bot;
	await database.account(accountId, (sql) => noteRoutineRequest(sql, accountId, botId, start.ownerRequest));
}

export async function routinesCalledOff(
	sql: Sql,
	{ accountId, botId }: RunningBot,
	input: Extract<BotInput, { kind: "stop" | "clear" }>,
): Promise<void> {
	const only = input.kind === "stop" ? input.run : undefined;
	const inChat = only ?? (await pendingRoutine(sql, botId))?.requestId;
	const beside = input.kind === "stop" && only === undefined ? await runningBeside(sql, botId) : undefined;
	const started = beside?.submissionId === undefined ? undefined : beside.requestId;
	const why = input.kind === "stop" ? input.why : "Stopped because the chat was cleared.";
	const store = new RoutineStore(sql, accountId, botId);
	for (const run of [inChat, started]) if (run) await store.noteStop(run, why);
}

const CALLED_OFF: ReadonlySet<string> = new Set(["aborted", "reset", "stale"]);

export type GaveUp = { notice: string; paused: boolean; appEvents: boolean };

export async function giveUpFailing(
	sql: Sql,
	accountId: string,
	routine: Routine,
	failures: number,
	detail: string | undefined,
	reason: string,
): Promise<GaveUp | undefined> {
	const store = new RoutineStore(sql, accountId, routine.botId);
	if (failures < ROUTINE_MAX_FAILURES && !(await store.lastRunsFailed(routine, ROUTINE_MAX_FAILURES))) return undefined;
	await store.dropRetries(routine.id);
	const say = (why: string, then: string) =>
		addHostEntry(sql, accountId, routine.botId, {
			kind: "event",
			id: `event-${crypto.randomUUID()}`,
			text: `Routine "${routine.name}" failed ${ROUTINE_MAX_FAILURES} times in a row${why} and ${then}`,
			createdAt: Date.now(),
		});
	if (!routine.active) {
		await say(whyFailed(detail), "will not run again.");
		return {
			notice: `Routine "${routine.name}" failed ${ROUTINE_MAX_FAILURES} times in a row and will not run again.`,
			paused: false,
			appEvents: false,
		};
	}
	const appEvents = await indexRoutine(sql, await store.update(routine.id, { active: false }), accountId);
	await say(whyFailed(detail), "is paused. Turn it on again in its settings once the cause is fixed.");
	const notice = `Routine "${routine.name}" is paused after ${ROUTINE_MAX_FAILURES} failures`;
	await new Inbox(sql, accountId).add({
		kind: "question",
		botId: routine.botId,
		title: notice,
		detail: storedText(detail?.slice(0, 300) ?? reason),
	});
	return { notice: `${notice}.`, paused: true, appEvents };
}

const whyFailed = (detail: string | undefined) => (detail ? ` (${detail.replace(/\s+/g, " ").slice(0, 160)})` : "");

type RunOfBot = { requestId: string; test?: boolean };

async function tellOwner(
	config: BotRoutinesConfig,
	{ accountId, botId }: { accountId: string; botId: string },
	{ requestId, test }: RunOfBot,
	what: "unread" | "paused" | "given-up",
	text: string,
): Promise<void> {
	await notifyOwner(config, accountId, botId, "input", text, "routines");
	if (!test)
		await config
			.inOwnersChat?.({ accountId, botId }, { requestId: `${what}:${requestId}`, text })
			.catch((error: unknown) => console.error(`bot ${botId}: a routine's words in a chat app`, error));
}

export async function tellGaveUp(
	config: BotRoutinesConfig,
	bot: { accountId: string; botId: string },
	run: RunOfBot,
	{ notice, paused, appEvents }: GaveUp,
): Promise<void> {
	const { accountId, botId } = bot;
	if (paused) await needsYouChanged(config, accountId, [botId]);
	await tellOwner(config, bot, run, paused ? "paused" : "given-up", notice);
	if (appEvents) await config.appEventsChanged?.(accountId);
}

export async function routineOutcome(
	config: BotRoutinesConfig,
	bot: RunningBot,
): Promise<{ routineId: string; report: string; toOwner?: string; inChat?: RoutineSaid } | undefined> {
	const { database } = config;
	const { accountId, botId, harness } = bot;
	const pending = await database.account(accountId, (sql) => pendingRoutine(sql, botId));
	if (!pending?.submission) return undefined;
	const record = await routineRecord(harness, pending);
	if (record && record.status !== "done" && record.status !== "unanswered") return undefined;
	const root = await harness.root(context);
	const failure = (await harness.snapshot(LiveDoc, root.id, context))?.runFailure;
	const reason = record?.status === "unanswered" ? record.reason : undefined;
	let stopped = reason !== undefined && CALLED_OFF.has(reason);
	let failed = reason !== undefined && !stopped && reason !== "nothing_to_answer";
	const ours = record !== undefined && failure?.inputs?.map(String).includes(String(record.id)) === true;
	const detail = ours ? failure.detail : typeof record?.detail === "string" ? record.detail : undefined;
	const answer = record ? await answerText(harness, record) : "";
	const toOwner = answer !== "" && (await answersOwner(harness, record!, pending));
	const report = toOwner ? "" : answer;
	let said: string | undefined;
	let gaveUp: GaveUp | undefined;
	let chained: ChainFollowUp | undefined;
	let unread: string | undefined;
	const retryAt = await database.account(accountId, async (sql) => {
		await lockSettling(sql, pending.requestId);
		if ((await pendingRoutine(sql, botId))?.requestId !== pending.requestId) return undefined;
		const store = new RoutineStore(sql, accountId, botId);
		await setMeta(sql, accountId, botId, ROUTINE_INPUT, "");
		if (failed && (await store.stopNoted(pending.requestId))) [stopped, failed] = [true, false];
		const silent = record?.status === "done" && !report;
		const verdict = await takeRunVerdict(sql, botId, pending.requestId, silent, stopped);
		const quiet = verdict !== undefined && "quiet" in verdict;
		if (!quiet) said = report;
		await settleRunItems(
			sql,
			accountId,
			botId,
			pending.routineId,
			pending.requestId,
			!failed && !stopped && !(verdict && "failed" in verdict),
		);
		await store.markEnded(pending.requestId, stopped, Date.now(), quiet && !stopped);
		if (!failed && !stopped && !quiet && !(verdict && "failed" in verdict) && !pending.run.test && report)
			chained = await chainAfterReport(sql, accountId, store, pending, report);
		await store.closeLegacy();
		const failures = (await store.endRetry(pending.routineId, pending.requestId)) + 1;
		const routine = await store.get(pending.routineId);
		if (!failed && verdict && "failed" in verdict) {
			await store.markFailed(pending.requestId, verdict.failed);
			if (verdict.tell && routine)
				unread = await tellUnread(sql, accountId, botId, { ...pending, name: routine.name }, verdict.failed);
		}
		if (!failed && !stopped && verdict && "note" in verdict) await store.noteOnRun(pending.requestId, verdict.note);
		if (!failed || !routine) return undefined;
		await store.markFailed(pending.requestId);
		const why = whyFailed(detail);
		const say = (text: string) =>
			addHostEntry(sql, accountId, botId, {
				kind: "event",
				id: `event-${crypto.randomUUID()}`,
				text,
				createdAt: Date.now(),
			});
		if (!mayRetry(routine, routineNow())) return void (await say(`Routine "${routine.name}" failed${why}.`));
		gaveUp = await giveUpFailing(sql, accountId, routine, failures, detail, reason!);
		if (gaveUp) return undefined;
		const wait = ROUTINE_RETRY_MS[failures - 1]!;
		await sql.query(
			"INSERT INTO routine_retries (routine_id, request_id, account_id, bot_id, failures, due_at, run) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (routine_id, request_id) DO UPDATE SET failures = excluded.failures, due_at = excluded.due_at, run = excluded.run",
			[routine.id, pending.requestId, accountId, botId, failures, routineNow() + wait, jsonbText(pending.run)],
		);
		await say(
			`Routine "${routine.name}" failed${why}. Trying again in ${Math.round(wait / 60_000)} ${wait === 60_000 ? "minute" : "minutes"}.`,
		);
		return routineNow() + wait;
	});
	await routinesChanged(config.pool, accountId, botId);
	if (chained) await followChain(config, accountId, chained);
	const run: RunOfBot = { requestId: pending.requestId, ...(pending.run.test ? { test: true } : {}) };
	if (unread) {
		await cardsChanged(config.pool, botId);
		await tellOwner(config, bot, run, "unread", unread);
	}
	const outcome = {
		routineId: pending.routineId,
		report: said ?? "",
		...(toOwner ? { toOwner: answer } : {}),
		...(said !== undefined && !toOwner && !failed && !stopped && !pending.run.test
			? {
					inChat: {
						requestId: reportId(pending.requestId),
						text: said,
						result: {
							answer: record?.status === "done" && "answer" in record ? String(record.answer) : undefined,
							since: pending.run.firedAt,
						},
					},
				}
			: {}),
	};
	if (!failed) return outcome;
	await cardsChanged(config.pool, botId);
	if (gaveUp) await tellGaveUp(config, bot, run, gaveUp);
	if (retryAt !== undefined) await rearmBot(config, accountId, botId);
	return outcome;
}

export async function storeWake(database: Database, accountId: string, botId: string, wake: Wake): Promise<void> {
	await database.account(accountId, (sql) =>
		setMeta(
			sql,
			accountId,
			botId,
			"wake",
			JSON.stringify({ active: wake.active, ...(wake.at !== undefined ? { at: wake.at } : {}) }),
		),
	);
}

export async function routinesChanged(pool: pg.Pool, accountId: string, botId: string): Promise<void> {
	await appendAccountEvent(pool, accountId, { kind: "routines", botId }).catch((error: unknown) =>
		console.error(`bot ${botId}: routines event`, error),
	);
}

export async function rearmBot(
	config: Pick<BotRoutinesConfig, "database" | "jobs">,
	accountId: string,
	botId: string,
): Promise<void> {
	const { wake, deadlines } = await config.database.account(accountId, async (sql) => {
		const routine = await routineDeadline(sql, botId);
		return {
			wake: JSON.parse((await meta(sql, botId, "wake")) || '{"active":false}') as Wake,
			deadlines: routine === undefined ? [] : [routine],
		};
	});
	await armBotAlarm(config.jobs, { botId, accountId }, wake, deadlines);
}
