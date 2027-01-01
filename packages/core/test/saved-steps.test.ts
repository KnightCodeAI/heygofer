import type { ToolRegistration } from "@knightcode/durable";
import { describe, expect, it } from "vitest";
import {
	findSaved,
	newSavedSteps,
	replaySteps,
	type SavedSteps,
	savedStepsText,
	stepLine,
	StepRecorder,
} from "../src/computers/index.ts";
import { refusedWith } from "../src/web/own-words.ts";

const view = (visit: number, url = "https://bank.example/") =>
	`URL: ${url}\nTitle: Bank\nPage text:\nHello\n\nElements:\n[${visit + 1}] textbox "Search"\n[${visit + 2}] button "Search"\n[${visit + 3}] link "Statements"\n[${visit + 4}] textbox "Password"`;
const result = (text: string, isError = false) => ({
	output: [{ type: "text", text }],
	...(isError ? { isError } : {}),
});

describe("saved steps", () => {
	it("records the steps that worked, by element role and name, and never a typed password", () => {
		const recorder = new StepRecorder();
		recorder.record("browser_navigate", { url: "https://bank.example/" }, result(view(100)));
		recorder.record(
			"browser_act",
			{ ref: "101", do: "type", text: "march" },
			result("URL: https://bank.example/\n(The page did not change.)"),
		);
		recorder.record(
			"browser_act",
			{ ref: "102", do: "click" },
			result(
				'URL: https://bank.example/\nChanges on the page (+ new, - gone; refs not shown are as before):\n+ [150] button "Download"\n- [103] link "Statements"',
			),
		);
		recorder.record("browser_act", { ref: "150", do: "click" }, result("URL: https://bank.example/"));
		recorder.record("browser_act", { ref: "104", do: "click" }, result("No such element", true));
		recorder.record("browser_act", { ref: "999", do: "click" }, result("URL: https://bank.example/"));
		recorder.record("browser_act", { ref: "104", do: "type", text: "hunter2" }, result("URL: https://bank.example/"));
		recorder.record(
			"browser_act",
			{ ref: "104", do: "type", vaultItem: "v1", field: "password" },
			result("URL: https://bank.example/"),
		);
		recorder.record("browser_act", { ref: "page", do: "scroll", text: "down" }, result("URL: https://bank.example/"));
		recorder.record("browser_page", { action: "wait", text: "Done" }, result("URL: https://bank.example/"));
		recorder.record("browser_snapshot", {}, result(view(200)));
		const steps = recorder.steps();
		expect(steps.map(stepLine)).toEqual([
			"open https://bank.example/",
			'type textbox "Search" "march"',
			'click button "Search"',
			'click button "Download"',
			'type textbox "Password" (a secret, filled from the vault)',
			'type textbox "Password" (password from the vault)',
			'scroll the page "down"',
			'wait for "Done"',
		]);
		expect(JSON.stringify(steps)).not.toContain("hunter2");
		recorder.clear();
		expect(recorder.steps()).toEqual([]);
	});

	it("saves under a label, turning typed text the bot names into placeholders", () => {
		const recorder = new StepRecorder();
		recorder.record("browser_navigate", { url: "https://bank.example/" }, result(view(100)));
		recorder.record("browser_act", { ref: "101", do: "type", text: "march statement" }, result("URL: x"));
		const saved = newSavedSteps("  Download   statement ", recorder.steps(), { inputs: { march: "Month" }, now: 5 });
		expect(saved).toMatchObject({
			label: "Download statement",
			site: "bank.example",
			placeholders: ["month"],
			savedAt: 5,
			replays: 0,
		});
		expect("steps" in saved && saved.steps[1]).toMatchObject({ text: "{{month}} statement" });
		expect(newSavedSteps("x", [])).toEqual({ error: expect.stringMatching(/No browser steps/) });
		expect(newSavedSteps(" ", recorder.steps())).toEqual({ error: "Give the steps a label." });
		const list = [saved as SavedSteps];
		expect(findSaved(list, "download STATEMENT")?.label).toBe("Download statement");
		expect(findSaved(list, "statement")?.label).toBe("Download statement");
		expect(findSaved(list, "taxes")).toBeUndefined();
		expect(savedStepsText(list)).toContain("- Download statement (bank.example); needs: month");
		expect(savedStepsText([])).toBeUndefined();
	});

	it("replays through the bot's tools, finding each element again on a page whose refs changed", async () => {
		const calls: { tool: string; args: Record<string, unknown> }[] = [];
		const tool = (name: string, answer: (args: Record<string, unknown>) => ReturnType<typeof result>) =>
			({
				name,
				execute: async (args: Record<string, unknown>) => (calls.push({ tool: name, args }), answer(args)),
			}) as unknown as ToolRegistration;
		const tools = {
			browser_navigate: tool("browser_navigate", () => result(view(500))),
			browser_snapshot: tool("browser_snapshot", () => result(view(500))),
			browser_act: tool("browser_act", (args) =>
				args.ref === "502" || args.ref === "501"
					? result("URL: https://bank.example/\n(The page did not change.)")
					: result("No element", true),
			),
		};
		const recorder = new StepRecorder();
		recorder.record("browser_navigate", { url: "https://bank.example/" }, result(view(100)));
		recorder.record("browser_act", { ref: "101", do: "type", text: "march" }, result("URL: x"));
		recorder.record("browser_act", { ref: "102", do: "click" }, result("URL: x"));
		const saved = newSavedSteps("Search", recorder.steps(), { inputs: { march: "month" } }) as SavedSteps;
		const done = await replaySteps(saved, { month: "april" }, tools);
		expect(done).toMatchObject({ ok: true, ran: 3 });
		expect(calls.map((call) => [call.tool, call.args.ref, call.args.text])).toEqual([
			["browser_navigate", undefined, undefined],
			["browser_act", "501", "april"],
			["browser_act", "502", undefined],
		]);

		calls.length = 0;
		recorder.clear();
		recorder.record("browser_navigate", { url: "https://bank.example/" }, result(view(100)));
		recorder.record("browser_act", { ref: "103", do: "click" }, result("URL: x"));
		const gone = newSavedSteps("Statements", recorder.steps()) as SavedSteps;
		const stopped = await replaySteps(
			gone,
			{},
			{
				...tools,
				browser_navigate: tool("browser_navigate", () =>
					result('URL: https://bank.example/\nTitle: Bank\nElements:\n[7] button "Search"'),
				),
				browser_snapshot: tool("browser_snapshot", () =>
					result('URL: https://bank.example/\nTitle: Bank\nElements:\n[7] button "Search"'),
				),
			},
		);
		expect(stopped).toMatchObject({
			ok: false,
			ran: 1,
			step: 2,
			reason: expect.stringMatching(/link "Statements": that element is not on the page now/),
		});
		expect(calls.map((call) => call.tool)).toEqual(["browser_navigate", "browser_snapshot"]);

		calls.length = 0;
		recorder.clear();
		recorder.record("browser_navigate", { url: "https://bank.example/" }, result(view(100)));
		recorder.record("browser_act", { ref: "104", do: "type", text: "s3cret" }, result("URL: x"));
		recorder.record("browser_act", { ref: "102", do: "click" }, result("URL: x"));
		const signIn = newSavedSteps("Sign in", recorder.steps()) as SavedSteps;
		expect(signIn.placeholders).toEqual([]);
		expect(JSON.stringify(signIn)).not.toContain("s3cret");
		const paused = await replaySteps(signIn, {}, tools);
		expect(paused).toEqual({
			ok: false,
			paused: true,
			ran: 1,
			step: 2,
			ref: "504",
			page: expect.stringContaining("URL: https://bank.example/"),
		});
		calls.length = 0;
		const rest = await replaySteps(signIn, {}, tools, 3);
		expect(rest).toMatchObject({ ok: true, ran: 1 });
		expect(calls.map((call) => [call.tool, call.args.ref])).toEqual([
			["browser_snapshot", undefined],
			["browser_act", "502"],
		]);
	});

	it("says why a check stopped the replay, after our own words", async () => {
		const recorder = new StepRecorder();
		recorder.record("browser_navigate", { url: "https://bank.example/" }, result(view(100)));
		const saved = newSavedSteps("Open", recorder.steps()) as SavedSteps;
		const refusal = refusedWith({
			said: "Not done: the check stopped it. The reason:",
			about: `Odd ${"x".repeat(400)}`,
		});
		const browser_navigate = { execute: async () => refusal } as unknown as ToolRegistration;
		const stopped = await replaySteps(saved, {}, { browser_navigate });
		expect(stopped).toMatchObject({
			ok: false,
			refused: "Not done: the check stopped it. The reason:",
			reason: expect.stringContaining(`Not done: the check stopped it. The reason: Odd ${"x".repeat(296)}`),
		});
	});
});
