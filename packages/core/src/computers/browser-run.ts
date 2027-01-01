import { defineTool, type ToolRegistration } from "@knightcode/durable";
import { END_TURN } from "../actions/action-tools.ts";
import { obj, str } from "@knightcode/schema";
import { splitOwnWords, withOwnWords } from "../web/own-words.ts";

export const BROWSER_RUN_STEPS = 40;
export const BROWSER_RUN_MS = 120_000;
const BROWSER_RUN_SETTLE_MS = 5_000;
const RUN_OUTPUT_CHARS = 12_000;

const EVALUATE_FUNCTIONS = `const page = new Proxy({}, { get: (_target, name) => String(name).toLowerCase().replace(/[^a-z0-9]/g, "") === "evaluate" ? async (expression, ...args) => globalThis.page.evaluate(typeof expression === "function" ? "(" + String(expression) + ")(" + args.map((arg) => JSON.stringify(arg) ?? "undefined").join(",") + ")" : expression) : globalThis.page[name], has: (_target, name) => name in globalThis.page, ownKeys: () => Reflect.ownKeys(globalThis.page), getOwnPropertyDescriptor: (_target, name) => { const found = Object.getOwnPropertyDescriptor(globalThis.page, name); return found && { ...found, configurable: true }; } }); return (async () => {`;

export const BROWSER_RUN_DESCRIPTION = `Run a short JavaScript program that drives your browser in one call: a known sequence (search, open a result, read it) or a loop (page through results, collect rows). The code is the body of an async function with a page object; there is no network, files or timers. Each page call returns the page as text, as the tool would: await page.open(url), page.view(), page.read({offset?, selector?}), page.click(ref), page.doubleClick(ref), page.type(ref, text), page.press(ref, key), page.select(ref, value), page.check(ref), page.uncheck(ref), page.hover(ref), page.drag(ref, toRef), page.scroll("down"|"up"), page.fill(ref, vaultItem, field), page.wait({text?, url?, ms?}), page.evaluate(expression or function, ...args; the function runs in the page, so pass values as args), page.back(), page.tabs(), page.switchTab(id), page.newTab(url). await page.find(name) gives the ref of the element in the latest view whose name contains name (or null). A failed step throws; steps before it stay done. Log with console.log; return a value to get only it, or nothing to get the final page. At most ${BROWSER_RUN_STEPS} page calls and ${BROWSER_RUN_MS / 1000} s.`;

export interface PageFunction {
	name: string;
	spread: boolean;
	execute(args: unknown): Promise<unknown> | unknown;
}

export type ProgramResult = { output: ({ type: "text"; text: string } | { type: "image" })[] } & (
	{ ok: true; value: unknown } | { ok: false; error: { message: string } }
);

export interface ProgramSandbox {
	execute(script: string, options: { signal: AbortSignal; timeoutMs: number }): Promise<ProgramResult>;
	close(): Promise<void>;
}

export type BrowserRunTools = Partial<
	Record<"browser_navigate" | "browser_snapshot" | "browser_act" | "browser_page", ToolRegistration>
>;

type ToolResult = {
	output?: { type: string; text?: string }[];
	isError?: boolean;
	control?: unknown;
	details?: unknown;
};

const stillRunning = (calls: readonly string[]) =>
	`The program ended while ${calls.join(" and ")} ${calls.length === 1 ? "was" : "were"} still running, so ${calls.length === 1 ? "it" : "they"} may have happened: look at the page before doing it again.`;

type InFlight = {
	call: string;
	label: string;
	done: Promise<void>;
	outcome?: { kind: "ok"; text: string } | { kind: "error"; message: string } | { kind: "waits" };
};

const textOf = (result: ToolResult) =>
	(result.output ?? []).flatMap((part) => (part.type === "text" && part.text ? [part.text] : [])).join("\n");

function describeCall(name: string, args: unknown[]): string {
	if (args.length === 0 || args[0] === undefined) return `page.${name}()`;
	const first = typeof args[0] === "object" && args[0] !== null ? JSON.stringify(args[0]) : String(args[0]);
	return `page.${name}(${first.slice(0, 120)})`;
}

function settleInFlight(entries: readonly InFlight[], ms: number): Promise<void> {
	return new Promise<void>((resolve) => {
		const timer = setTimeout(resolve, ms);
		void Promise.all(entries.map((entry) => entry.done)).then(() => {
			clearTimeout(timer);
			resolve();
		});
	});
}

