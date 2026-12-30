import { ApiError, type ApiClient, type ServerEvent } from "@heygofer/protocol";
import { expect, it, vi } from "vitest";
import type { ThreadSocket } from "../src/client/socket.ts";
import { BotsStore } from "../src/client/store.ts";

it("reloads a loaded file list when its bot has new activity", async () => {
	let emit: (event: ServerEvent) => void = () => {};
	const socket = {
		onEvent: (listener: (event: ServerEvent) => void) => ((emit = listener), () => {}),
	} as unknown as ThreadSocket;
	let loads = 0;
	const store = new BotsStore({} as ApiClient, socket);
	const key = "files:b1:bot-output";
	store.read(key, async () => ({ files: Array.from({ length: loads++ }) }));
	await Promise.resolve();
	expect(loads).toBe(1);
	emit({ kind: "bot-activity", botId: "b1", preview: "hello.txt", at: 1 } as ServerEvent);
	expect(loads).toBe(2);
	emit({ kind: "bot-activity", botId: "b2", preview: "x", at: 2 } as ServerEvent);
	expect(loads).toBe(2);
});

it("reloads a loaded memory list when its bot has new activity (a note it saved, maybe waiting for the owner)", async () => {
	let emit: (event: ServerEvent) => void = () => {};
	const socket = {
		onEvent: (listener: (event: ServerEvent) => void) => ((emit = listener), () => {}),
	} as unknown as ThreadSocket;
	let loads = 0;
	const store = new BotsStore({} as ApiClient, socket);
	store.read("notes:b1", async () => ({ notes: Array.from({ length: loads++ }) }));
	emit({ kind: "bot-activity", botId: "b1", preview: "I drafted a note", at: 1 } as ServerEvent);
	expect(loads).toBe(2);
});

it("reloads every bot's loaded skill list when skills change, so each `/` menu shows a new skill", () => {
	const socket = { onEvent: () => () => {} } as unknown as ThreadSocket;
	const store = new BotsStore({} as ApiClient, socket);
	const loads: string[] = [];
	for (const key of ["skills:all", "skills:b1", "skills:b2", "notes:b1"])
		store.read(key, async () => void loads.push(key));
	loads.length = 0;
	store.reloadAll("skills:");
	expect(loads.sort()).toEqual(["skills:all", "skills:b1", "skills:b2"]);
});

it("tries a read again after a passing failure, and takes a refusal as the answer", async () => {
	vi.useFakeTimers();
	try {
		const socket = { onEvent: () => () => {} } as unknown as ThreadSocket;
		const store = new BotsStore({} as ApiClient, socket);
		let calls = 0;
		store.read("models", async () => {
			calls++;
			if (calls < 3) throw new ApiError(200, "bad_response", "The answer was cut off.");
			return { models: ["m"] };
		});
		await vi.advanceTimersByTimeAsync(5_000);
		expect(calls).toBe(3);
		expect(store.peek("models")).toEqual({ models: ["m"] });
		let refused = 0;
		store.read("bot:x", async () => {
			refused++;
			throw new ApiError(404, "not_found");
		});
		await vi.advanceTimersByTimeAsync(10_000);
		expect(refused).toBe(1);
	} finally {
		vi.useRealTimers();
	}
});

it("reads every loaded screen again after a reconnect, except what never changes", () => {
	let ready: (resumed: boolean) => void = () => {};
	const socket = {
		onEvent: () => () => {},
		onReady: (listener: (resumed: boolean) => void) => ((ready = listener), () => {}),
	} as unknown as ThreadSocket;
	const store = new BotsStore({} as ApiClient, socket);
	const loads: string[] = [];
	for (const key of ["pages", "routines:all", "usage", "link:https://example.com", "file:f1"])
		store.read(key, async () => void loads.push(key));
	loads.length = 0;
	ready(false);
	expect(loads).toEqual([]);
	ready(true);
	expect(loads.sort()).toEqual(["pages", "routines:all", "usage"]);
});

it("reloads every view of routines when the server says they changed", () => {
	let emit: (event: ServerEvent) => void = () => {};
	const socket = {
		onEvent: (listener: (event: ServerEvent) => void) => ((emit = listener), () => {}),
	} as unknown as ThreadSocket;
	const store = new BotsStore({} as ApiClient, socket);
	const loads: string[] = [];
	for (const key of [
		"routines:b1",
		"routines:all",
		"routine:rt1",
		"routine-calendar:month:1",
		"runs:routine:rt1",
		"notes:b1",
	])
		store.read(key, async () => void loads.push(key));
	loads.length = 0;
	emit({ kind: "routines", botId: "b1" } as ServerEvent);
	expect(loads.sort()).toEqual([
		"routine-calendar:month:1",
		"routine:rt1",
		"routines:all",
		"routines:b1",
		"runs:routine:rt1",
	]);
});

it("reloads a bot's open work, saved steps and the shared memory when the bot has new activity", () => {
	let emit: (event: ServerEvent) => void = () => {};
	const socket = {
		onEvent: (listener: (event: ServerEvent) => void) => ((emit = listener), () => {}),
	} as unknown as ThreadSocket;
	const store = new BotsStore({} as ApiClient, socket);
	const loads: string[] = [];
	for (const key of ["open-work:b1", "saved-steps:b1", "memory:shared", "open-work:b2"])
		store.read(key, async () => void loads.push(key));
	loads.length = 0;
	emit({ kind: "bot-activity", botId: "b1", preview: "Done", at: 1 } as ServerEvent);
	expect(loads.sort()).toEqual(["memory:shared", "open-work:b1", "saved-steps:b1"]);
});

it("shows a change at once, sends quick changes in order, and reads the list again only after the last", async () => {
	const socket = { onEvent: () => () => {} } as unknown as ThreadSocket;
	const store = new BotsStore({} as ApiClient, socket);
	let server = ["a", "b", "c"];
	let reads = 0;
	store.read("rules", async () => (reads++, server));
	await vi.waitFor(() => expect(store.peek("rules")).toEqual(["a", "b", "c"]));
	const answers: (() => void)[] = [];
	const without = (rule: string) => {
		const next = store.peek<string[]>("rules")!.filter((one) => one !== rule);
		return store.save<string[]>(
			"rules",
			() => next,
			() => new Promise<void>((resolve) => answers.push(() => ((server = next), resolve()))),
		);
	};
	store.reload("rules");
	const saves = Promise.all([without("a"), without("b")]);
	expect(store.peek("rules")).toEqual(["c"]);
	await vi.waitFor(() => expect(answers).toHaveLength(1));
	store.reload("rules");
	expect(reads).toBe(2);
	expect(store.peek("rules")).toEqual(["c"]);
	answers[0]!();
	await vi.waitFor(() => expect(answers).toHaveLength(2));
	answers[1]!();
	await saves;
	expect(server).toEqual(["c"]);
	expect(reads).toBe(3);
	expect(store.peek("rules")).toEqual(["c"]);
});

it("goes back to what the server has when it refuses a change", async () => {
	const socket = { onEvent: () => () => {} } as unknown as ThreadSocket;
	const store = new BotsStore({} as ApiClient, socket);
	store.read("rules", async () => ["a"]);
	await vi.waitFor(() => expect(store.peek("rules")).toEqual(["a"]));
	await expect(
		store.save<string[]>(
			"rules",
			() => [],
			() => Promise.reject(new Error("refused")),
		),
	).rejects.toThrow("refused");
	await vi.waitFor(() => expect(store.peek("rules")).toEqual(["a"]));
});
