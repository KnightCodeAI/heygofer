import type { ExecAnswer, LocalComputerPolicy } from "../computer-link.ts";
import { keptOutApp, stopFor } from "./kept-out.ts";

export const SHOT_WIDTH = 1366;
const ACTIONS_MAX = 20;
const TYPED_MAX = 1_000;
const TREE_MAX = 150;

export type Os = "windows" | "macos" | "linux";
export type Modifier = "ctrl" | "shift" | "alt" | "cmd";
export const KEY_NAMES = [
	"enter",
	"tab",
	"escape",
	"backspace",
	"delete",
	"up",
	"down",
	"left",
	"right",
	"home",
	"end",
	"pageup",
	"pagedown",
	"space",
] as const;

export type ScreenAction =
	| { kind: "click"; x: number; y: number; button?: "left" | "right"; double?: boolean }
	| { kind: "type"; text: string }
	| { kind: "key"; key: string; modifiers?: Modifier[] }
	| { kind: "scroll"; x: number; y: number; amount: number }
	| { kind: "wait"; ms: number };

export type ScreenResult =
	| { ok: true; screen: string; shown: string; image: string; tree?: string }
	| { ok: false; error: string };

export type ScreenFrame = { id: string; botId: string; session: string; actions: ScreenAction[]; keptOut: string[] };

export interface Element {
	role: string;
	name: string;
	x: number;
	y: number;
	w: number;
	h: number;
}

export interface ScreenDriver {
	front(): Promise<string[]>;
	at(x: number, y: number): Promise<string[]>;
	click(x: number, y: number, right: boolean, double: boolean): Promise<void>;
	type(text: string): Promise<void>;
	key(key: string, modifiers: Modifier[]): Promise<void>;
	scroll(x: number, y: number, amount: number): Promise<void>;
	tree(): Promise<Element[] | undefined>;
	close(): void;
}

