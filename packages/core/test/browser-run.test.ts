import { loadQuickJSWasm } from "@knightcode/codemode";
import { InlineCodemodeSandbox } from "@knightcode/codemode/portable";
import { defineTool, type ToolRegistration } from "@knightcode/durable";
import { obj, opt, str } from "@knightcode/schema";
import { describe, expect, it } from "vitest";
import { END_TURN } from "../src/actions/action-tools.ts";
import { BROWSER_RUN_STEPS, browserRunTool, findRef } from "../src/computers/browser-run.ts";
import { ownWords } from "../src/web/own-words.ts";

const PAGE =
	'URL: https://shop.example/\nTitle: Shop\nElements:\n[11] searchbox "Search products"\n[12] button "Search"';

type ToolAnswer = {
	text: string;
	isError?: boolean;
	control?: typeof END_TURN;
	details?: Record<string, { first: number; last: number }>;
};

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function tools(
	answer: (name: string, args: Record<string, unknown>) => ToolAnswer | Promise<ToolAnswer> = () => ({ text: PAGE }),
	options?: { timeoutMs?: number; settleMs?: number },
) {
	const calls: string[] = [];
	const sandboxDone = deferred<void>();
	const stopProgram = new AbortController();
	const make = (name: string): ToolRegistration =>
		defineTool({
			name,
			description: name,
			parameters: obj({ url: opt(str()), ref: opt(str()), do: opt(str()), text: opt(str()), action: opt(str()) }),
			execute: async (args) => {
				calls.push(`${name} ${JSON.stringify(args)}`);
				const { text, isError, control, details } = await answer(name, args as Record<string, unknown>);
				return {
					output: [{ type: "text" as const, text }],
					...(isError ? { isError } : {}),
					...(control ? { control } : {}),
					...(details ? { details } : {}),
				};
			},
		}) as ToolRegistration;
	const held = {
		browser_navigate: make("browser_navigate"),
		browser_snapshot: make("browser_snapshot"),
		browser_act: make("browser_act"),
		browser_page: make("browser_page"),
	};
	const run = browserRunTool(
		() => held,
		(globals) => {
			const inner = new InlineCodemodeSandbox({ wasm: loadQuickJSWasm(), globals });
			return {
				execute: async (script, runOptions) => {
					const result = await inner.execute(script, {
						...runOptions,
						signal: AbortSignal.any([runOptions.signal, stopProgram.signal]),
					});
					setTimeout(() => sandboxDone.resolve(), 0);
					return result;
				},
				close: () => inner.close(),
			};
		},
		options,
	);
	const execute = async (script: string) =>
		(await (
			run.execute as (
				args: unknown,
				...rest: unknown[]
			) => Promise<{ output: { text: string }[]; isError?: boolean; control?: unknown }>
		)({ script }, undefined, undefined)) ?? { output: [] };
	const timeOut = () => stopProgram.abort(new Error("Execution timed out"));
	return { calls, sandboxDone: sandboxDone.promise, timeOut, execute };
}

