import { OnceRequest } from "@heygofer/core/account";
import { listGroups } from "@heygofer/core/groups";
import { type BotRoutinesConfig, dispatchEvent, fireRoutine, openRuns, rearmBot, routinesChanged, wakeRun } from "@heygofer/adapters";
import { accountAllows, runCosts } from "@heygofer/core/billing";
import type { Principal } from "@heygofer/core/auth";
import { accountBotIds, BotError, ownedBot } from "@heygofer/core/bots";
import {
	accountRoutines,
	CALENDAR_SPAN_MS,
	chainRefusal,
	cleanChain,
	clientRuns,
	feedState,
	filterPath,
	indexRoutine,
	mintFeed,
	mintWebhook,
	RoutineConflict,
	routineCalendar,
	routineNow,
	RoutineStore,
	stopFeed,
	webhookEventOf,
	webhookSkip,
	STOPPED_BY_HAND,
} from "@heygofer/core/routines";
import { IDLE_MS } from "@heygofer/core/computers";
import type { Sql } from "@heygofer/ports";
import type { Run } from "@heygofer/protocol";
import type { Handlers, RouteDependencies } from "./index.ts";
import { HttpError } from "./index.ts";

export interface RoutineRoutes {
	config: BotRoutinesConfig;
	appOrigin: string;
}

const inAccount = <T>(deps: RouteDependencies, principal: Principal, work: (sql: Sql) => Promise<T>): Promise<T> =>
	deps.database.account(principal.accountId, async (sql) => {
		try {
			return await work(sql);
		} catch (error) {
			if (error instanceof BotError) throw new HttpError(error.status, error.code, error.message);
			throw error;
		}
	});

const notFound = (what: string) => new HttpError(404, "not_found", `no ${what}`);

async function routineBot(sql: Sql, id: string): Promise<string> {
	const { rows } = await sql.query<{ bot_id: string }>("SELECT bot_id FROM routines WHERE id = $1", [id]);
	if (!rows[0]) throw notFound(`routine ${id}`);
	return rows[0].bot_id;
}

async function botRuns(sql: Sql, accountId: string, botId: string, routineId?: string): Promise<Run[]> {
	const store = new RoutineStore(sql, accountId, botId);
	const ids = routineId ? [routineId] : (await store.list()).map((routine) => routine.id);
	const recorded = [];
	for (const id of ids) recorded.push(...(await store.runs(id)));
	const runs = clientRuns(botId, recorded, await openRuns(sql, botId));
	const costs = await runCosts(sql, runs);
	return runs.map((run) => (costs.has(run.id) ? { ...run, costUsd: costs.get(run.id)! } : run));
}

async function changed(deps: RouteDependencies, principal: Principal, botId: string, appEvents: boolean): Promise<void> {
	await rearmBot(deps.routineRoutes.config, principal.accountId, botId);
	await routinesChanged(deps.routineRoutes.config.pool, principal.accountId, botId);
	if (appEvents)
		void deps.connectorRoutes
			.connectors(principal.accountId)
			.syncAppTriggers()
			.catch((error: unknown) => console.error("app triggers", error));
}

const computerHoursPerDay = (everyMinutes: number) =>
	Math.round(((24 * 60) / Math.max(everyMinutes, 60)) * (IDLE_MS / 3_600_000) * 10) / 10;

const NOT_GIVEN = { active: true, model: null, endsAt: null, until: null, tellOnly: false, whenBusy: "alongside" as const, chain: null, watch: null };