export interface Display {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface ScreenDeps {
	os: Os;
	ask(input: { botId: string }, signal?: AbortSignal): Promise<ExecAnswer>;
	ready(acting: boolean): Promise<string | undefined>;
	display(): Display;
	capture(width: number, height: number): Promise<{ image: string; width: number; height: number }>;
	driver(): ScreenDriver;
	sleep?(ms: number): Promise<void>;
}

const SHORTCUTS_REFUSED: Record<Os, string[]> = {
	windows: ["ctrl+escape", "ctrl+shift+escape"],
	macos: ["cmd+space", "ctrl+space", "alt+cmd+escape", "ctrl+cmd+q", "shift+cmd+q", "alt+shift+cmd+q"],
	linux: ["alt+f2", "ctrl+alt+t", "ctrl+alt+delete", ...Array.from({ length: 12 }, (_, n) => `ctrl+alt+f${n + 1}`)],
};
const ORDER: Modifier[] = ["ctrl", "alt", "shift", "cmd"];

type Step =
	| { kind: "click"; x: number; y: number; right: boolean; double: boolean }
	| { kind: "type"; text: string }
	| { kind: "key"; key: string; modifiers: Modifier[] }
	| { kind: "scroll"; x: number; y: number; amount: number }
	| { kind: "wait"; ms: number };

export function planSteps(actions: readonly ScreenAction[], os: Os): Step[] {
	if (actions.length > ACTIONS_MAX) throw new Error(`Give 1 to ${ACTIONS_MAX} steps.`);
	const point = (action: { x?: number; y?: number }) => {
		if (!Number.isFinite(action.x) || !Number.isFinite(action.y)) throw new Error("A click or scroll needs x and y.");
		return { x: Math.round(action.x!), y: Math.round(action.y!) };
	};
	return actions.map((action): Step => {
		switch (action.kind) {
			case "click":
				return { kind: "click", ...point(action), right: action.button === "right", double: action.double === true };
			case "type": {
				const text = action.text ?? "";
				if (!text || text.length > TYPED_MAX) throw new Error(`Type 1 to ${TYPED_MAX} characters at a time.`);
				return { kind: "type", text };
			}
			case "key": {
				const key = (action.key ?? "").toLowerCase();
				if (!(KEY_NAMES as readonly string[]).includes(key) && !/^(f([1-9]|1[0-2])|[a-z0-9])$/.test(key))
					throw new Error(`${action.key} is not a key these steps press.`);
				const modifiers = ORDER.filter((modifier) => action.modifiers?.includes(modifier));
				if (modifiers.includes("cmd") && os !== "macos") throw new Error("cmd is a Mac key; this computer has none.");
				if (SHORTCUTS_REFUSED[os].includes([...modifiers, key].join("+")))
					throw new Error("That shortcut opens the system's own tools; ask the owner to do that step.");
				return { kind: "key", key, modifiers };
			}
			case "scroll":
				return { kind: "scroll", ...point(action), amount: Math.round(action.amount ?? -3) };
			case "wait":
				return { kind: "wait", ms: Math.min(Math.max(Math.round(action.ms ?? 500), 0), 10_000) };
			default:
				throw new Error(`${(action as { kind: string }).kind} is not a step.`);
		}
	});
}

export async function handleScreen(
	frame: ScreenFrame,
	policy: LocalComputerPolicy,
	deps: ScreenDeps,
	signal?: AbortSignal,
): Promise<ScreenResult> {
	const cut: ScreenResult = { ok: false, error: "The link to this computer closed." };
	const failed = (error: unknown): ScreenResult => ({
		ok: false,
		error: error instanceof Error ? error.message : String(error),
	});
	let steps: Step[];
	try {
		steps = planSteps(frame.actions, deps.os);
	} catch (error) {
		return failed(error);
	}
	if (policy.decide(frame) === "ask") {
		const answer = await deps.ask(frame, signal);
		if (answer === "deny") return { ok: false, error: "The owner declined letting this bot use their screen." };
		if (signal?.aborted) return cut;
		policy.allow({ ...frame, onThisComputer: answer === "allow-on-this-computer" });
	}
	const problem = await deps.ready(steps.length > 0);
	if (problem) return { ok: false, error: problem };
	const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const display = deps.display();
	const scale = Math.min(1, SHOT_WIDTH / display.width);
	const onScreen = (x: number, y: number) =>
		[Math.round(display.x + x / scale), Math.round(display.y + y / scale)] as const;
	const driver = deps.driver();
	try {
		for (const step of steps) {
			if (signal?.aborted) return cut;
			const stopped = await act(driver, step, onScreen, frame.keptOut, sleep);
			if (stopped) return { ok: false, error: stopped };
			await sleep(80);
		}
		if (steps.length > 0) await sleep(300);
		if (signal?.aborted) return cut;
		const shot = await deps.capture(Math.round(display.width * scale), Math.round(display.height * scale));
		const tree = await controls(driver, display, scale, frame.keptOut).catch(() => undefined);
		return {
			ok: true,
			screen: `${display.width}x${display.height}`,
			shown: `${shot.width}x${shot.height}`,
			image: shot.image,
			...(tree ? { tree } : {}),
		};
	} catch (error) {
		return failed(error);
	} finally {
		driver.close();
	}
}

async function act(
	driver: ScreenDriver,
	step: Step,
	onScreen: (x: number, y: number) => readonly [number, number],
	keptOut: readonly string[],
	sleep: (ms: number) => Promise<void>,
): Promise<string | undefined> {
	switch (step.kind) {
		case "click":
		case "scroll": {
			const [x, y] = onScreen(step.x, step.y);
			const stopped = stopFor(await driver.at(x, y), keptOut, step.kind === "scroll");
			if (stopped) return stopped;
			return step.kind === "click"
				? driver.click(x, y, step.right, step.double).then(() => undefined)
				: driver.scroll(x, y, step.amount).then(() => undefined);
		}
		case "type":
		case "key": {
			const stopped = stopFor(await driver.front(), keptOut, false);
			if (stopped) return stopped;
			return step.kind === "type"
				? driver.type(step.text).then(() => undefined)
				: driver.key(step.key, step.modifiers).then(() => undefined);
		}
		case "wait":
			await sleep(step.ms);
			return undefined;
	}
}

async function controls(
	driver: ScreenDriver,
	display: Display,
	scale: number,
	keptOut: readonly string[],
): Promise<string | undefined> {
	const front = await driver.front();
	for (const name of front) {
		const kept = keptOutApp(name, keptOut);
		if (kept) return `The window in front is ${kept} (${name}); its controls are not listed.`;
	}
	const elements = await driver.tree();
	if (!elements?.length) return undefined;
	const lines = new Set<string>();
	for (const element of elements) {
		const role = element.role
			.replace(/^(ControlType\.|AX)/, "")
			.replace(/([a-z])([A-Z])/g, "$1 $2")
			.toLowerCase();
		const name = element.name.replace(/\s+/g, " ").trim().slice(0, 80);
		const x = Math.round((element.x - display.x + element.w / 2) * scale);
		const y = Math.round((element.y - display.y + element.h / 2) * scale);
		if (!name || element.w <= 0 || element.h <= 0) continue;
		if (x < 0 || y < 0 || x > display.width * scale || y > display.height * scale) continue;
		lines.add(`${role} "${name.replace(/"/g, "'")}" at ${x},${y}`);
		if (lines.size >= TREE_MAX) break;
	}
	return lines.size ? [...lines].join("\n") : undefined;
}