describe("browser_run", () => {
	it("runs a program's page calls through the bot's tools and gives back its value", async () => {
		const { calls, execute } = tools();
		const result = await execute(`
			await page.open("https://shop.example/");
			const box = await page.find("search products");
			await page.type(box, "lamp");
			await page.press(box, "Enter");
			console.log("searched");
			return { box, tabs: (await page.tabs()).length > 0 };
		`);
		expect(result.isError).toBeUndefined();
		expect(calls).toEqual([
			'browser_navigate {"url":"https://shop.example/"}',
			'browser_act {"ref":"11","do":"type","text":"lamp"}',
			'browser_act {"ref":"11","do":"press","text":"Enter"}',
			'browser_page {"action":"tabs"}',
		]);
		expect(result.output[0]!.text).toContain("Ran 4 page calls.");
		expect(result.output[0]!.text).toContain("searched");
		expect(result.output[0]!.text).toContain('"box": "11"');
	});

	it("ends with the page when the program returns nothing", async () => {
		const { execute } = tools();
		const result = await execute(`await page.open("https://shop.example/");`);
		expect(result.output[0]!.text).toContain("The page now:");
		expect(result.output[0]!.text).toContain("Search products");
	});

	it("throws a failed step where the program can catch it, and stops at one it does not", async () => {
		const { calls, execute } = tools((name) =>
			name === "browser_act"
				? { text: "That ref is from an older version of the page.", isError: true }
				: { text: PAGE },
		);
		const caught = await execute(`
			try { await page.click("99"); } catch (error) { return "caught: " + error.message; }
		`);
		expect(caught.output[0]!.text).toContain("caught: That ref is from an older version");
		const stopped = await execute(
			`await page.open("https://shop.example/"); await page.click("99"); await page.open("https://never.example/");`,
		);
		expect(stopped.isError).toBe(true);
		expect(stopped.output[0]!.text).toContain("The program stopped");
		expect(calls.some((call) => call.includes("never.example"))).toBe(false);
	});

	it("stops at a step that waits for the owner and ends the turn", async () => {
		const { calls, execute } = tools((name) =>
			name === "browser_navigate" && calls.length > 1
				? { text: "The owner was asked to let you keep using the computer.", control: END_TURN }
				: { text: PAGE },
		);
		const result = await execute(`
			await page.open("https://shop.example/");
			await page.open("https://shop.example/cart");
			await page.open("https://shop.example/never");
		`);
		expect(result.control).toBe(END_TURN);
		expect(result.output.map((part) => part.text).join("\n")).toContain("The owner was asked");
		expect(calls.some((call) => call.includes("/never"))).toBe(false);
	});

	it("still says that an earlier step may have happened when a later one waits for the owner", async () => {
		const doubt = "The step may have happened: look at the page before doing it again.";
		const { execute } = tools((name) => {
			if (name === "browser_act") return { ...ownWords(doubt), text: doubt };
			return name === "browser_navigate"
				? { text: "The owner was asked to let you keep using the computer.", control: END_TURN }
				: { text: PAGE };
		});
		const result = await execute(`
			try { await page.click("12"); } catch {}
			await page.open("https://shop.example/cart");
		`);
		expect(result.control).toBe(END_TURN);
		expect(result.output[0]!.text).toContain(doubt);
	});

	it("says which page calls may have happened, by number and kind, without what the bot typed", async () => {
		const doubt = "The step may have happened: look at the page before doing it again.";
		const { execute } = tools((name) =>
			name === "browser_act" ? { ...ownWords(doubt), text: doubt, isError: true } : { text: PAGE },
		);
		const result = await execute(`
			await page.open("https://shop.example/cart");
			try { await page.click("12"); } catch {}
			try { await page.type("13", "my secret words"); } catch {}
		`);
		expect(result.output[0]!.text).toBe(`Page call 2 (click), call 3 (type): ${doubt}`);
	});

	it("holds the step limit", async () => {
		const { calls, execute } = tools();
		const result = await execute(`for (;;) await page.view();`);
		expect(result.isError).toBe(true);
		expect(result.output[0]!.text).toContain(`More than ${BROWSER_RUN_STEPS} page calls`);
		expect(calls).toHaveLength(BROWSER_RUN_STEPS);
	});

	it("reaches nothing but its page object", async () => {
		const { execute } = tools();
		const result = await execute(`return [typeof fetch, typeof process, typeof require, typeof setTimeout].join(",");`);
		expect(result.output[0]!.text).toContain("undefined,undefined,undefined,undefined");
	});

	it("waits for a slow click on timeout and reports its finished page without aborting it", async () => {
		const clickStarted = deferred<void>();
		const click = deferred<ToolAnswer>();
		const { sandboxDone, timeOut, execute } = tools(
			(name) => {
				if (name === "browser_act") {
					clickStarted.resolve();
					return click.promise;
				}
				return { text: PAGE };
			},
			{ settleMs: 1_000 },
		);
		const running = execute(`await page.open("https://shop.example/"); await page.click("12");`);
		await clickStarted.promise;
		timeOut();
		await sandboxDone;
		click.resolve({ text: "URL: https://shop.example/done\nTitle: Done" });
		const result = await running;
		expect(result.isError).toBe(true);
		expect(result.output[0]!.text).toContain("page.click(12) finished after the program stopped.");
		expect(result.output[0]!.text).toContain("The page now:");
		expect(result.output[0]!.text).toContain("https://shop.example/done");
	});

	it("names a slow click as still running with unknown outcome when it outlasts the settle wait", async () => {
		const clickStarted = deferred<void>();
		const click = deferred<ToolAnswer>();
		const { timeOut, execute } = tools(
			(name) => {
				if (name === "browser_act") {
					clickStarted.resolve();
					return click.promise;
				}
				return { text: PAGE };
			},
			{ settleMs: 30 },
		);
		const running = execute(`await page.open("https://shop.example/"); await page.click("12");`);
		try {
			await clickStarted.promise;
			timeOut();
			const result = await running;
			expect(result.isError).toBe(true);
			expect(result.output.at(-1)!.text).toContain("page.click(12)");
			expect(result.output.at(-1)!.text).toContain("still running");
			expect(result.output.at(-1)!.text).toContain("outcome is unknown");
			expect(result.output.at(-1)!.text).toContain("Last seen page:");
		} finally {
			click.resolve({ text: PAGE });
		}
	});

	it("reports an in-flight call's outcome when another step asks the owner", async () => {
		const settledClickStarted = deferred<void>();
		const settledClick = deferred<ToolAnswer>();
		const settled = tools(
			async (name) => {
				if (name === "browser_act") {
					settledClickStarted.resolve();
					return settledClick.promise;
				}
				await settledClickStarted.promise;
				return { text: "The owner was asked to let you keep using the computer.", control: END_TURN };
			},
			{ settleMs: 1_000 },
		);
		const runningFirst = settled.execute(`
			const clicking = page.click("12");
			await page.open("https://shop.example/next");
			await clicking;
		`);
		await settled.sandboxDone;
		settledClick.resolve({ text: "URL: https://shop.example/submitted\nTitle: Submitted" });
		const first = await runningFirst;
		expect(first.control).toBe(END_TURN);
		const told = first.output.map((part) => part.text).join("\n");
		expect(told).toContain("The owner was asked");
		expect(told).toContain("page.click(12) finished after the program stopped.");
		expect(told).toContain("The page now:");
		expect(told).toContain("https://shop.example/submitted");

		const stuckClickStarted = deferred<void>();
		const stuckClick = deferred<ToolAnswer>();
		const stuck = tools(
			async (name) => {
				if (name === "browser_act") {
					stuckClickStarted.resolve();
					return stuckClick.promise;
				}
				await stuckClickStarted.promise;
				return { text: "The owner was asked to let you keep using the computer.", control: END_TURN };
			},
			{ settleMs: 30 },
		);
		const runningSecond = stuck.execute(`
			const clicking = page.click("12");
			await page.open("https://shop.example/next");
			await clicking;
		`);
		try {
			const second = await runningSecond;
			expect(second.control).toBe(END_TURN);
			const ended = second.output.map((part) => part.text).join("\n");
			expect(ended).toContain("The owner was asked");
			expect(ended).toContain("page.click(12)");
			expect(ended).toContain("still running");
			expect(ended).toContain("outcome is unknown");
		} finally {
			stuckClick.resolve({ text: PAGE });
		}
	});

	it("reports a click's error when it fails after the program ended", async () => {
		const erroredStarted = deferred<void>();
		const errored = deferred<ToolAnswer>();
		const first = tools(
			(name) => {
				if (name === "browser_act") {
					erroredStarted.resolve();
					return errored.promise;
				}
				return { text: PAGE };
			},
			{ settleMs: 1_000 },
		);
		const runningFirst = first.execute(`await page.open("https://shop.example/"); await page.click("12");`);
		await erroredStarted.promise;
		first.timeOut();
		await first.sandboxDone;
		errored.resolve({ text: "Element 12 is no longer on the page.", isError: true });
		const firstResult = await runningFirst;
		expect(firstResult.isError).toBe(true);
		expect(firstResult.output[0]!.text).toContain(
			"page.click(12) ended with an error after the program stopped: Element 12 is no longer on the page.",
		);

		const rejectedStarted = deferred<void>();
		const rejected = deferred<ToolAnswer>();
		const second = tools(
			(name) => {
				if (name === "browser_act") {
					rejectedStarted.resolve();
					return rejected.promise;
				}
				return { text: PAGE };
			},
			{ settleMs: 1_000 },
		);
		const runningSecond = second.execute(`await page.open("https://shop.example/"); await page.click("12");`);
		await rejectedStarted.promise;
		second.timeOut();
		await second.sandboxDone;
		rejected.reject(new Error("bridge closed"));
		const secondResult = await runningSecond;
		expect(secondResult.isError).toBe(true);
		expect(secondResult.output[0]!.text).toContain(
			"page.click(12) ended with an error after the program stopped: bridge closed",
		);
	});

	it("reports an unawaited call on early return without exposing later arguments", async () => {
		const typing = deferred<ToolAnswer>();
		const { execute } = tools(() => typing.promise, { settleMs: 30 });
		const result = await execute(`page.type("11", "secret-password"); return "left early";`);
		try {
			expect(result.output.at(-1)!.text).toContain("page.type(11)");
			expect(result.output.at(-1)!.text).not.toContain("secret-password");
			expect(result.output.at(-1)!.text).toContain("still running");
			expect(result.output.at(-1)!.text).toContain("left early");
		} finally {
			typing.resolve({ text: PAGE });
		}
	});
});

