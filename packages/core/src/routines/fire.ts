import { isReminder, type Routine, type Run, type RunStatus, type Trigger } from "@heygofer/protocol";
import type { Sql } from "@heygofer/ports";
import { digestOf } from "../approvals/approvals.ts";
import type { OutsideSource } from "../approvals/provenance.ts";
import { meta, setMeta } from "../bots/bots.ts";
import { ROUTINE_NOTE } from "../threads/live-view.ts";
import { githubTitle, ROUTINE_RUN_ENTRY, type RoutineRunData, slackTitle } from "../threads/routine-runs.ts";
import { appEventMatches } from "./app-events.ts";
import { emailMatches } from "./email-trigger.ts";
import { githubMatches } from "./github.ts";
import { slackMatches } from "./slack-trigger.ts";
import { END_DATE_PASSED, nextRunBefore, nextScheduledAt, type RoutineRun } from "./store.ts";
import { asOutsideText, type TriggerEvent, type TriggerMatch } from "./triggers.ts";
import { webhookMatches } from "./webhook.ts";

export const LATE_MS = 2 * 60_000;
export const HELD_BOT_POSTS = 20;
export const ROUTINE_RETRY_MS = [60_000, 5 * 60_000];
export const ROUTINE_MAX_FAILURES = ROUTINE_RETRY_MS.length + 1;
export const TRIGGERS_PER_MINUTE = 30;

export function mayRetry(routine: Pick<Routine, "active" | "ended" | "triggers">, now: number): boolean {
	if (routine.active || routine.ended === END_DATE_PASSED) return true;
	return (
		routine.ended === undefined && isReminder(routine.triggers) && nextScheduledAt(routine.triggers, now) === undefined
	);
}

export interface RoutineRunSpec {
	firedAt: number;
	title: string;
	startedBy: RoutineRun["startedBy"];
	lateMs: number;
	event?: TriggerEvent;
	test?: boolean;
	after?: { name: string; hops: number; runId?: string };
	watched?: { title: string; change: string; url: string };
	retryOf?: string;
	waits?: number;
}

const MATCHERS: { [K in Trigger["kind"]]?: TriggerMatch<K> } = {
	webhook: webhookMatches,
	email: emailMatches,
	slack: slackMatches,
	github: githubMatches,
	composio: appEventMatches,
};

export function routineMatches(routine: Routine, event: TriggerEvent): boolean {
	return routine.triggers.some((trigger) => {
		const match = MATCHERS[trigger.kind] as TriggerMatch<typeof trigger.kind> | undefined;
		return (
			trigger.kind === event.kind && match !== undefined && match(trigger as never, event) && mentions(trigger, event)
		);
	});
}

export function mentions(trigger: Routine["triggers"][number], event: Pick<TriggerEvent, "title" | "text">): boolean {
	const words =
		"words" in trigger ? (trigger.words ?? []).map((word) => word.trim().toLowerCase()).filter(Boolean) : [];
	if (words.length === 0) return true;
	const body = event.text
		.split("\n")
		.filter((line) => !/^~~~( outside text from .*)?$/.test(line))
		.join("\n");
	const text = `${event.title}\n${body}`.toLowerCase();
	return words.some((word) => text.includes(word));
}

export const startedByOf = (event: TriggerEvent): RoutineRun["startedBy"] =>
	event.kind === "email"
		? "email"
		: event.kind === "webhook"
			? "webhook"
			: event.kind === "slack"
				? "channel"
				: "routine";

export const outsideSourceOf = (event: TriggerEvent): OutsideSource =>
	event.kind === "email" ? "email" : event.kind === "slack" ? "channel" : "webhook";

const heldPostsKey = (routine: Routine) => `bot_posts:${routine.id}`;
const heldPosts = async (sql: Sql, routine: Routine) =>
	JSON.parse((await meta(sql, routine.botId, heldPostsKey(routine))) || "[]") as { post: string; delivery?: string }[];

export const holdsPost = (routine: Routine, { fields }: TriggerEvent): boolean =>
	fields.fromBot === "1" &&
	routine.triggers.find((trigger): trigger is Extract<Trigger, { kind: "slack" }> => trigger.kind === "slack")?.bots ===
		"include";

export async function holdPost(sql: Sql, accountId: string, routine: Routine, { fields }: TriggerEvent): Promise<void> {
	const { author, text, files, delivery } = fields;
	const before = await heldPosts(sql, routine);
	if (delivery && before.some((one) => one.delivery === delivery)) return;
	const post = `${author}: ${[text?.slice(0, 600), files && `(files: ${files})`].filter(Boolean).join(" ")}`;
	const held = [...before, { post, delivery }].slice(-HELD_BOT_POSTS);
	await setMeta(sql, accountId, routine.botId, heldPostsKey(routine), JSON.stringify(held));
}

