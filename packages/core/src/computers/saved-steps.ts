import { defineTool, type ToolRegistration } from "@knightcode/durable";
import { map, num, obj, opt, str } from "@knightcode/schema";
import { END_TURN } from "../actions/action-tools.ts";
import { brief, ownWords, splitOwnWords, withOwnWords } from "../web/own-words.ts";
import type { Sql } from "@heygofer/ports";
import type { SavedSteps as SavedStepsView } from "@heygofer/protocol";
import { meta, setMeta } from "../bots/bots.ts";

export type StepTarget = { role: string; name: string };

export type SavedStep =
	| { kind: "open"; url: string }
	| { kind: "back" }
	| {
			kind: "act";
			do: string;
			target: StepTarget | "page" | "dialog";
			text?: string;
			to?: StepTarget;
			vaultItem?: string;
			field?: string;
			secret?: true;
	  }
	| { kind: "wait"; text?: string; url?: string };

export interface SavedSteps {
	id: string;
	label: string;
	description?: string;
	site?: string;
	steps: SavedStep[];
	placeholders: string[];
	savedAt: number;
	replays: number;
	lastReplayAt?: number;
	lastOutcome?: { ok: true } | { ok: false; step: number; reason: string };
}

export const SAVED_STEPS_MAX = 50;
export const SAVED_STEP_COUNT_MAX = 80;
const LABEL_MAX = 80;

const ELEMENT = /^\s*(?:\+\s+)?\s*\[(\d+)\]\s+(\S+)(?:\s+"([^"]*)")?/;
const SECRET_FIELD = /pass(?:word|code|phrase)?|\bpin\b|one.?time|otp|verification|security code|cvc|cvv|card number/i;

