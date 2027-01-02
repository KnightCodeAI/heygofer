import {
	hasReminded,
	asStored,
	type Routine,
	type RoutineChain,
	type RoutineWatch,
	type Trigger,
} from "@heygofer/protocol";
import type { Database, Sql } from "@heygofer/ports";
import { defineTool, type ToolRegistration } from "@knightcode/durable";
import { arr, bool, lit, obj, opt, str, union } from "@knightcode/schema";
import { listGroups } from "../groups/groups.ts";
import { addCard, addHostEntry } from "../threads/host-entries.ts";
import { QUIET_TAKEN } from "../threads/live-view.ts";
import { type ChainRoutine, chainRefusal, cleanChain, describeChain } from "./chain.ts";
import { parseCron } from "./schedule.ts";
import {
	accountRoutines,
	nextRunBefore,
	overWithSchedule,
	type RoutineInput,
	routineNow,
	RoutineStore,
} from "./store.ts";
import { indexRoutine } from "./triggers.ts";
import { type ItemDecision, itemProblem, ITEMS_PER_RUN, itemsSeen, seenText, stageItems } from "./items.ts";
import { setRunVerdict, unfinishedWork } from "./verdict.ts";

export interface RoutineToolContext {
	database: Database;
	accountId: string;
	botId: string;
	outside(): Promise<boolean>;
	changed(appEvents: boolean): Promise<void>;
	routineRun?(conversationId: string): Promise<RoutineRunHere | undefined>;
	quieted?(): void;
	appEvents?(app: string): Promise<AppEvents | undefined>;
}

export type AppEvents = { appId: string; name: string; events: { id: string; name: string; description: string }[] };

export type RoutineRunHere = { requestId: string; routineId: string; test: boolean; lane: "chat" | "alongside" };

const MAX_OWN = 20;

const say = (value: string, isError = false) => ({
	output: [{ type: "text" as const, text: value }],
	...(isError ? { isError } : {}),
});

function describe(routine: Routine, all: readonly ChainRoutine[] = []): string {
	const when = routine.triggers
		.map((trigger) =>
			trigger.kind === "schedule"
				? trigger.cron
					? `cron "${trigger.cron}" ${trigger.timeZone}`
					: `once at ${new Date(trigger.at ?? 0).toISOString()}`
				: `${trigger.kind === "composio" ? `${trigger.event} in ${trigger.appId}` : trigger.kind}${
						"words" in trigger && trigger.words?.length
							? ` mentioning ${trigger.words.map((word) => `"${word}"`).join(" or ")}`
							: ""
					}`,
		)
		.join(", ");
	const next = routine.nextRunAt ? `; next ${new Date(routine.nextRunAt).toISOString()}` : "";
	const state = routine.ended
		? `ended: ${routine.ended}`
		: routine.active
			? "on"
			: hasReminded(routine)
				? "done"
				: "paused";
	const ends = routine.endsAt ? `; ends ${new Date(routine.endsAt).toISOString()}` : "";
	const until = routine.until ? `; until: ${routine.until}` : "";
	const tell = routine.tellOnly ? "; only reports" : "";
	const busy = routine.whenBusy === "wait" ? "; waits while you are busy" : "";
	const watching = routine.watch
		? `; watches ${routine.watch.kind === "page" ? "" : `the ${routine.watch.kind} of `}${routine.watch.url}`
		: "";
	const chain = describeChain(routine.chain, (id) => {
		const named = all.find((candidate) => candidate.id === id);
		return named ? `"${named.name}" (${id})` : id;
	});
	return `- ${routine.id} "${routine.name}" (${state}; ${when || (routine.chain?.after?.length ? "no schedule" : "no trigger")}${next}${ends}${until}${tell}${busy}${watching}${chain}; ${routine.madeByBot ? "yours" : "the owner's, read only"}): ${routine.prompt.slice(0, 200)}`;
}

function endTime(ends: string | undefined): number | null | undefined | string {
	if (ends === undefined) return undefined;
	if (ends.trim() === "" || ends.trim().toLowerCase() === "none") return null;
	const at = Date.parse(ends);
	return Number.isFinite(at) && at > Date.now()
		? at
		: "`ends` must be a future ISO time such as 2026-12-31T18:00:00Z, or none.";
}