export async function withHeldPosts(
	sql: Sql,
	accountId: string,
	routine: Routine,
	event: TriggerEvent,
): Promise<TriggerEvent> {
	const held = event.kind === "slack" && event.fields.fromBot !== "1" ? await heldPosts(sql, routine) : [];
	if (!held.length) return event;
	await setMeta(sql, accountId, routine.botId, heldPostsKey(routine), "");
	return {
		...event,
		text: `${event.text}\n\nPosts by other bots since the last message:\n${asOutsideText("other bots in the channel", held.map(({ post }) => `- ${post}`).join("\n"))}`,
	};
}

export async function routineInput(
	routine: Routine,
	run: RoutineRunSpec,
	attempt = 0,
	reads = "",
): Promise<{
	requestId: string;
	content: string;
	ownerRequest: string;
	entry: { kind: typeof ROUTINE_RUN_ENTRY; data: RoutineRunData };
}> {
	const digest = run.event?.fields.delivery
		? await digestOf({
				tool: "event",
				title: run.event.routeKey,
				target: "delivery",
				args: { delivery: run.event.fields.delivery },
			})
		: run.event || run.test
			? crypto.randomUUID()
			: run.after
				? `after-${run.after.runId ?? run.firedAt}`
				: `at-${routine.nextRunAt ?? run.firedAt}`;
	const late =
		run.lateMs > LATE_MS
			? `\n(This scheduled run is ${Math.round(run.lateMs / 60_000)} minutes late; earlier firings were missed and are covered by this one run.)`
			: "";
	const name = `\n\n${ROUTINE_NOTE}run, for its row in the chat: before anything else, call set_status with what this run does in two to five words, naming what it is about, such as "Reviewing PR #13" or "Triaging Ada's invoice email".)`;
	const tell = routine.tellOnly
		? `\n\n${ROUTINE_NOTE}only tells the owner what it found: report it, and change, send or delete nothing. Any action you try asks the owner first.)`
		: "";
	const report = `\n\n${ROUTINE_NOTE}speaks to the owner through your reply, which reaches them by itself. When the prompt says to message, tell, notify or alert them, say it in your reply; send email or use another app only when the prompt names it.)`;
	const until = routine.until
		? `\n\n${ROUTINE_NOTE}runs until: ${routine.until}. Once that is reached, end it with my_routines, action finish, id ${routine.id}, saying what was reached. Until then, do only this run's part.)`
		: "";
	const check = routine.lastCheck;
	const recurring = routine.triggers.some((trigger) => trigger.kind !== "schedule" || Boolean(trigger.cron));
	const checked = check
		? `\n\n${ROUTINE_NOTE}saved its last check, ${new Date(check.at).toISOString().slice(0, 16).replace("T", " ")} UTC: ${check.value}${check.summary ? ` (${check.summary})` : ""}${check.source ? `, from ${check.source}` : ""}. Compare with it. When this run checks it again, save the new value with my_routines, action record, id ${routine.id}.)`
		: recurring
			? `\n\n${ROUTINE_NOTE}saves what it checks: when this run checks a value that a later run should compare with (a price, a count, a status), save it with my_routines, action record, id ${routine.id}.)`
			: "";
	const items = recurring
		? `

${ROUTINE_NOTE}remembers items: when a run goes through a list (emails, posts, listings, pull requests), call my_routines action seen with their ids or links before reporting, report only the ones an earlier run did not, and mark what you reported or skipped with action mark.)`
		: "";
	const last =
		!run.test &&
		!run.event &&
		!run.after &&
		(attempt === 0 || routine.nextRunAt === undefined) &&
		routine.endsAt !== undefined &&
		routine.triggers.length > 0 &&
		routine.triggers.every((trigger) => trigger.kind === "schedule") &&
		nextRunBefore(routine.triggers, routine.nextRunAt ?? run.firedAt, routine.endsAt) === undefined
			? `\n\n${ROUTINE_NOTE}is on its last run: its end date comes before the next one, so it turns itself off after this run. Say so at the end of your report.)`
			: "";
	const unattended = run.test
		? ""
		: `\n\n${ROUTINE_NOTE}runs with nobody watching: do not stop to ask. Where something is unclear, make the most reasonable choice, say what you assumed, and keep going; the owner's approval rules still ask them on a card where their settings say so. If a part cannot be done, finish the rest and say what you left out and why. End with a report that stands on its own: the result, then anything you could not confirm, then what you changed, with links. Before you finish, read your last paragraph: if it promises work you have not done, do it now. When the run finds nothing the owner needs to hear (an event that changes nothing, a check that finds everything as before, or a check whose prompt says when to report, such as "if it drops under $100, tell me", and that condition does not hold) and changed nothing, call my_routines with action nothing_new (find it with tool_search), or reply with exactly PASS: nothing is shown or sent. When the task cannot be done at all, call my_routines with action failed and the reason, then give your report.)`;
	const watched = run.watched
		? `\n\nThis run's watch saw a change:\n${asOutsideText(run.watched.url, run.watched.change)}\nIf the change does not matter for these instructions, say so in one short line.`
		: "";
	const firstRun = run.retryOf?.replace(/:retry\d+-\d+$/, "") || `routine:${routine.id}:${digest}`;
	const requestId = `${firstRun}${attempt ? `:retry${attempt}-${run.firedAt}` : ""}`;
	return {
		requestId,
		content: `Routine "${routine.name}" is running now: ${routine.prompt}${late}${run.event ? `\n\n${run.event.text}` : ""}${watched}${reads ? `\n\n${reads}` : ""}${name}${tell}${report}${until}${checked}${items}${last}${unattended}`,
		ownerRequest: `Routine "${routine.name}": ${routine.prompt}`.slice(0, 4000),
		entry: { kind: ROUTINE_RUN_ENTRY, data: routineRunData(routine, run, requestId) },
	};
}