export function elementsOf(view: string): Map<string, StepTarget> {
	const found = new Map<string, StepTarget>();
	for (const line of view.split("\n")) {
		if (/^\s*-\s+\[/.test(line)) continue;
		const match = ELEMENT.exec(line);
		if (match) found.set(match[1]!, { role: match[2]!, name: match[3] ?? "" });
	}
	return found;
}

const isWholePage = (text: string) => /^Elements:\s*$/m.test(text);

const textOf = (result: { output?: { type: string; text?: string }[] }) =>
	(result.output ?? []).flatMap((part) => (part.type === "text" && part.text ? [part.text] : [])).join("\n");

export class StepRecorder {
	#refs = new Map<string, StepTarget>();
	#steps: SavedStep[] = [];

	steps(): SavedStep[] {
		return [...this.#steps];
	}

	clear(): void {
		this.#refs.clear();
		this.#steps = [];
	}

	see(text: string): void {
		if (isWholePage(text)) this.#refs.clear();
		for (const [ref, target] of elementsOf(text)) this.#refs.set(ref, target);
	}

	record(
		tool: string,
		args: Record<string, unknown>,
		result: { output?: { type: string; text?: string }[]; isError?: boolean },
	): void {
		const text = textOf(result);
		if (!result.isError) {
			const steps =
				tool === "browser_navigate"
					? [String(args.url) === "back" ? { kind: "back" as const } : { kind: "open" as const, url: String(args.url) }]
					: tool === "browser_act"
						? [this.#act(args)]
						: tool === "browser_steps" && Array.isArray(args.steps)
							? (args.steps as Record<string, unknown>[]).map((step) => this.#act(step))
							: tool === "browser_page" && args.action === "wait"
								? [
										{
											kind: "wait" as const,
											...(args.text ? { text: String(args.text) } : {}),
											...(args.url ? { url: String(args.url) } : {}),
										},
									]
								: tool === "browser_page" && args.action === "new_tab" && args.url
									? [{ kind: "open" as const, url: String(args.url) }]
									: [];
			for (const step of steps) if (step && this.#steps.length < SAVED_STEP_COUNT_MAX) this.#steps.push(step);
		}
		this.see(text);
	}

	#act(args: Record<string, unknown>): SavedStep | undefined {
		const ref = String(args.ref ?? "");
		const doing = String(args.do ?? "");
		const target = ref === "page" || ref === "dialog" ? ref : this.#refs.get(ref);
		if (!target || !doing) return undefined;
		const to = args.to === undefined ? undefined : this.#refs.get(String(args.to));
		const text = args.text === undefined ? undefined : String(args.text);
		const secret =
			text !== undefined && doing === "type" && typeof target === "object" && SECRET_FIELD.test(target.name);
		return {
			kind: "act",
			do: doing,
			target,
			...(secret ? { secret: true as const } : text !== undefined ? { text } : {}),
			...(to ? { to } : {}),
			...(args.vaultItem ? { vaultItem: String(args.vaultItem) } : {}),
			...(args.field ? { field: String(args.field) } : {}),
		};
	}
}

const placeholderName = (name: string) =>
	name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "_")
		.replace(/^_|_$/g, "")
		.slice(0, 30) || "value";

export function placeholdersOf(steps: readonly SavedStep[]): string[] {
	const names = new Set<string>();
	for (const step of steps)
		if (step.kind === "act" && step.text)
			for (const match of step.text.matchAll(/\{\{(\w+)\}\}/g)) names.add(match[1]!);
	return [...names];
}

export function stepLine(step: SavedStep): string {
	const named = (target: StepTarget | "page" | "dialog") =>
		typeof target === "string" ? `the ${target}` : `${target.role}${target.name ? ` "${target.name}"` : ""}`;
	switch (step.kind) {
		case "open":
			return `open ${step.url}`;
		case "back":
			return "go back";
		case "wait":
			return `wait for ${step.text ? `"${step.text}"` : (step.url ?? "the page")}`;
		case "act": {
			const what = step.vaultItem
				? ` (${step.field ?? "value"} from the vault)`
				: step.secret
					? " (a secret, filled from the vault)"
					: step.text
						? ` "${step.text}"`
						: "";
			return `${step.do.replace("_", " ")} ${named(step.target)}${step.to ? ` onto ${named(step.to)}` : ""}${what}`;
		}
	}
}

export function newSavedSteps(
	label: string,
	steps: readonly SavedStep[],
	{
		description,
		inputs,
		now = Date.now(),
	}: { description?: string; inputs?: Record<string, string>; now?: number } = {},
): SavedSteps | { error: string } {
	const name = label.replace(/\s+/g, " ").trim().slice(0, LABEL_MAX);
	if (!name) return { error: "Give the steps a label." };
	if (steps.length === 0)
		return { error: "No browser steps were taken in this task yet: do the task in your browser first, then save it." };
	const swapped = steps.map((step) => {
		if (step.kind !== "act" || step.text === undefined) return step;
		let text = step.text;
		for (const [typed, placeholder] of Object.entries(inputs ?? {}))
			if (typed && text.includes(typed)) text = text.replaceAll(typed, `{{${placeholderName(placeholder)}}}`);
		return { ...step, text };
	});
	const first = swapped.find((step) => step.kind === "open");
	let site: string | undefined;
	try {
		site = first ? new URL(first.url).host : undefined;
	} catch {}
	return {
		id: crypto.randomUUID(),
		label: name,
		...(description?.trim() ? { description: description.trim().slice(0, 200) } : {}),
		...(site ? { site } : {}),
		steps: swapped,
		placeholders: placeholdersOf(swapped),
		savedAt: now,
		replays: 0,
	};
}

export function findSaved(list: readonly SavedSteps[], label: string): SavedSteps | undefined {
	const wanted = label.trim().toLowerCase();
	return (
		list.find((saved) => saved.label.toLowerCase() === wanted) ??
		list.find(
			(saved) =>
				saved.label.toLowerCase().includes(wanted) || (wanted.length > 3 && wanted.includes(saved.label.toLowerCase())),
		)
	);
}

export type ReplayTools = Partial<
	Record<"browser_navigate" | "browser_snapshot" | "browser_act" | "browser_page", ToolRegistration>
>;

type ToolResult = {
	output?: { type: string; text?: string }[];
	isError?: boolean;
	control?: unknown;
	details?: unknown;
};

export type ReplayOutcome =
	| { ok: true; ran: number; page: string }
	| { ok: false; paused: true; ran: number; step: number; ref: string; page: string }
	| { ok: false; ran: number; step: number; reason: string; page: string; refused?: string; waits?: ToolResult };

function refFor(refs: Map<string, StepTarget>, target: StepTarget): string | undefined {
	const all = [...refs.entries()].reverse();
	return (
		all.find(([, seen]) => seen.role === target.role && seen.name === target.name)?.[0] ??
		(target.name ? all.find(([, seen]) => seen.name === target.name)?.[0] : undefined)
	);
}

export async function replaySteps(
	saved: SavedSteps,
	values: Record<string, string>,
	tools: ReplayTools,
	from = 1,
): Promise<ReplayOutcome> {
	const first = Math.max(0, Math.min(saved.steps.length, Math.floor(from) - 1));
	const refs = new Map<string, StepTarget>();
	let page = "";
	const see = (text: string) => {
		if (isWholePage(text)) refs.clear();
		for (const [ref, target] of elementsOf(text)) refs.set(ref, target);
		if (/^URL: /m.test(text)) page = text;
	};
	const call = async (name: keyof ReplayTools, args: Record<string, unknown>): Promise<ToolResult> => {
		const tool = tools[name];
		if (!tool) return { isError: true, output: [{ type: "text", text: `${name} is not available now.` }] };
		return (
			(await (tool.execute as (args: unknown, ...rest: unknown[]) => Promise<ToolResult>)(
				args,
				undefined,
				undefined,
			)) ?? {}
		);
	};
	const fill = (text: string) => text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => values[name] ?? "");
	for (const [index, step] of saved.steps.entries()) {
		if (index < first) continue;
		const stopped = (reason: string, by: { refused?: string; waits?: ToolResult } = {}): ReplayOutcome => ({
			ok: false,
			ran: index - first,
			step: index + 1,
			reason,
			page,
			...by,
		});
		let result: ToolResult;
		if (step.kind === "open") result = await call("browser_navigate", { url: step.url });
		else if (step.kind === "back") result = await call("browser_navigate", { url: "back" });
		else if (step.kind === "wait")
			result = await call("browser_page", {
				action: "wait",
				...(step.text ? { text: step.text } : {}),
				...(step.url ? { url: step.url } : {}),
			});
		else {
			const find = async (target: StepTarget) => {
				let ref = refFor(refs, target);
				if (!ref) {
					see(textOf(await call("browser_snapshot", {})));
					ref = refFor(refs, target);
				}
				return ref;
			};
			const ref = typeof step.target === "string" ? step.target : await find(step.target);
			if (!ref) return stopped(`${stepLine(step)}: that element is not on the page now.`);
			if (step.secret) return { ok: false, paused: true, ran: index - first, step: index + 1, ref, page };
			const to = step.to ? await find(step.to) : undefined;
			if (step.to && !to) return stopped(`${stepLine(step)}: where it goes is not on the page now.`);
			result = await call("browser_act", {
				ref,
				do: step.do,
				...(step.text !== undefined ? { text: fill(step.text) } : {}),
				...(to ? { to } : {}),
				...(step.vaultItem ? { vaultItem: step.vaultItem } : {}),
				...(step.field ? { field: step.field } : {}),
			});
		}
		if (result.control === END_TURN) return stopped("this step waits for the owner.", { waits: result });
		const text = textOf(result);
		if (result.isError) {
			see(text);
			const { before, outside, after } = splitOwnWords(result);
			const refused = [before, after].filter(Boolean).join("\n");
			const why = [before, textOf({ output: outside })].map((said) => said.split("\n")[0]!.slice(0, 300));
			return stopped(`${stepLine(step)}: ${why.filter(Boolean).join(" ") || "it failed."}`, refused ? { refused } : {});
		}
		see(text);
	}
	return { ok: true, ran: saved.steps.length - first, page };
}

export interface SavedStepsStore {
	list(): Promise<SavedSteps[]>;
	save(saved: SavedSteps): Promise<{ replaced: boolean } | { error: string }>;
	forget(id: string): Promise<boolean>;
	replayed(id: string, outcome: SavedSteps["lastOutcome"], at: number): Promise<void>;
}

export const SAVED_STEPS_DESCRIPTION =
	'Browser tasks you saved as steps, replayed in one call without working each step out again. action "save" keeps the browser steps you took in this task under a label (do it once a task the owner will want again worked; inputs turns text you typed into a placeholder a replay fills, {"Paris": "city"}; passwords are never kept); "replay" runs saved steps by label (values fills placeholders; from starts at a later step), pauses where a secret is typed so you fill it from the vault, and stops where the page no longer matches, so you carry on by hand; "list" shows them; "forget" removes one.';

export function savedStepsTool(
	store: SavedStepsStore,
	recorder: () => StepRecorder,
	tools: () => ReplayTools,
	onSaved?: (saved: SavedSteps, replaced: boolean) => Promise<void>,
): ToolRegistration {
	const say = (text: string) => ({ output: [{ type: "text" as const, text }] });
	return defineTool({
		name: "saved_steps",
		description: SAVED_STEPS_DESCRIPTION,
		deferred: true,
		parameters: obj({
			action: str({ description: "save, replay, list or forget" }),
			label: opt(str({ description: "save/replay/forget: the steps' label, a few words" })),
			description: opt(str({ description: "save: what the steps do, in a line" })),
			inputs: opt(map(str(), { description: "save: typed text to a placeholder name" })),
			values: opt(map(str(), { description: "replay: placeholder name to the text to type" })),
			from: opt(num({ description: "replay: the step to start at (after you filled a secret by hand)" })),
		}),
		execute: async ({ action, label, description, inputs, values, from }) => {
			const list = await store.list();
			if (action === "list") {
				if (list.length === 0) return say("No saved steps yet.");
				return say(
					list
						.map(
							(saved) =>
								`- ${saved.label}${saved.site ? ` (${saved.site})` : ""}: ${saved.steps.length} steps${saved.placeholders.length ? `; values: ${saved.placeholders.join(", ")}` : ""}${saved.description ? `. ${saved.description}` : ""}`,
						)
						.join("\n"),
				);
			}
			if (!label?.trim()) return ownWords("Give the label.");
			if (action === "save") {
				const made = newSavedSteps(label, recorder().steps(), {
					...(description ? { description } : {}),
					...(inputs ? { inputs } : {}),
				});
				if ("error" in made) return ownWords(made.error);
				const kept = await store.save(made);
				if ("error" in kept) return ownWords(kept.error);
				await onSaved?.(made, kept.replaced);
				return say(
					`Saved "${made.label}": ${made.steps.length} steps${made.placeholders.length ? `, filled at replay: ${made.placeholders.join(", ")}` : ""}.\n${made.steps.map((step, index) => `${index + 1}. ${stepLine(step)}`).join("\n")}`,
				);
			}
			const saved = findSaved(list, label);
			if (!saved)
				return ownWords(
					`No saved steps with that label. ${list.length ? `There are: ${list.map((item) => brief(item.label)).join(", ")}.` : "There are none yet."}`,
				);
			if (action === "forget") {
				await store.forget(saved.id);
				return say(`Forgot "${saved.label}".`);
			}
			if (action !== "replay") return ownWords("action is save, replay, list or forget.");
			const missing = saved.placeholders.filter((name) => !values?.[name]);
			if (missing.length) return ownWords(`These saved steps need values for: ${missing.map(brief).join(", ")}.`);
			const outcome = await replaySteps(saved, values ?? {}, tools(), from ?? 1);
			if (!outcome.ok && "paused" in outcome)
				return say(
					`Replaying "${saved.label}", ${outcome.ran} ${outcome.ran === 1 ? "step" : "steps"} ran. Step ${outcome.step} types a secret, which saved steps never keep: fill ref ${outcome.ref} yourself with browser_act (vaultItem and field; list_secrets shows the logins), then replay "${saved.label}" with from: ${outcome.step + 1}.\n\nThe page now:\n${outcome.page}`,
				);
			await store.replayed(
				saved.id,
				outcome.ok ? { ok: true } : { ok: false, step: outcome.step, reason: outcome.reason.slice(0, 200) },
				Date.now(),
			);
			if (outcome.ok)
				return say(
					`Replayed "${saved.label}"${(from ?? 1) > 1 ? ` from step ${from}` : ""}: ${(from ?? 1) > 1 ? "" : "all "}${outcome.ran} ${outcome.ran === 1 ? "step" : "steps"} ran.\n\nThe page now:\n${outcome.page}`,
				);
			if (outcome.waits)
				return {
					...withOwnWords(say(textOf({ output: splitOwnWords(outcome.waits).outside })), {
						before: `Replaying "${brief(saved.label)}", ${outcome.ran} steps ran; the next waits for the owner.\n${splitOwnWords(outcome.waits).before}`,
					}),
					control: END_TURN,
				};
			const stopped = say(
				`Replaying "${saved.label}" stopped at step ${outcome.step} of ${saved.steps.length}: ${outcome.reason} Carry on by hand from here${
					saved.steps.length > outcome.step
						? `; the steps left were:\n${saved.steps
								.slice(outcome.step - 1)
								.map((step, index) => `${outcome.step + index}. ${stepLine(step)}`)
								.join("\n")}`
						: "."
				}\n\nThe page now:\n${outcome.page || "(not read yet)"}`,
			);
			return withOwnWords({ ...stopped, isError: true }, outcome.refused ? { before: outcome.refused } : {});
		},
	}) as ToolRegistration;
}

export async function readSavedSteps(sql: Sql, botId: string): Promise<SavedSteps[]> {
	try {
		const list = JSON.parse((await meta(sql, botId, SAVED_STEPS_KEY)) || "[]") as unknown;
		return Array.isArray(list) ? (list as SavedSteps[]) : [];
	} catch {
		return [];
	}
}

const SAVED_STEPS_KEY = "saved_steps";

export function metaSavedSteps(
	run: <T>(work: (sql: Sql) => Promise<T>) => Promise<T>,
	accountId: string,
	botId: string,
): SavedStepsStore {
	const write = (sql: Sql, list: SavedSteps[]) =>
		setMeta(sql, accountId, botId, SAVED_STEPS_KEY, JSON.stringify(list.slice(0, SAVED_STEPS_MAX)));
	return {
		list: () => run((sql) => readSavedSteps(sql, botId)),
		save: (saved) =>
			run(async (sql) => {
				const list = await readSavedSteps(sql, botId);
				const same = list.find((item) => item.label.toLowerCase() === saved.label.toLowerCase());
				if (!same && list.length >= SAVED_STEPS_MAX)
					return { error: `You keep at most ${SAVED_STEPS_MAX} saved steps: forget one first.` };
				const kept = same ? { ...saved, id: same.id } : saved;
				saved.id = kept.id;
				await write(sql, [kept, ...list.filter((item) => item !== same)]);
				return { replaced: same !== undefined };
			}),
		forget: (id) =>
			run(async (sql) => {
				const list = await readSavedSteps(sql, botId);
				const left = list.filter((item) => item.id !== id);
				if (left.length === list.length) return false;
				await write(sql, left);
				return true;
			}),
		replayed: (id, outcome, at) =>
			run(async (sql) => {
				const list = await readSavedSteps(sql, botId);
				await write(
					sql,
					list.map((item) =>
						item.id === id
							? { ...item, replays: item.replays + 1, lastReplayAt: at, ...(outcome ? { lastOutcome: outcome } : {}) }
							: item,
					),
				);
			}),
	};
}

export function savedStepsEntity(saved: SavedSteps): SavedStepsView {
	return {
		id: saved.id,
		label: saved.label,
		...(saved.description ? { description: saved.description } : {}),
		...(saved.site ? { site: saved.site } : {}),
		steps: saved.steps.map(stepLine),
		placeholders: saved.placeholders,
		savedAt: saved.savedAt,
		replays: saved.replays,
		...(saved.lastReplayAt ? { lastReplayAt: saved.lastReplayAt } : {}),
		...(saved.lastOutcome ? { lastOutcome: saved.lastOutcome } : {}),
	};
}

export function savedStepsText(list: readonly SavedSteps[]): string | undefined {
	if (list.length === 0) return undefined;
	return [
		"Browser tasks you saved as steps (replay one with saved_steps, found with tool_search, instead of doing it again by hand):",
		...list
			.slice(0, 30)
			.map(
				(saved) =>
					`- ${saved.label}${saved.site ? ` (${saved.site})` : ""}${saved.placeholders.length ? `; needs: ${saved.placeholders.join(", ")}` : ""}`,
			),
	].join("\n");
}
