import { defineTool, type ToolRegistration } from "@knightcode/durable";
import { int, map, obj, oneOf, opt, str, unknown } from "@knightcode/schema";
import { toldFailure } from "../connectors/index.ts";
import { fitsFenced, RESULT_ROOM } from "../web/output-size.ts";
import { ownWords } from "../web/own-words.ts";
import type { NudgeEngine } from "./engine.ts";
import { bounded } from "./sources.ts";

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });
const json = (value: unknown) => text(JSON.stringify(value));
const failed = (error: unknown) => ({ ...text(toldFailure("a preparation tool", error)), isError: true });

type Read = Awaited<ReturnType<NudgeEngine["read"]>>;

function shownRead(read: Read): string {
	const fitted = (budget: number): string => {
		const each = Math.floor(budget / Math.max(1, read.records.length));
		const shown = JSON.stringify({
			...read,
			records: read.records.map((record) => ({ ...record, data: bounded(record.data, each) })),
		});
		if (fitsFenced(shown)) return shown;
		if (budget >= 1_000) return fitted(budget / 2);
		return JSON.stringify({
			...read,
			records: read.records.map(({ id }) => ({ id })),
			shortened: "Too long to show: only the records' ids are here. Read them with {sourceId, ids}, a few at a time.",
		});
	};
	return fitted(RESULT_ROOM.bytes);
}

export interface ObserverToolDeps {
	engine: NudgeEngine;
	check(): Promise<{ id: string; policy: string } | undefined>;
	startTask(key: string, brief: string): Promise<"started" | "exists" | "quiet" | "unauthorized">;
}

export function observerTools(deps: ObserverToolDeps): ToolRegistration[] {
	const inCheck = async (work: (check: { id: string; policy: string }) => Promise<string>) => {
		const check = await deps.check();
		if (!check) return ownWords("No preparation check is running.");
		try {
			return text(await work(check));
		} catch (error) {
			return failed(error);
		}
	};
	return [
		defineTool({
			name: "read_source",
			description:
				"Read one of your sources, read-only. input is {sourceId} for the next page of recent records, {sourceId,ids} for exact records, or for a source with tools:true {sourceId,query} to find its read tools and then {sourceId,tool,args} to run one.",
			parameters: obj({ input: map(unknown()) }),
			execute: (args, _api, context) =>
				inCheck(async (check) =>
					shownRead(
						await deps.engine.read(check.id, args.input, context.abortSignal ?? new AbortController().signal, {
							expectedPolicy: check.policy,
						}),
					),
				),
		}) as ToolRegistration,
		defineTool({
			name: "proactive_issue",
			description:
				"Save, resolve, list or read prepared work. input.action save takes matterKey, primary {sourceId,id}, category, title, summary (the nudge, in the language of ownerWrites; with firstNudge given, it also says once that you will keep flagging things like this and the owner can stop you), benefit, delayCost, draft (the complete result), unknowns[], sources [{sourceId,id,version}], impact low|medium|high, delivery private|offer, evidence strong|uncertain, deadline (ISO or null), nextCheck (ISO or null), materialChange none|deadline_advanced|condition_changed|new_option. resolve takes id and sources; read takes id; list takes nothing.",
			parameters: obj({ input: map(unknown()) }),
			execute: (args, _api, context) =>
				inCheck(async (check) =>
					JSON.stringify(
						await deps.engine.save(
							check.id,
							args.input,
							check.policy,
							context.abortSignal ?? new AbortController().signal,
						),
					),
				),
		}) as ToolRegistration,
		defineTool({
			name: "start_task",
			description:
				"Start separate work in your chat with your normal tools, only for work notificationRule explicitly asks for (an outside action, question, approval, sign-in or long wait). Without such a rule, save the matter instead: the owner asks for any step. key is stable per source record and change: the same key never starts it twice. brief holds the checked facts and prepared work. Every outward step of it waits for the owner's approval.",
			parameters: obj({ key: str({ minLength: 1, maxLength: 200 }), brief: str({ minLength: 1, maxLength: 8000 }) }),
			execute: async (args) => {
				if (!(await deps.check())) return ownWords("No preparation check is running.");
				const started = await deps.startTask(args.key, args.brief);
				return text(
					started === "started"
						? "Started in the chat."
						: started === "exists"
							? "A task with this key already exists."
							: started === "unauthorized"
								? "Not started: no notification rule asks for this work. Save it as a matter; the owner decides."
								: "Quiet hours: save the work as a matter now; start the task after they end.",
				);
			},
		}) as ToolRegistration,
	];
}