const FENCE = /^~~~ outside text from .+? \((?:data|data to work on)[^)]*\)$/;

export function routineRunData(
	routine: Pick<Routine, "id" | "name" | "prompt" | "triggers">,
	run: RoutineRunSpec,
	requestId: string,
): RoutineRunData {
	const shown = { routineId: routine.id, requestId, name: routine.name, prompt: routine.prompt };
	const event = run.event;
	if (run.test) return { ...shown, source: "test", title: "Test run" };
	if (run.after) return { ...shown, source: "schedule", title: `Ran after "${run.after.name}"` };
	if (run.watched) {
		const change = run.watched.change.trim();
		return { ...shown, source: "schedule", title: run.watched.title, ...(change ? { event: change } : {}) };
	}
	if (!event)
		return isReminder(routine.triggers)
			? { ...shown, source: "reminder", title: "Reminder" }
			: {
					...shown,
					source: "schedule",
					title:
						run.lateMs > LATE_MS
							? `Ran on its schedule, ${Math.round(run.lateMs / 60_000)} min late`
							: "Ran on its schedule",
				};
	const eventText = event.text
		.split("\n")
		.filter((line) => !FENCE.test(line) && line !== "~~~")
		.join("\n")
		.trim();
	const withEvent = { ...shown, ...(eventText ? { event: eventText } : {}) };
	const fields = event.fields;
	switch (event.kind) {
		case "email":
			return { ...withEvent, source: "email", title: `Received an email from ${fields.from ?? "someone"}` };
		case "webhook":
			return {
				...withEvent,
				source: "webhook",
				title: fields.type ? `Received a webhook: ${fields.type}` : "Received a webhook",
			};
		case "slack":
			return { ...withEvent, source: "slack", title: slackTitle(event.text.split("\n")[1] ?? "") };
		case "github": {
			const number = /#(\d+)/.exec(event.title)?.[1];
			const repo = / in (\S+)$/.exec(event.title)?.[1] ?? event.routeKey;
			return {
				...withEvent,
				source: "github",
				title: githubTitle(fields.event ?? "event", repo, number ? Number(number) : undefined),
			};
		}
		default: {
			const appId = event.routeKey.split(":")[1];
			return { ...withEvent, source: "app", title: event.title, ...(appId ? { appId } : {}) };
		}
	}
}

export function clientRuns(botId: string, runs: RoutineRun[], open: ReadonlyMap<string, "queued" | "running">): Run[] {
	return [...runs]
		.sort((a, b) => b.firedAt - a.firedAt)
		.map((run) => ({
			id: run.id,
			botId,
			routineId: run.routineId,
			title: run.title,
			startedBy: run.startedBy,
			status: (run.stopped
				? "stopped"
				: run.failed
					? "failed"
					: (run.endedAt === undefined && run.requestId !== undefined && open.get(run.requestId)) ||
						"succeeded") as RunStatus,
			startedAt: run.firedAt,
			...(run.failReason ? { summary: run.failReason } : {}),
			...(run.endedAt !== undefined ? { endedAt: run.endedAt } : {}),
			...(run.lateMs > LATE_MS ? { late: true } : {}),
		}));
}
