import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { connectComputerLink, type LinkSocket, LocalComputerPolicy } from "../src/main/computer-link.ts";
import { keptOutApp, stopFor, viewOnlyApp } from "../src/main/screen/kept-out.ts";
import { xdotoolKey } from "../src/main/screen/linux.ts";
import {
	type Element,
	handleScreen,
	type Os,
	planSteps,
	type ScreenAction,
	type ScreenDeps,
	type ScreenDriver,
} from "../src/main/screen/screen.ts";
import { sendKeysKey, sendKeysText, windowsDriver } from "../src/main/screen/windows.ts";

describe("apps bots stay out of", () => {
	it("names terminals, script hosts, system tools and prompts, password managers and this app on every system", () => {
		const cases: [string, string][] = [
			["KnightCode", "the HeyGofer app"],
			["HeyGofer", "the HeyGofer app"],
			["WindowsTerminal", "a terminal"],
			["pwsh", "a terminal"],
			["Terminal", "a terminal"],
			["iTerm2", "a terminal"],
			["gnome-terminal-server", "a terminal"],
			["Konsole", "a terminal"],
			["pythonw3.12", "an app that runs scripts or commands"],
			["Script Editor", "an app that runs scripts or commands"],
			["consent", "system settings or a security prompt"],
			["CredentialUIBroker", "system settings or a security prompt"],
			["System Settings", "system settings or a security prompt"],
			["SecurityAgent", "system settings or a security prompt"],
			["Keychain Access", "system settings or a security prompt"],
			["gnome-control-center", "system settings or a security prompt"],
			["polkit-gnome-authentication-agent-1", "system settings or a security prompt"],
			["pinentry-gnome3", "system settings or a security prompt"],
			["1Password", "a password manager"],
			["Passwords", "a password manager"],
			["Exodus", "a crypto wallet"],
		];
		for (const [app, what] of cases) expect(keptOutApp(app), app).toBe(what);
		for (const app of ["chrome", "Safari", "excel", "notepad", "explorer", "Finder", "gedit", "TextEdit", "slack"])
			expect(keptOutApp(app), app).toBeUndefined();
	});

	it("lets bots only look at and scroll browsers and code editors, by any of their names", () => {
		for (const app of ["chrome", "Google Chrome", "Safari", "firefox-esr", "Microsoft Edge"])
			expect(viewOnlyApp(app), app).toMatch(/a web browser/);
		for (const app of ["Code", "Visual Studio Code", "Xcode", "jetbrains-idea"])
			expect(viewOnlyApp(app), app).toBe("a code editor that can run commands");
		expect(viewOnlyApp("notepad")).toBeUndefined();
		expect(stopFor(["Electron", "Google Chrome"], [], true)).toMatch(/^the HeyGofer app \(Electron\)/);
		expect(stopFor(["Google Chrome", "Chrome"], [], true)).toBeUndefined();
		expect(stopFor(["Google Chrome", "Chrome"], [], false)).toMatch(/only look at it, or scroll it/);
	});

	it("stops in front of the apps the owner listed, by name without .exe or .app", () => {
		expect(keptOutApp("Slack", ["slack"])).toBe("an app the owner keeps bots out of");
		expect(keptOutApp("Slack.app", ["slack"])).toBe("an app the owner keeps bots out of");
		expect(keptOutApp("slack-helper", ["slack"])).toBeUndefined();
		expect(keptOutApp("cmd", ["cmd"])).toBe("a terminal");
	});
});