function watchRuleTool(
	rule: NonNullable<PreparedToolDeps["watchRule"]>,
	ownerStarted: () => Promise<boolean>,
): ToolRegistration {
	return defineTool({
		name: "watch_rule",
		description:
			"The owner's standing instruction for what you watch for on your own and what you do when it happens (their notification rule). read shows it. add appends one line in the owner's words, only after they said yes to it in their own message; remove drops the lines holding text, when they ask you to stop something. Every outward step it leads to still follows their approval settings.",
		deferred: true,
		parameters: obj({
			action: oneOf(["read", "add", "remove"] as const),
			text: opt(str({ minLength: 3, maxLength: 500 })),
		}),
		execute: async (args) => {
			try {
				const current = await rule.read();
				if (args.action === "read") return text(current.trim() || "No standing instruction yet.");
				if (!args.text) return ownWords(`${args.action} needs text.`);
				if (!(await ownerStarted()))
					return ownWords("Only a run started by the owner's own message, before any outside text, can change it.");
				const next = changeRule(current, args.action, args.text);
				if (next === undefined) return ownWords("The instruction would be too long: remove a line first.");
				if (next === current.trim()) return text(args.action === "add" ? "Already there." : "No line holds that text.");
				await rule.write(next);
				return text(`Saved. The standing instruction is now:\n${next || "(empty)"}`);
			} catch (error) {
				return failed(error);
			}
		},
	}) as ToolRegistration;
}

export interface PreparedToolDeps {
	engine: NudgeEngine;
	ownerStarted(): Promise<boolean>;
	watchRule?: { read(): Promise<string>; write(rule: string): Promise<void> };
}

const RULE_MAX = 2000;

export function changeRule(rule: string, action: "add" | "remove", line: string): string | undefined {
	const lines = rule
		.split("\n")
		.map((item) => item.trim())
		.filter(Boolean);
	const wanted = line.trim().replace(/\s+/g, " ");
	if (action === "remove") {
		const needle = wanted.toLowerCase();
		return lines.filter((item) => !item.toLowerCase().includes(needle)).join("\n");
	}
	if (lines.some((item) => item.toLowerCase() === wanted.toLowerCase())) return lines.join("\n");
	const next = [...lines, wanted].join("\n");
	return next.length > RULE_MAX ? undefined : next;
}

export function preparedTools(deps: PreparedToolDeps): ToolRegistration[] {
	return [
		defineTool({
			name: "prepared_list",
			description:
				"Work you prepared on your own (nudges): with no arguments the open matters, with id one matter's full draft and what still needs checking, with query matters by title. Use it when the owner answers a nudge.",
			deferred: true,
			parameters: obj({ id: opt(str({ maxLength: 100 })), query: opt(str({ maxLength: 200 })) }),
			execute: async (args) => {
				try {
					return json(await deps.engine.prepared(args));
				} catch (error) {
					return failed(error);
				}
			},
		}) as ToolRegistration,
		defineTool({
			name: "prepared_update",
			description:
				"The owner's answer to prepared work, only when their own words ask: snooze (minutes, 15 to 10080), handled (they did it), dismiss (not interested), useful or not_useful (feedback, the matter stays). To send or do the prepared work, do it with your normal tools instead.",
			deferred: true,
			parameters: obj({
				id: str({ minLength: 1, maxLength: 100 }),
				action: oneOf(["snooze", "handled", "dismiss", "useful", "not_useful"] as const),
				minutes: opt(int({ minimum: 15, maximum: 10_080 })),
			}),
			execute: async (args) => {
				if (!(await deps.ownerStarted()))
					return ownWords("Only a run started by the owner's own message can change prepared work.");
				try {
					if (args.action === "snooze") {
						if (args.minutes === undefined) return ownWords("snooze needs minutes.");
						return json(await deps.engine.control(args.id, { action: "snooze", minutes: args.minutes }));
					}
					return json(await deps.engine.control(args.id, { action: args.action }));
				} catch (error) {
					return failed(error);
				}
			},
		}) as ToolRegistration,
		...(deps.watchRule ? [watchRuleTool(deps.watchRule, deps.ownerStarted)] : []),
	];
}