it("finds a ref by part of an element's name, in any case", () => {
	expect(findRef(PAGE, "SEARCH PRO")).toBe("11");
	expect(findRef(PAGE, "button")).toBeNull();
	expect(findRef(PAGE, "")).toBeNull();
});

it("runs a function given to page.evaluate in the page, with its arguments", async () => {
	const { calls, execute } = tools();
	await execute(`
		await page.evaluate(() => document.title);
		await page.evaluate((selector, limit) => document.querySelectorAll(selector).length < limit, "a", 5);
		await page.evaluate("location.href");
	`);
	expect(calls).toEqual([
		'browser_page {"action":"evaluate","script":"(() => document.title)()"}',
		'browser_page {"action":"evaluate","script":"((selector, limit) => document.querySelectorAll(selector).length < limit)(\\"a\\",5)"}',
		'browser_page {"action":"evaluate","script":"location.href"}',
	]);
});

it("keeps the page's own name matching and lets a program name its own page", async () => {
	const { calls, execute } = tools();
	const result = await execute(`
		await page.double_click("11");
		await page.evaluate((a, b) => b, undefined, 5);
		const misspelled = await page.clicks("11").catch((error) => error.message);
		{ const page = 1; }
		return misspelled;
	`);
	expect(calls).toEqual([
		'browser_act {"ref":"11","do":"double_click"}',
		'browser_page {"action":"evaluate","script":"((a, b) => b)(undefined,5)"}',
	]);
	expect(result.output[0]!.text).toContain("page.click");
});

it("returns what a program returns, and runs one that declares its own page", async () => {
	const { execute } = tools();
	const result = await execute(`const page = 1;\nreturn page + 1;`);
	expect(result.isError).toBeUndefined();
	expect(result.output[0]!.text).toContain("2");
});

it("lists the page's calls as before and wraps evaluate in any spelling", async () => {
	const { calls, execute } = tools();
	const result = await execute(`
		await page.EVALUATE(() => 1);
		return { has: "click" in page, keys: Object.keys(page).includes("open") };
	`);
	expect(calls).toEqual(['browser_page {"action":"evaluate","script":"(() => 1)()"}']);
	expect(result.output[0]!.text).toContain('"has": true');
	expect(result.output[0]!.text).toContain('"keys": true');
});

it("lets a program catch an argument evaluate cannot send, and wraps evaluate spelled with punctuation", async () => {
	const { calls, execute } = tools();
	const result = await execute(`
		const loop = {}; loop.self = loop;
		const caught = await page.evaluate((value) => value, loop).catch(() => "caught");
		await page.evaluate_(() => 2);
		return caught;
	`);
	expect(result.output[0]!.text).toContain("caught");
	expect(calls).toEqual(['browser_page {"action":"evaluate","script":"(() => 2)()"}']);
});