export const ROUTINE_HANDLERS: Handlers = {
	listRoutines: async (deps, principal, { botId }) =>
		inAccount(deps, principal, async (sql) => {
			const ids = botId ? [await ownedBot(sql, botId)] : await accountBotIds(sql);
			const routines = [];
			for (const id of ids) routines.push(...(await new RoutineStore(sql, principal.accountId, id).list()));
			return { routines };
		}),
	routineCalendar: async (deps, principal, { from, to }) => {
		if (!(to > from) || to - from > CALENDAR_SPAN_MS) throw new HttpError(400, "invalid", "give a span of up to six weeks");
		return inAccount(deps, principal, async (sql) => {
			const routines = [];
			for (const id of await accountBotIds(sql)) routines.push(...(await new RoutineStore(sql, principal.accountId, id).list()));
			return { runs: routineCalendar(routines, from, to) };
		});
	},
	routineFeed: async (deps, principal) => {
		const state = await inAccount(deps, principal, (sql) => feedState(sql, principal.accountId));
		return state ? { on: true, ...state } : { on: false };
	},
	mintRoutineFeed: async (deps, principal) =>
		inAccount(deps, principal, (sql) => mintFeed(sql, principal.accountId, deps.routineRoutes.appOrigin)),
	stopRoutineFeed: async (deps, principal) => {
		await inAccount(deps, principal, (sql) => stopFeed(sql, principal.accountId));
		return { ok: true };
	},
	getRoutine: async (deps, principal, { id }) =>
		inAccount(deps, principal, async (sql) => {
			const routine = await new RoutineStore(sql, principal.accountId, await routineBot(sql, id)).get(id);
			if (!routine) throw notFound(`routine ${id}`);
			return routine;
		}),
	createRoutine: async (deps, principal, { botId, requestId, ...fields }) => {
		const routine = await inAccount(deps, principal, async (sql) => {
			const owner = await ownedBot(sql, botId);
			const store = new RoutineStore(sql, principal.accountId, owner);
			const once = new OnceRequest(sql, principal.accountId, "routine", requestId);
			const earlier = await once.earlier();
			if (earlier && earlier.of !== botId) throw new HttpError(409, "conflict", "This request already made a routine for another bot.");
			const made = earlier && (await store.get(earlier.id));
			const wanted = made ? once.changed<Partial<typeof fields>>(earlier, fields, NOT_GIVEN) : fields;
			if (wanted.chain) wanted.chain = await checkedChain(sql, principal.accountId, owner, made?.id, wanted.chain);
			const created = made ? await store.update(made.id, wanted) : await store.create({ ...fields, ...wanted });
			await once.keep(created.id, fields, botId);
			return { created, appEvents: await indexRoutine(sql, created, principal.accountId) };
		});
		await changed(deps, principal, botId, routine.appEvents);
		return routine.created;
	},
	updateRoutine: async (deps, principal, { id, ifUpdatedAt, ...patch }) => {
		const routine = await inAccount(deps, principal, async (sql) => {
			const owner = await routineBot(sql, id);
			const store = new RoutineStore(sql, principal.accountId, owner);
			const fields = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)) as typeof patch;
			if (fields.chain) fields.chain = await checkedChain(sql, principal.accountId, owner, id, fields.chain);
			try {
				const saved = await store.update(id, fields, ifUpdatedAt);
				return { saved, appEvents: await indexRoutine(sql, saved, principal.accountId) };
			} catch (error) {
				if (error instanceof RoutineConflict)
					throw new HttpError(409, "conflict", "This routine changed since you opened it (in another tab, or by the bot). Reload it to see the latest, then make your change again.");
				throw error;
			}
		});
		await changed(deps, principal, routine.saved.botId, routine.appEvents);
		return routine.saved;
	},
	deleteRoutine: async (deps, principal, { id }) => {
		const { botId, appEvents } = await inAccount(deps, principal, async (sql) => {
			const bot = await routineBot(sql, id);
			const { rows } = await sql.query("SELECT 1 FROM routine_triggers WHERE routine_id = $1 AND kind = 'composio'", [id]);
			await new RoutineStore(sql, principal.accountId, bot).delete(id);
			return { botId: bot, appEvents: rows.length > 0 };
		});
		await changed(deps, principal, botId, appEvents);
		return { ok: true };
	},
	testRoutine: async (deps, principal, { id }) => {
		const routine = await inAccount(deps, principal, async (sql) => new RoutineStore(sql, principal.accountId, await routineBot(sql, id)).get(id));
		if (!routine) throw notFound(`routine ${id}`);
		if (!(await inAccount(deps, principal, (sql) => accountAllows(sql, principal.accountId, "routines"))))
			throw new HttpError(402, "plan", "Your plan has lapsed: routines are paused until you subscribe again.");
		const started = await fireRoutine(deps.routineRoutes.config, principal.accountId, routine, { firedAt: routineNow(), title: `Test run of ${routine.name}`, startedBy: "routine", lateMs: 0, test: true });
		if (!started.ran) throw new HttpError(409, "not_run", `"${routine.name}" did not run: ${started.why ?? "try again"}.`);
		const runs = await inAccount(deps, principal, (sql) => botRuns(sql, principal.accountId, routine.botId, routine.id));
		const run = runs.find((one) => one.id === started.runId);
		if (!run) throw notFound(`run of routine ${id}`);
		return run;
	},
	mintWebhook: async (deps, principal, { id }) =>
		inAccount(deps, principal, async (sql) => {
			const botId = await routineBot(sql, id);
			const store = new RoutineStore(sql, principal.accountId, botId);
			const routine = (await store.get(id))!;
			const minted = await mintWebhook(sql, { routineId: id, botId, accountId: principal.accountId, origin: deps.routineRoutes.appOrigin });
			const kept = routine.triggers.find((existing) => existing.kind === "webhook");
			const trigger = { ...kept, kind: "webhook" as const, id: minted.id };
			const saved = await store.update(id, { triggers: [...routine.triggers.filter((existing) => existing.kind !== "webhook"), trigger] });
			return { trigger, url: minted.url, updatedAt: saved.updatedAt };
		}),
	testWebhook: async (deps, principal, { id }) => {
		const routine = await inAccount(deps, principal, async (sql) => new RoutineStore(sql, principal.accountId, await routineBot(sql, id)).get(id));
		if (!routine) throw notFound(`routine ${id}`);
		const trigger = routine.triggers.find((existing): existing is Extract<typeof existing, { kind: "webhook" }> => existing.kind === "webhook" && Boolean(existing.id));
		if (!trigger?.id) throw new HttpError(400, "bad_request", "Get the webhook URL first, then save the routine.");
		if (!routine.active) return { fired: 0, ignored: "The routine is paused or has ended." };
		const body: Record<string, unknown> = { type: trigger.eventType ?? "test", test: true };
		for (const filter of trigger.filters ?? []) {
			const parts = filterPath(filter.path).split(".");
			let at = body;
			for (const part of parts.slice(0, -1)) at = (at[part] = typeof at[part] === "object" && at[part] !== null ? at[part] : {}) as Record<string, unknown>;
			at[parts.at(-1)!] = filter.equals;
		}
		const event = webhookEventOf({
			id: trigger.id,
			body: JSON.stringify(body, null, 2),
			headers: { "webhook-id": `test-${crypto.randomUUID()}` },
			sender: "the owner's test event",
		});
		const { fired, why } = await dispatchEvent(deps.routineRoutes.config, event);
		if (fired > 0) return { fired };
		const reason = webhookSkip(trigger, event);
		return { fired, ignored: `Not run: ${reason ?? why ?? "the routine did not take it"}.` };
	},
	estimateWatch: async (_deps, _principal, { trigger }) => ({
		computerHoursPerMonth: trigger.kind === "watch" && trigger.target !== "connector" ? Math.round(computerHoursPerDay(trigger.everyMinutes) * 30 * 10) / 10 : 0,
	}),

	listRuns: async (deps, principal, filter) =>
		inAccount(deps, principal, async (sql) => {
			const ids = filter.botId ? [await ownedBot(sql, filter.botId)] : await accountBotIds(sql);
			const runs = [];
			for (const id of ids) {
				runs.push(...(await botRuns(sql, principal.accountId, id, filter.routineId)));
			}
			return {
				runs: runs
					.filter((run) => (filter.status === undefined || run.status === filter.status) && (filter.from === undefined || run.startedAt >= filter.from) && (filter.to === undefined || run.startedAt <= filter.to))
					.sort((a, b) => b.startedAt - a.startedAt),
			};
		}),
	stopRun: async (deps, principal, { id }) => {
		const found = await inAccount(deps, principal, async (sql) => {
			const { rows } = await sql.query<{ bot_id: string; request_id: string | null }>("SELECT bot_id, request_id FROM routine_runs WHERE id = $1", [id]);
			if (!rows[0]) throw notFound(`run ${id}`);
			const run = (await botRuns(sql, principal.accountId, rows[0].bot_id)).find((candidate) => candidate.id === id);
			return run && { run, requestId: rows[0].request_id };
		});
		if (!found) throw notFound(`run ${id}`);
		const { run, requestId } = found;
		if (requestId === null || (run.status !== "running" && run.status !== "queued")) return run;
		await wakeRun(deps.pool, deps.routineRoutes.config.runner(), principal.accountId, run.botId, { kind: "stop", requestId: crypto.randomUUID(), run: requestId, why: STOPPED_BY_HAND });
		return { ...run, status: "stopped" as const, summary: STOPPED_BY_HAND, endedAt: Date.now() };
	},
};

async function checkedChain(sql: Sql, accountId: string, botId: string, routineId: string | undefined, chain: unknown) {
	let clean;
	try {
		clean = cleanChain(chain);
	} catch (error) {
		throw new HttpError(400, "invalid", error instanceof Error ? error.message : String(error));
	}
	const refused = chainRefusal(clean, {
		...(routineId ? { routineId } : {}),
		ownerBotId: botId,
		routines: await accountRoutines(sql, accountId),
		bots: await accountBotIds(sql),
		groups: await listGroups(sql, accountId),
	});
	if (refused) throw new HttpError(400, "invalid", refused.replace(/ List routines with my_routines and copy an id.*$/, ""));
	return clean ?? null;
}