function schedule(args: {
	cron?: string | undefined;
	at?: string | undefined;
	timeZone?: string | undefined;
}): Trigger | string {
	const timeZone = args.timeZone?.trim() || "UTC";
	try {
		new Intl.DateTimeFormat("en", { timeZone });
	} catch {
		return `${timeZone} is not a time zone; use an IANA name such as Europe/London.`;
	}
	if (args.cron?.trim()) {
		try {
			parseCron(args.cron);
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
		return { kind: "schedule", cron: args.cron.trim(), timeZone };
	}
	const at = args.at ? Date.parse(args.at) : Number.NaN;
	if (!Number.isFinite(at) || at <= Date.now())
		return "Give `cron` (five fields), or `at` as a future ISO time such as 2026-12-01T09:00:00Z.";
	return { kind: "schedule", at, timeZone };
}

function watchOf(
	args: { watch?: string | undefined; watch_kind?: RoutineWatch["kind"] | undefined; watch_part?: string | undefined },
	current?: RoutineWatch,
): RoutineWatch | null | undefined | string {
	if (args.watch === undefined && args.watch_kind === undefined && args.watch_part === undefined) return undefined;
	const url = (args.watch ?? current?.url ?? "").trim();
	if (url === "" || url.toLowerCase() === "none") return null;
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error();
	} catch {
		return "watch must be a web address such as https://example.com/page.";
	}
	const part = (args.watch_part ?? current?.selector ?? "").trim();
	if (part && !/^([a-z][a-z0-9-]*)?([#.][\w-]+)?$/i.test(part))
		return "watch_part names one element: #id, .class, a tag, or tag#id / tag.class.";
	return {
		kind: args.watch_kind ?? current?.kind ?? "page",
		url: url.slice(0, 2048),
		...(part ? { selector: part } : {}),
	};
}

export function myRoutinesTool(context: RoutineToolContext): ToolRegistration {
	const { database, accountId, botId } = context;
	const change = async <T>(
		note: string,
		work: (store: RoutineStore, sql: Sql) => Promise<{ value: T; appEvents: boolean }>,
		card?: (value: T) => { routineId: string; name: string },
	): Promise<T> => {
		const result = await database.account(accountId, async (sql) => {
			const done = await work(new RoutineStore(sql, accountId, botId), sql);
			if (card) await addCard(sql, accountId, botId, { type: "routine", botId, ...card(done.value) });
			else
				await addHostEntry(sql, accountId, botId, {
					kind: "event",
					id: `event-${crypto.randomUUID()}`,
					text: note,
					createdAt: Date.now(),
				});
			return done;
		});
		await context.changed(result.appEvents);
		return result.value;
	};
	return defineTool({
		name: "my_routines",
		description:
			"Your routines (prompts you run on a schedule). action list: all of them, with ids, and the other bots' routines you can link to. create: needs name, prompt, and cron (five fields, in timeZone) or at (one ISO time, a reminder), or after alone; optional ends (ISO time: no run after it) and until (an outcome: it runs until that is reached). Links to other routines (any of the owner's bots'): read_from (ids whose latest reports each run reads as input), after (ids it runs after, each time one finishes with something to say; it may have no schedule then), hand_to (a bot id its report goes on to) or hand_to_group (a group chat you are in: its report is posted there under its name and starts no turns). watch (with a schedule): a public web address; each scheduled run then wakes you only when it changed, told what changed. watch_kind: page (its words, the default), feed (new posts) or price; watch_part: one part of the page. For “tell me when this price drops” or “when this page changes”, use a schedule with watch rather than reading the page every run. update: id plus any of name, prompt, cron/at, timeZone, active (false pauses), ends (none clears), until, read_from, after, hand_to, hand_to_group, watch (an empty list or \"none\" clears a link or the watch). cancel: id. finish: id and reached (what was reached), for a routine that runs until an outcome, once the outcome is reached. record: id and value (what this run checked: a price, a count, a status), with summary and source (its link), so the next run compares with it. events: app (one of your connected apps, by name or id) lists the events it can start a routine on; create or update with app and app_event (an event's id) runs the routine each time it happens, with words to start it only when the event mentions one of them. Inside a routine run only: seen, with keys (ids or links of the items this run found: emails, posts, listings), says which ones an earlier run already reported or skipped in the last 30 days; mark, with items ({key, decision: reported or skipped, note}), remembers what this run reported or skipped once it ends; nothing_new, when the run found nothing the owner needs to hear and changed nothing (nothing is shown or sent); failed, with reason, when its task could not be done (the run shows as failed). You may change or cancel only routines you made; ask the owner for theirs.",
		deferred: true,
		parameters: obj({
			action: union([
				lit("list"),
				lit("events"),
				lit("create"),
				lit("update"),
				lit("cancel"),
				lit("finish"),
				lit("record"),
				lit("seen"),
				lit("mark"),
				lit("nothing_new"),
				lit("failed"),
			]),
			id: opt(str()),
			name: opt(str()),
			prompt: opt(str()),
			cron: opt(str()),
			at: opt(str({ description: "ISO time, for a one-off reminder" })),
			timeZone: opt(str({ description: "IANA time zone; UTC when left out" })),
			active: opt(bool()),
			ends: opt(str({ description: "ISO time after which no run starts; none clears it" })),
			until: opt(str({ description: "The outcome it runs until, in the owner's words" })),
			reached: opt(str({ description: "For finish: what was reached" })),
			value: opt(str({ description: "For record: the value this run checked, as the next run should compare it" })),
			summary: opt(str({ description: "For record: what the value means, in a few words" })),
			source: opt(str({ description: "For record: where it was read (a link)" })),
			reason: opt(str({ description: "For failed: why the task could not be done, in a sentence" })),
			keys: opt(arr(str(), { description: "For seen: the items' stable ids or links" })),
			items: opt(
				arr(
					obj({
						key: str({ description: "The item's stable id or link, the same one seen checks" }),
						decision: union([lit("reported"), lit("skipped")]),
						note: opt(str({ description: "A few words on what it was" })),
					}),
					{ description: "For mark: what this run reported or skipped" },
				),
			),
			read_from: opt(arr(str(), { description: "Routine ids whose latest reports each run reads" })),
			after: opt(arr(str(), { description: "Routine ids this one runs after, when one finishes with a report" })),
			hand_to: opt(str({ description: "A bot id its reports go on to; none clears it" })),
			hand_to_group: opt(
				str({ description: "A group chat id (one you are in) its reports are posted in; none clears it" }),
			),
			watch: opt(
				str({
					description:
						"A public web address it watches: each scheduled run wakes you only when it changed (none stops watching)",
				}),
			),
			watch_kind: opt(union([lit("page"), lit("feed"), lit("price")])),
			app: opt(str({ description: "A connected app, by name or id: for events, and for app_event" })),
			app_event: opt(str({ description: "An event id from action events: the routine runs each time it happens" })),
			words: opt(arr(str(), { description: "With app_event: start only when the event mentions one of these" })),
			watch_part: opt(str({ description: "One part of the page to watch: #id, .class or a tag" })),
		}),
		execute: async (given, api) => {
			const args = asStored(given);
			if (args.action === "seen" || args.action === "mark") {
				const run = await context.routineRun?.(String(api.conversationId));
				if (!run) return say(`${args.action} is only for a routine run, and none is running here.`, true);
				if (args.action === "seen") {
					const keys = (args.keys ?? []).slice(0, ITEMS_PER_RUN);
					if (keys.length === 0) return say("seen needs keys: the ids or links of the items this run found.", true);
					const seen = await database.account(accountId, (sql) => itemsSeen(sql, run.routineId, keys));
					return say(
						`${seenText(keys, seen)}
Report only the new ones unless the prompt asks for all; mark what you report or skip.`,
					);
				}
				const items = (args.items ?? []).map((item) => ({
					key: item.key,
					decision: item.decision as ItemDecision,
					...(item.note ? { note: item.note } : {}),
				}));
				if (items.length === 0) return say("mark needs items: {key, decision}.", true);
				const problem = items.map(itemProblem).find(Boolean);
				if (problem) return say(`Not marked: ${problem}.`, true);
				const staged = await database.account(accountId, (sql) =>
					stageItems(sql, accountId, botId, run.requestId, items),
				);
				return staged === undefined
					? say(`A run can mark at most ${ITEMS_PER_RUN} items.`, true)
					: say(`Marked ${items.length}; kept for later runs once this run ends.`);
			}
			if (args.action === "nothing_new" || args.action === "failed") {
				const run = await context.routineRun?.(String(api.conversationId));
				if (!run)
					return say(
						`${args.action} is only for a routine run, and none is running here: answer the owner as usual.`,
						true,
					);
				if (args.action === "failed") {
					const reason = args.reason?.trim();
					if (!reason) return say("failed needs the reason the task could not be done.", true);
					await database.account(accountId, (sql) =>
						setRunVerdict(sql, accountId, botId, run.requestId, { failed: reason }),
					);
					return say(
						"Noted: this run shows as failed, with that reason. Now end with your report: what you tried, what stopped you, and what the owner can do.",
					);
				}
				if (run.test) return say("This is the owner's Test run: they are watching it, so answer with your report.");
				const kept = await database.account(accountId, async (sql) => {
					const unfinished = await unfinishedWork(sql, botId, run.requestId);
					return unfinished ? { unfinished } : setRunVerdict(sql, accountId, botId, run.requestId, { quiet: true });
				});
				if ("unfinished" in kept)
					return say(
						`This run ${kept.unfinished}, so it cannot say that nothing is new. Try again only what surely failed, never what may have gone through. If it still fails, end with a short report: what you did, what you could not, and why.`,
						true,
					);
				if ("failed" in kept) return say("This run already reported a failure, so its report shows: end with it.");
				if (run.lane === "chat") context.quieted?.();
				return say(`${QUIET_TAKEN} End now: reply with exactly PASS.`);
			}
			if (args.action === "events") {
				const app = args.app?.trim();
				if (!app) return say("events needs app: one of your connected apps, by name or id.", true);
				const found = await context.appEvents?.(app);
				if (!found) return say(`${app} is not one of your connected apps.`, true);
				return say(
					found.events.length
						? `${found.name} (${found.appId}) can start a routine on:\n${found.events.map((event) => `- ${event.id}: ${event.name}. ${event.description}`).join("\n")}`
						: `${found.name} has no events a routine can start on.`,
				);
			}
			const appTrigger = async (): Promise<Trigger | string | undefined> => {
				const event = args.app_event?.trim();
				if (!event) return undefined;
				const found = args.app?.trim() ? await context.appEvents?.(args.app.trim()) : undefined;
				if (!found) return "app_event needs app: one of your connected apps, by name or id.";
				if (!found.events.some((one) => one.id === event))
					return `${found.name} has no event ${event}; list them with action events.`;
				const words = (args.words ?? [])
					.map((word) => word.trim().slice(0, 100))
					.filter(Boolean)
					.slice(0, 20);
				return { kind: "composio", appId: found.appId, event, ...(words.length ? { words } : {}) };
			};
			const routines = await database.account(accountId, (sql) => new RoutineStore(sql, accountId, botId).list());
			const all = await database.account(accountId, (sql) => accountRoutines(sql, accountId));
			if (args.action === "list") {
				const lines = await database.account(accountId, async (sql) => {
					const store = new RoutineStore(sql, accountId, botId);
					const described: string[] = [];
					for (const routine of routines)
						described.push(`${describe(routine, all)}\n  (${await store.health(routine.id)})`);
					return described;
				});
				const others = all.filter((routine) => routine.botId !== botId);
				const linkable = others.length
					? `\n\nOther bots' routines you can link to:\n${others.map((routine) => `- ${routine.id} "${routine.name}" (bot ${routine.botId}${routine.active ? "" : ", off"})`).join("\n")}`
					: "";
				const groups = (await database.account(accountId, (sql) => listGroups(sql, accountId))).filter((group) =>
					group.memberIds.includes(botId),
				);
				const postable = groups.length
					? `\n\nGroup chats you are in (hand_to_group):\n${groups.map((group) => `- ${group.id} "${group.name}"`).join("\n")}`
					: "";
				return say((lines.length ? lines.join("\n") : "You have no routines.") + linkable + postable);
			}
			const linksFor = async (routineId: string | undefined, current?: Routine["chain"]) => {
				if (
					args.read_from === undefined &&
					args.after === undefined &&
					args.hand_to === undefined &&
					args.hand_to_group === undefined
				)
					return undefined;
				const cleared = (text: string | undefined) => text === "" || text?.toLowerCase() === "none";
				const hand = args.hand_to?.trim();
				const group = args.hand_to_group?.trim();
				const handTo: RoutineChain["handTo"] =
					hand && !cleared(hand)
						? { botId: hand }
						: group && !cleared(group)
							? { groupId: group }
							: (hand !== undefined && current?.handTo && "botId" in current.handTo) ||
								  (group !== undefined && current?.handTo && "groupId" in current.handTo)
								? undefined
								: current?.handTo;
				let chain: Routine["chain"];
				try {
					chain = cleanChain({
						readFrom: args.read_from ?? current?.readFrom,
						after: args.after ?? current?.after,
						handTo,
					});
				} catch (error) {
					return error instanceof Error ? error.message : String(error);
				}
				const bots = await database.account(accountId, async (sql) =>
					(await sql.query<{ id: string }>("SELECT id FROM bots WHERE account_id = $1", [accountId])).rows.map(
						(row) => row.id,
					),
				);
				const refused = chainRefusal(chain, {
					...(routineId ? { routineId } : {}),
					ownerBotId: botId,
					routines: all,
					bots,
					groups: await database.account(accountId, (sql) => listGroups(sql, accountId)),
				});
				return refused ?? { chain: chain ?? null };
			};
			if (
				(args.action === "create" || args.action === "update" || args.action === "cancel") &&
				(await context.outside())
			)
				return say(
					"Someone else's text (an email, a message, another bot) reached this run, so you cannot schedule, change or cancel routines now. Ask the owner, or do it in a run they start.",
					true,
				);
			if (args.action === "create") {
				if (!args.name?.trim() || !args.prompt?.trim()) return say("A routine needs a name and a prompt.", true);
				if (routines.filter((routine) => routine.madeByBot).length >= MAX_OWN)
					return say(`You already have ${MAX_OWN} routines of your own; cancel one first.`, true);
				const links = await linksFor(undefined);
				if (typeof links === "string") return say(links, true);
				const onEvent = await appTrigger();
				if (typeof onEvent === "string") return say(onEvent, true);
				const unscheduled =
					!args.cron?.trim() && !args.at && (Boolean(links?.chain?.after?.length) || onEvent !== undefined);
				const trigger = unscheduled ? undefined : schedule(args);
				if (typeof trigger === "string") return say(trigger, true);
				const endsAt = endTime(args.ends);
				if (typeof endsAt === "string") return say(endsAt, true);
				const chain = links?.chain ?? undefined;
				const planned = { triggers: [...(trigger ? [trigger] : []), ...(onEvent ? [onEvent] : [])], chain };
				if (
					overWithSchedule({ ...planned, endsAt: endsAt ?? undefined }) &&
					nextRunBefore(planned.triggers, routineNow(), endsAt) === undefined
				)
					return say("Not scheduled: no time of this schedule comes before `ends`.", true);
				const name = args.name;
				const prompt = args.prompt;
				const watched = watchOf(args);
				if (typeof watched === "string") return say(watched, true);
				const routine = await change(
					`Scheduled the routine "${name.trim().slice(0, 120)}"`,
					async (store, sql) => {
						const created = await store.create(
							{
								name,
								prompt,
								triggers: planned.triggers,
								grant: { actions: [], targets: [], limits: {} },
								...(chain ? { chain } : {}),
								...(watched ? { watch: watched } : {}),
								...(endsAt ? { endsAt } : {}),
								...(args.until?.trim() ? { until: args.until } : {}),
							},
							{ madeByBot: true },
						);
						return { value: created, appEvents: await indexRoutine(sql, created, accountId) };
					},
					(created) => ({ routineId: created.id, name: created.name }),
				);
				return say(`Scheduled.\n${describe(routine, all)}`);
			}
			const routine = routines.find((candidate) => candidate.id === args.id);
			if (!routine) return say(`No routine ${args.id ?? ""}. List them first.`, true);
			if (args.action === "record") {
				const value = args.value?.trim();
				if (!value) return say("record needs the value this run checked.", true);
				await database.account(accountId, (sql) =>
					new RoutineStore(sql, accountId, botId).recordCheck(routine.id, {
						value: value.slice(0, 500),
						...(args.summary?.trim() ? { summary: args.summary.trim().slice(0, 500) } : {}),
						...(args.source?.trim() ? { source: args.source.trim().slice(0, 2048) } : {}),
						at: Date.now(),
					}),
				);
				return say(`Saved. The next run of "${routine.name}" compares with ${value.slice(0, 120)}.`);
			}
			if (args.action === "finish") {
				if (!routine.until)
					return say(
						`"${routine.name}" does not run until an outcome; ${routine.madeByBot ? "cancel it" : "ask the owner to turn it off"} instead.`,
						true,
					);
				if (!routine.active) return say(`"${routine.name}" has already ended.`);
				const reached = (args.reached?.trim() || routine.until).slice(0, 240);
				await change(`Finished the routine "${routine.name}": ${reached}`, async (store, sql) => {
					const ended = await store.end(routine.id, `Reached: ${reached}`);
					await store.dropRetries(routine.id);
					return { value: undefined, appEvents: ended ? await indexRoutine(sql, ended, accountId) : false };
				});
				return say(`Finished "${routine.name}". It will not run again.`);
			}
			if (!routine.madeByBot) return say(`"${routine.name}" is the owner's routine; ask them to change it.`, true);
			if (args.action === "cancel") {
				await change(`Cancelled the routine "${routine.name}"`, async (store, sql) => {
					const { rows } = await sql.query(
						"SELECT 1 FROM routine_triggers WHERE routine_id = $1 AND kind = 'composio'",
						[routine.id],
					);
					await store.delete(routine.id);
					return { value: undefined, appEvents: rows.length > 0 };
				});
				return say(`Cancelled "${routine.name}".`);
			}
			const patch: Partial<RoutineInput> = {};
			if (args.name?.trim()) patch.name = args.name.trim().slice(0, 120);
			if (args.prompt?.trim()) patch.prompt = args.prompt.slice(0, 20_000);
			if (args.active !== undefined) patch.active = args.active;
			const endsAt = endTime(args.ends);
			if (typeof endsAt === "string") return say(endsAt, true);
			if (endsAt !== undefined) patch.endsAt = endsAt;
			if (args.until !== undefined) patch.until = args.until.trim() || null;
			const links = await linksFor(routine.id, routine.chain);
			if (typeof links === "string") return say(links, true);
			if (links) patch.chain = links.chain;
			const watched = watchOf(args, routine.watch);
			if (typeof watched === "string") return say(watched, true);
			if (watched !== undefined) patch.watch = watched;
			if (args.cron?.trim() || args.at || args.timeZone) {
				const current = routine.triggers.find((trigger) => trigger.kind === "schedule");
				const trigger = schedule({
					cron: args.cron ?? (args.at ? undefined : current?.cron),
					at: args.at,
					timeZone: args.timeZone ?? current?.timeZone,
				});
				if (typeof trigger === "string") return say(trigger, true);
				patch.triggers = [trigger, ...routine.triggers.filter((one) => one.kind !== "schedule")];
			}
			const clearsEvent = args.app_event?.trim().toLowerCase() === "none";
			const onEvent = clearsEvent ? undefined : await appTrigger();
			if (typeof onEvent === "string") return say(onEvent, true);
			if (onEvent || clearsEvent)
				patch.triggers = [
					...(patch.triggers ?? routine.triggers).filter((one) => one.kind !== "composio"),
					...(onEvent ? [onEvent] : []),
				];
			if (
				clearsEvent &&
				patch.triggers?.length === 0 &&
				!("chain" in patch ? patch.chain : routine.chain)?.after?.length
			)
				return say("That would leave the routine nothing to start it: give it a schedule, or cancel it.", true);
			const updated = await change(`Changed the routine "${patch.name ?? routine.name}"`, async (store, sql) => {
				const saved = await store.update(routine.id, patch);
				return { value: saved, appEvents: await indexRoutine(sql, saved, accountId) };
			});
			return say(`Updated.\n${describe(updated, all)}`);
		},
	}) as ToolRegistration;
}