describe("steps", () => {
	it("refuses steps it cannot do, saying why", () => {
		expect(() => planSteps(Array.from({ length: 21 }, () => ({ kind: "wait", ms: 1 })), "windows")).toThrow(
			/1 to 20 steps/,
		);
		expect(() => planSteps([{ kind: "click" } as never], "windows")).toThrow(/needs x and y/);
		expect(() => planSteps([{ kind: "type", text: "" }], "windows")).toThrow(/1 to 1000/);
		expect(() => planSteps([{ kind: "key", key: "windows" }], "windows")).toThrow(/not a key/);
		expect(() => planSteps([{ kind: "key", key: "c", modifiers: ["cmd"] }], "linux")).toThrow(/cmd is a Mac key/);
		expect(planSteps([{ kind: "key", key: "C", modifiers: ["cmd", "shift"] }], "macos")).toEqual([
			{ kind: "key", key: "c", modifiers: ["shift", "cmd"] },
		]);
		expect(planSteps([{ kind: "wait", ms: 99_999 }], "linux")).toEqual([{ kind: "wait", ms: 10_000 }]);
	});

	it("refuses each system's shortcuts into its own tools", () => {
		const refused: [Os, ScreenAction][] = [
			["windows", { kind: "key", key: "escape", modifiers: ["ctrl"] }],
			["windows", { kind: "key", key: "escape", modifiers: ["shift", "ctrl"] }],
			["macos", { kind: "key", key: "space", modifiers: ["cmd"] }],
			["macos", { kind: "key", key: "escape", modifiers: ["cmd", "alt"] }],
			["macos", { kind: "key", key: "q", modifiers: ["ctrl", "cmd"] }],
			["linux", { kind: "key", key: "f2", modifiers: ["alt"] }],
			["linux", { kind: "key", key: "t", modifiers: ["alt", "ctrl"] }],
			["linux", { kind: "key", key: "f3", modifiers: ["ctrl", "alt"] }],
		];
		for (const [os, action] of refused)
			expect(() => planSteps([action], os), `${os} ${JSON.stringify(action)}`).toThrow(/system's own tools/);
		expect(() => planSteps([{ kind: "key", key: "escape" }], "windows")).not.toThrow();
		expect(() => planSteps([{ kind: "key", key: "space", modifiers: ["ctrl"] }], "linux")).not.toThrow();
	});

	it("writes keys the way each system's tool reads them", () => {
		expect(sendKeysText("50% off {now} (it's 'fine')\nnext")).toBe("50{%} off {{}now{}} {(}it's 'fine'{)}{ENTER}next");
		expect(sendKeysKey("s", ["ctrl", "shift"])).toBe("^+(s)");
		expect(sendKeysKey("enter", [])).toBe("{ENTER}");
		expect(sendKeysKey("f5", ["alt"])).toBe("%({F5})");
		expect(xdotoolKey("s", ["ctrl", "shift"])).toBe("ctrl+shift+s");
		expect(xdotoolKey("pagedown", [])).toBe("Next");
		expect(xdotoolKey("f5", ["alt"])).toBe("alt+F5");
	});
});

const fakeDriver = (apps: { front: string[]; at?: (x: number, y: number) => string[]; tree?: Element[] }) => {
	const did: string[] = [];
	const driver: ScreenDriver = {
		front: async () => apps.front,
		at: async (x, y) => (did.push(`at ${x},${y}`), apps.at?.(x, y) ?? []),
		click: async (x, y, right, double) => void did.push(`click ${x},${y}${right ? " right" : ""}${double ? " double" : ""}`),
		type: async (text) => void did.push(`type ${text}`),
		key: async (key, modifiers) => void did.push(`key ${[...modifiers, key].join("+")}`),
		scroll: async (x, y, amount) => void did.push(`scroll ${x},${y} ${amount}`),
		tree: async () => apps.tree,
		close: () => void did.push("closed"),
	};
	return { driver, did };
};

const depsWith = (driver: ScreenDriver, more: Partial<ScreenDeps> = {}): ScreenDeps => ({
	os: "macos",
	ask: async () => "allow",
	ready: async () => undefined,
	display: () => ({ x: 0, y: 0, width: 2732, height: 1536 }),
	capture: async (width, height) => ({ image: "QUJD", width, height }),
	driver: () => driver,
	sleep: async () => {},
	...more,
});
const frame = (actions: ScreenAction[], keptOut: string[] = []) => ({
	id: "f1",
	botId: "bot-1",
	session: "s1",
	actions,
	keptOut,
});

describe("using the screen", () => {
	it("acts at the picture's pixels scaled to the screen, checks the app before each step, then shows the screen", async () => {
		const { driver, did } = fakeDriver({
			front: ["TextEdit"],
			tree: [
				{ role: "AXButton", name: "Save", x: 200, y: 100, w: 80, h: 40 },
				{ role: "ControlType.Edit", name: "Name\n field", x: 2600, y: 1500, w: 0, h: 10 },
				{ role: "push button", name: 'Say "hi"', x: 1000, y: 500, w: 100, h: 100 },
			],
		});
		const result = await handleScreen(
			frame([
				{ kind: "click", x: 100, y: 50, double: true },
				{ kind: "type", text: "hello" },
				{ kind: "key", key: "s", modifiers: ["cmd"] },
				{ kind: "scroll", x: 10, y: 20, amount: -2 },
			]),
			new LocalComputerPolicy(),
			depsWith(driver),
		);
		expect(did).toEqual([
			"at 200,100",
			"click 200,100 double",
			"type hello",
			"key cmd+s",
			"at 20,40",
			"scroll 20,40 -2",
			"closed",
		]);
		expect(result).toEqual({
			ok: true,
			screen: "2732x1536",
			shown: "1366x768",
			image: "QUJD",
			tree: 'button "Save" at 120,60\npush button "Say \'hi\'" at 525,275',
		});
	});

	it("stops before a step into a kept-out app, a browser click, or an app the owner listed, and does nothing after it", async () => {
		const stopped = async (actions: ScreenAction[], apps: Parameters<typeof fakeDriver>[0], keptOut: string[] = []) => {
			const { driver, did } = fakeDriver(apps);
			const result = await handleScreen(frame(actions, keptOut), new LocalComputerPolicy(), depsWith(driver));
			return { result, did };
		};
		const terminal = await stopped(
			[
				{ kind: "click", x: 1, y: 1 },
				{ kind: "type", text: "rm -rf ~" },
				{ kind: "key", key: "enter" },
			],
			{ front: ["Terminal"] },
		);
		expect(terminal.result).toEqual({
			ok: false,
			error: "a terminal (Terminal) would get this step, and bots do not act there. Ask the owner to do it.",
		});
		expect(terminal.did).toEqual(["at 2,2", "click 2,2", "closed"]);

		const browser = await stopped(
			[
				{ kind: "scroll", x: 5, y: 5, amount: 3 },
				{ kind: "click", x: 5, y: 5 },
			],
			{ front: [], at: () => ["Safari"] },
		);
		expect(browser.result).toMatchObject({ ok: false, error: expect.stringMatching(/^a web browser .*\(Safari\)/) });
		expect(browser.did).toEqual(["at 10,10", "scroll 10,10 3", "at 10,10", "closed"]);

		const listed = await stopped([{ kind: "type", text: "hi" }], { front: ["Slack"] }, ["slack"]);
		expect(listed.result).toMatchObject({ error: expect.stringMatching(/^an app the owner keeps bots out of \(Slack\)/) });
		expect(listed.did).toEqual(["closed"]);
	});

	it("does not read the controls of a kept-out window in front, but still shows the screen", async () => {
		const { driver } = fakeDriver({ front: ["1Password"], tree: [{ role: "AXTextField", name: "secret", x: 1, y: 1, w: 9, h: 9 }] });
		expect(await handleScreen(frame([]), new LocalComputerPolicy(), depsWith(driver))).toMatchObject({
			ok: true,
			tree: "The window in front is a password manager (1Password); its controls are not listed.",
		});
	});

	it("asks the owner once per bot session, and says so when they decline or the system needs a permission", async () => {
		const policy = new LocalComputerPolicy();
		const answers = ["deny", "allow"] as const;
		const asked: string[] = [];
		const deps = (more: Partial<ScreenDeps> = {}) =>
			depsWith(fakeDriver({ front: [] }).driver, {
				ask: async ({ botId }) => (asked.push(botId), answers[asked.length - 1]!),
				...more,
			});
		expect(await handleScreen(frame([]), policy, deps())).toEqual({
			ok: false,
			error: "The owner declined letting this bot use their screen.",
		});
		expect(await handleScreen(frame([]), policy, deps())).toMatchObject({ ok: true });
		expect(await handleScreen(frame([]), policy, deps())).toMatchObject({ ok: true });
		expect(asked).toEqual(["bot-1", "bot-1"]);
		let acting: boolean | undefined;
		const needs = deps({ ready: async (wantsToAct) => ((acting = wantsToAct), "Allow Accessibility first.") });
		expect(await handleScreen(frame([{ kind: "key", key: "enter" }]), policy, needs)).toEqual({
			ok: false,
			error: "Allow Accessibility first.",
		});
		expect(acting).toBe(true);
	});

	it("says that the link closed, not that the owner declined, when it closes while they are asked", async () => {
		const link = new AbortController();
		const deps = depsWith(fakeDriver({ front: [] }).driver, { ask: async () => (link.abort(), "deny") });
		expect(await handleScreen(frame([]), new LocalComputerPolicy(), deps, link.signal)).toEqual({
			ok: false,
			error: "The link to this computer closed.",
		});
	});

	it("refuses bad steps before asking the owner anything", async () => {
		let asked = false;
		const deps = depsWith(fakeDriver({ front: [] }).driver, { ask: async () => ((asked = true), "allow") });
		expect(await handleScreen(frame([{ kind: "key", key: "space", modifiers: ["cmd"] }]), new LocalComputerPolicy(), deps)).toEqual({
			ok: false,
			error: "That shortcut opens the system's own tools; ask the owner to do that step.",
		});
		expect(asked).toBe(false);
	});
});

it("letting a bot use the screen, even on this computer, never lets its commands skip the owner's command dialog", async () => {
	const listeners: Record<string, ((event?: { data: unknown }) => void)[]> = {};
	const sent: { kind: string; id: string; refused?: boolean }[] = [];
	let answered: () => void = () => {};
	const socket = {
		send: (data: string) => {
			sent.push(JSON.parse(data) as (typeof sent)[number]);
			answered();
		},
		close: () => {},
		addEventListener: (type: string, listener: (event?: { data: unknown }) => void) =>
			void (listeners[type] ??= []).push(listener),
	} as LinkSocket;
	const commandsAsked: string[] = [];
	await connectComputerLink({
		origin: "http://test",
		accountId: "a",
		ticket: async () => "t",
		policy: new LocalComputerPolicy(),
		ask: async ({ command }) => (commandsAsked.push(command), "deny"),
		run: async () => ({ output: "ran", exitCode: 0 }),
		socket: () => socket,
		screen: {
			deps: depsWith(fakeDriver({ front: [] }).driver, { ask: async () => "allow-on-this-computer" }),
			policy: new LocalComputerPolicy(),
		},
	});
	const deliver = (frame: object) =>
		new Promise<void>((resolve) => {
			answered = resolve;
			for (const listener of listeners.message ?? []) listener({ data: JSON.stringify(frame) });
		});
	await deliver({ kind: "screen", id: "look", botId: "bot-1", session: "s1", actions: [], keptOut: [] });
	await deliver({ kind: "exec", id: "run", botId: "bot-1", session: "s1", command: "whoami" });
	expect(sent.map((frame) => [frame.kind, frame.id])).toEqual([
		["screen-result", "look"],
		["exec-result", "run"],
	]);
	expect(commandsAsked).toEqual(["whoami"]);
	expect(sent[1]?.refused).toBe(true);
});

it("fails every call at once, instead of waiting forever, after the screen helper stopped", async () => {
	const driver = windowsDriver(() =>
		spawn(process.execPath, ["-e", "process.stderr.write('no desktop here'); process.exit(3)"], {
			stdio: ["pipe", "pipe", "pipe"],
		}),
	);
	await expect(driver.front()).rejects.toThrow(/The screen helper stopped\. no desktop here/);
	await expect(driver.at(1, 2)).rejects.toThrow(/The screen helper stopped/);
	await expect(driver.type("hi")).rejects.toThrow(/The screen helper stopped/);
	driver.close();
});