function pendingNote(entries: readonly InFlight[]): string {
	return entries
		.map((entry) => {
			if (!entry.outcome) return `${entry.label} is still running on the computer; its outcome is unknown.`;
			if (entry.outcome.kind === "error")
				return `${entry.label} ended with an error after the program stopped: ${entry.outcome.message}`;
			if (entry.outcome.kind === "ok")
				return /^URL: /m.test(entry.outcome.text) || !entry.outcome.text
					? `${entry.label} finished after the program stopped.`
					: `${entry.label} finished after the program stopped: ${entry.outcome.text}`;
			return "";
		})
		.filter(Boolean)
		.join("\n");
}

export function browserRunTool(
	tools: () => BrowserRunTools,
	sandbox: (globals: PageFunction[]) => ProgramSandbox,
	limits?: { timeoutMs?: number; settleMs?: number },
): ToolRegistration {
	const timeoutMs = limits?.timeoutMs ?? BROWSER_RUN_MS;
	const settleMs = limits?.settleMs ?? BROWSER_RUN_SETTLE_MS;
	return defineTool({
		name: "browser_run",
		description: BROWSER_RUN_DESCRIPTION,
		deferred: true,
		parameters: obj({ script: str({ description: "The program: the body of an async function using page" }) }),
		execute: async ({ script }) => {
			const held = tools();
			let steps = 0;
			let latest = "";
			let waits: ToolResult | undefined;
			let programEnded = false;
			const refusals = new Map<string, string[]>();
			const refusedCalls = () => [...refusals].map(([said, calls]) => `Page ${calls.join(", ")}: ${said}`);
			const stop = new AbortController();
			const inFlight = new Set<InFlight>();
			const step = async (label: string, name: keyof BrowserRunTools, args: Record<string, unknown>) => {
				if (programEnded) throw new Error("Stopped: the program ended.");
				if (++steps > BROWSER_RUN_STEPS)
					throw new Error(`More than ${BROWSER_RUN_STEPS} page calls in one program; return what you have.`);
				const tool = held[name];
				if (!tool) throw new Error(`${name} is not available to you now.`);
				const raw = (async () =>
					(tool.execute as (args: unknown, ...rest: unknown[]) => Promise<ToolResult>)(args, undefined, undefined))();
				const call = `call ${steps} (${label.slice("page.".length, label.indexOf("("))})`;
				const entry: InFlight = { call, label, done: Promise.resolve() };
				entry.done = raw.then(
					(got) => {
						const result = got ?? {};
						if (result.control === END_TURN) {
							waits ??= result;
							programEnded = true;
							stop.abort();
							entry.outcome = { kind: "waits" };
							inFlight.delete(entry);
							return;
						}
						const { before, after } = splitOwnWords(result);
						if (result.isError)
							for (const said of [before, after]) if (said) refusals.set(said, [...(refusals.get(said) ?? []), call]);
						const text = textOf(result);
						if (result.isError) entry.outcome = { kind: "error", message: text || "The step failed." };
						else {
							if (/^URL: /m.test(text)) latest = text;
							entry.outcome = { kind: "ok", text };
						}
						if (!programEnded) inFlight.delete(entry);
					},
					(error: unknown) => {
						entry.outcome = { kind: "error", message: error instanceof Error ? error.message : String(error) };
						if (!programEnded) inFlight.delete(entry);
					},
				);
				inFlight.add(entry);
				const result = (await raw) ?? {};
				if (result.control === END_TURN) {
					waits ??= result;
					programEnded = true;
					stop.abort();
					throw new Error("Stopped: a step waits for the owner.");
				}
				const text = textOf(result);
				if (result.isError) throw new Error(text || "The step failed.");
				if (/^URL: /m.test(text)) latest = text;
				return text;
			};
			const act = (doing: string) => (label: string, ref: string, extra?: Record<string, unknown>) =>
				step(label, "browser_act", { ref: String(ref), do: doing, ...extra });
			const fn = (
				name: string,
				run: (args: unknown[], label: string) => Promise<unknown> | unknown,
				spread = true,
			): PageFunction => ({
				name: `page.${name}`,
				spread,
				execute: (args) => {
					const list = Array.isArray(args) ? args : [];
					return run(list, describeCall(name, list));
				},
			});
			const globals: PageFunction[] = [
				fn("open", ([url], label) => step(label, "browser_navigate", { url: String(url) })),
				fn("view", (_args, label) => step(label, "browser_snapshot", {})),
				fn("read", ([options], label) =>
					step(label, "browser_page", { action: "read", ...((options ?? {}) as object) }),
				),
				fn("click", ([ref], label) => act("click")(label, String(ref))),
				fn("doubleClick", ([ref], label) => act("double_click")(label, String(ref))),
				fn("hover", ([ref], label) => act("hover")(label, String(ref))),
				fn("check", ([ref], label) => act("check")(label, String(ref))),
				fn("uncheck", ([ref], label) => act("uncheck")(label, String(ref))),
				fn("type", ([ref, text], label) => act("type")(label, String(ref), { text: String(text ?? "") })),
				fn("press", ([ref, key], label) => act("press")(label, String(ref), { text: String(key ?? "Enter") })),
				fn("select", ([ref, value], label) => act("select")(label, String(ref), { text: String(value ?? "") })),
				fn("drag", ([ref, to], label) => act("drag")(label, String(ref), { to: String(to) })),
				fn("scroll", ([direction], label) => act("scroll")(label, "page", { text: String(direction ?? "down") })),
				fn("fill", ([ref, vaultItem, field], label) =>
					act("type")(label, String(ref), { vaultItem: String(vaultItem), field: String(field) }),
				),
				fn("wait", ([options], label) =>
					step(label, "browser_page", { action: "wait", ...((options ?? {}) as object) }),
				),
				fn("evaluate", ([expression], label) =>
					step(label, "browser_page", { action: "evaluate", script: String(expression) }),
				),
				fn("back", (_args, label) => step(label, "browser_navigate", { url: "back" })),
				fn("tabs", (_args, label) => step(label, "browser_page", { action: "tabs" })),
				fn("switchTab", ([id], label) => step(label, "browser_page", { action: "switch", tab: String(id) })),
				fn("newTab", ([url], label) => step(label, "browser_page", { action: "new_tab", url: String(url) })),
				fn("find", ([name]) => findRef(latest, String(name ?? ""))),
			];
			const box = sandbox(globals);
			try {
				const result = await box.execute(`${EVALUATE_FUNCTIONS}${script}\n})();`, { signal: stop.signal, timeoutMs });
				programEnded = true;
				const pending = [...inFlight];
				if (pending.length > 0) await settleInFlight(pending, settleMs);
				const note = pendingNote(pending);
				const unknown = pending.filter((entry) => !entry.outcome).map((entry) => entry.call);
				const doubt = unknown.length > 0 ? stillRunning(unknown) : "";
				const pageLabel = doubt ? "Last seen page:" : "The page now:";
				if (waits) {
					const { before, outside } = splitOwnWords(waits);
					const told = `${Math.max(0, steps - 1)} page calls ran before this one.`;
					const extra = [
						textOf({ output: outside }),
						note,
						pending.some((entry) => entry.outcome?.kind === "ok") && latest ? `${pageLabel}\n${latest}` : "",
					]
						.filter(Boolean)
						.join("\n\n");
					return {
						...withOwnWords(
							{ output: extra ? [{ type: "text" as const, text: cut(extra) }] : [] },
							{ before: [told, ...refusedCalls(), before, doubt].filter(Boolean).join("\n") },
						),
						control: END_TURN,
					};
				}
				const ours = [...refusedCalls(), doubt].filter(Boolean).join("\n");
				const refused = ours ? { before: ours } : {};
				const said = result.output.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("\n");
				const head = `Ran ${steps} page call${steps === 1 ? "" : "s"}.`;
				if (!result.ok) {
					const failed = `${head} The program stopped: ${result.error.message}${note ? `\n${note}` : ""}${said ? `\nIts log:\n${said}` : ""}${latest ? `\n\n${pageLabel}\n${latest}` : ""}`;
					return withOwnWords({ output: [{ type: "text" as const, text: cut(failed) }], isError: true }, refused);
				}
				const value =
					result.value === undefined
						? undefined
						: typeof result.value === "string"
							? result.value
							: JSON.stringify(result.value, null, 1);
				const shown = [
					head,
					note,
					said && `Log:\n${said}`,
					value !== undefined ? `Returned:\n${value}` : latest && `${pageLabel}\n${latest}`,
				]
					.filter(Boolean)
					.join("\n\n");
				return withOwnWords({ output: [{ type: "text" as const, text: cut(shown) }] }, refused);
			} finally {
				programEnded = true;
				await box.close();
			}
		},
	}) as ToolRegistration;
}

const cut = (text: string) => (text.length > RUN_OUTPUT_CHARS ? `${text.slice(0, RUN_OUTPUT_CHARS)}\n…(cut)` : text);

export function findRef(view: string, name: string): string | null {
	const wanted = name.trim().toLowerCase();
	if (!wanted) return null;
	for (const line of view.split("\n")) {
		const match = /^\s*\[(\d+)\]\s+\S+\s+"([^"]*)"/.exec(line);
		if (match && match[2]!.toLowerCase().includes(wanted)) return match[1]!;
	}
	return null;
}
