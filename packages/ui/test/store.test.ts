import { ApiError, type ApiClient, type Bot, type ServerEvent } from "@heygofer/protocol";
import { expect, it, vi } from "vitest";
import type { ThreadSocket } from "../src/client/socket.ts";
import { BOTS, type BotList, BotsStore } from "../src/client/store.ts";
import { withItem } from "../src/framework/lists.ts";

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

it("asks once for what a screen shows first, and again when the screen is opened later", async () => {
	vi.useFakeTimers();
	try {
		const store = new BotsStore({} as ApiClient, { onEvent: () => () => {} } as unknown as ThreadSocket);
		let asked = 0;
		const answers: (() => void)[] = [];
		const open = () => {
			store.read("onboarding", () => {
				asked++;
				return new Promise<void>((resolve) => answers.push(resolve));
			});
			store.reloadOpened("onboarding");
		};
		open();
		expect(asked).toBe(1);
		await vi.advanceTimersByTimeAsync(1_500);
		open();
		expect(asked).toBe(2);
		answers.forEach((answer) => answer());
		await vi.advanceTimersByTimeAsync(0);
		open();
		expect(asked).toBe(3);
	} finally {
		vi.useRealTimers();
	}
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

it("does not add a second row of retries when a failed read is tried again by hand", async () => {
	vi.useFakeTimers();
	try {
		const store = new BotsStore({} as ApiClient, { onEvent: () => () => {} } as unknown as ThreadSocket);
		let calls = 0;
		store.read("models", async () => {
			calls++;
			throw new ApiError(503, "down");
		});
		await vi.advanceTimersByTimeAsync(500);
		store.reload("models");
		await vi.advanceTimersByTimeAsync(60_000);
		expect(calls).toBe(5);
	} finally {
		vi.useRealTimers();
	}
});

it("goes on waiting for a newer try when an older one fails last", async () => {
	const store = new BotsStore({} as ApiClient, { onEvent: () => () => {} } as unknown as ThreadSocket);
	const answers: { give: (data: unknown) => void; fail: (error: Error) => void }[] = [];
	const entry = store.read("home", () => new Promise((give, fail) => void answers.push({ give, fail })));
	store.reload("home");
	answers[0]!.fail(new ApiError(404, "not_found"));
	await Promise.resolve();
	await Promise.resolve();
	expect(entry.error).toBeUndefined();
	expect(entry.pending).toBeDefined();
	answers[1]!.give("loaded");
	await vi.waitFor(() => expect(store.peek("home")).toBe("loaded"));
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
	const without = (rule: string) =>
		store.save<string[]>(
			"rules",
			(rules) => rules.filter((one) => one !== rule),
			(next) => new Promise<void>((resolve) => answers.push(() => ((server = next), resolve()))),
		);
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

it("keeps a newer mark when an event or an answer from before it comes late, and takes the rest of it", async () => {
	let emit: (event: ServerEvent) => void = () => {};
	const socket = {
		onEvent: (listener: (event: ServerEvent) => void) => ((emit = listener), () => {}),
	} as unknown as ThreadSocket;
	const store = new BotsStore({} as ApiClient, socket);
	const marked = (id: string, unread: number, unreadRev: number, name = "Old") => ({ id, name, unread, unreadRev });
	store.read(BOTS, async () => ({ bots: [marked("b1", 1, 3)], groups: [marked("g1", 1, 3)], sections: [], pins: [] }));
	await new Promise((resolve) => setTimeout(resolve));
	const shown = () => {
		const { bots, groups } = store.peek<BotList>(BOTS)!;
		return [...bots, ...groups].map(({ name, unread }) => [name, unread]);
	};
	const send = (event: unknown) => emit(event as ServerEvent);
	send({ kind: "bot", bot: marked("b1", 0, 2, "New") });
	send({ kind: "group", group: marked("g1", 0, 2, "New") });
	send({ kind: "bot-status", botId: "b1", unread: 2, unreadRev: 1 });
	expect(shown()).toEqual([
		["New", 1],
		["New", 1],
	]);
	send({ kind: "bot-status", botId: "b1", needsYou: true });
	send({ kind: "bot-status", botId: "b1", unread: 2, unreadRev: 4 });
	send({ kind: "group", group: marked("g1", 0, 4, "New") });
	expect(shown()).toEqual([
		["New", 2],
		["New", 0],
	]);
	store.set<BotList>(
		BOTS,
		(list) =>
			list && ({ ...list, bots: [marked("b1", 1, 3, "Renamed")], groups: [marked("g1", 3, 3, "Renamed")] } as BotList),
	);
	expect(shown()).toEqual([
		["Renamed", 2],
		["Renamed", 0],
	]);
});

it("keeps a mark that changed while the list was being read", async () => {
	let emit: (event: ServerEvent) => void = () => {};
	const socket = {
		onEvent: (listener: (event: ServerEvent) => void) => ((emit = listener), () => {}),
	} as unknown as ThreadSocket;
	const store = new BotsStore({} as ApiClient, socket);
	const server = { bot: 0, group: 3 };
	const list = () => ({
		bots: [{ id: "b1", unread: server.bot }],
		groups: [{ id: "g1", unread: server.group }],
		sections: [],
		pins: [],
	});
	const answers: (() => void)[] = [];
	store.read(BOTS, () => {
		const now = list();
		return new Promise((answer) => answers.push(() => answer(now)));
	});
	const settled = () => new Promise((resolve) => setTimeout(resolve));
	answers.shift()!();
	await settled();
	const shown = () => {
		const { bots, groups } = store.peek<BotList>(BOTS)!;
		return [bots[0]!.unread, groups[0]!.unread];
	};
	for (const [event, expected] of [
		[{ kind: "bot-status", botId: "b1", unread: 1 }, [1, 3]],
		[{ kind: "group", group: { id: "g1", unread: 0 } }, [1, 0]],
	] as const) {
		store.reload(BOTS);
		[server.bot, server.group] = expected;
		emit(event as unknown as ServerEvent);
		expect(shown()).toEqual(expected);
		while (answers.length > 0) answers.shift()!();
		await settled();
		expect(shown()).toEqual(expected);
	}
	emit({ kind: "bot-status", botId: "b1", unread: 2 } as ServerEvent);
	expect(answers).toHaveLength(0);
});

it("keeps a newer mark when a read of the list from before it answers, and takes the rest of that answer", async () => {
	let emit: (event: ServerEvent) => void = () => {};
	const socket = {
		onEvent: (listener: (event: ServerEvent) => void) => ((emit = listener), () => {}),
	} as unknown as ThreadSocket;
	const store = new BotsStore({} as ApiClient, socket);
	const answers: ((name: string, unread: number, unreadRev: number) => void)[] = [];
	store.read(
		BOTS,
		() =>
			new Promise((answer) =>
				answers.push((name, unread, unreadRev) =>
					answer({ bots: [{ id: "b1", name, unread, unreadRev }], groups: [], sections: [], pins: [] }),
				),
			),
	);
	const settled = () => new Promise((resolve) => setTimeout(resolve));
	const shown = () => store.peek<BotList>(BOTS)!.bots.map(({ name, unread }) => [name, unread]);
	answers.shift()!("Old", 0, 6);
	await settled();
	store.reload(BOTS);
	emit({ kind: "bot-status", botId: "b1", unread: 1, unreadRev: 7 });
	answers.shift()!("Renamed", 0, 6);
	await settled();
	expect(shown()).toEqual([["Renamed", 1]]);
	answers.shift()!("Renamed", 0, 8);
	await settled();
	expect(shown()).toEqual([["Renamed", 0]]);
});

it("shows a change of an archived bot's mark in the list of archived bots", async () => {
	let emit: (event: ServerEvent) => void = () => {};
	const socket = {
		onEvent: (listener: (event: ServerEvent) => void) => ((emit = listener), () => {}),
	} as unknown as ThreadSocket;
	const store = new BotsStore({} as ApiClient, socket);
	store.read("bots:archived", async () => ({
		bots: [{ id: "b1", unread: 1 }],
		groups: [],
		sections: [],
		pins: [],
	}));
	await new Promise((resolve) => setTimeout(resolve));
	emit({ kind: "bot-status", botId: "b1", unread: 0, unreadRev: 3 });
	emit({ kind: "bot-status", botId: "b1", unread: 1, unreadRev: 2 });
	expect(store.peek<BotList>("bots:archived")!.bots[0]!.unread).toBe(0);
});

it("works out a chat's bots once for each list, without writing out their instructions", () => {
	const store = new BotsStore({} as ApiClient, { onEvent: () => () => {} } as unknown as ThreadSocket);
	const bot = (unread: number, disabledTools: string[]) =>
		({ id: "b1", instructions: "Be kind.", unread, disabledTools }) as unknown as Bot;
	const before = store.chatBots([bot(0, ["web"])]);
	const list = [bot(1, ["web"])];
	const write = vi.spyOn(JSON, "stringify");
	expect(store.chatBots(list)).toBe(before);
	expect(write.mock.calls.flat()).not.toContainEqual(expect.objectContaining({ instructions: "Be kind." }));
	write.mockClear();
	expect(store.chatBots(list)).toBe(before);
	expect(write).not.toHaveBeenCalled();
	write.mockRestore();
	expect(store.chatBots([bot(1, ["web", "mail"])]).get("b1")!.disabledTools).toEqual(["web", "mail"]);
});

it("keeps every quick change when the server's event about the first one comes in between", async () => {
	let emit: (event: ServerEvent) => void = () => {};
	const socket = {
		onEvent: (listener: (event: ServerEvent) => void) => ((emit = listener), () => {}),
	} as unknown as ThreadSocket;
	const store = new BotsStore({} as ApiClient, socket);
	const bot = (disabledTools: string[]) => ({ id: "b1", disabledTools }) as unknown as Bot;
	let server: string[] = [];
	store.read<BotList>(BOTS, async () => ({ bots: [bot(server)], groups: [], sections: [], pins: [] }));
	const off = () => store.peek<BotList>(BOTS)?.bots[0]?.disabledTools;
	await vi.waitFor(() => expect(off()).toEqual([]));
	const answers: (() => void)[] = [];
	const turnOff = (tool: string) =>
		store.save<BotList>(
			BOTS,
			(list) => ({ ...list, bots: list.bots.map((b) => bot(withItem(b.disabledTools ?? [], tool, true))) }),
			(list) =>
				new Promise<void>((resolve) =>
					answers.push(() => {
						server = list.bots[0]!.disabledTools ?? [];
						emit({ kind: "bot", bot: bot(server) });
						resolve();
					}),
				),
		);
	const saves = [turnOff("one"), turnOff("two")];
	await vi.waitFor(() => expect(answers).toHaveLength(1));
	answers[0]!();
	expect(off()).toEqual(["one", "two"]);
	saves.push(turnOff("three"));
	expect(off()).toEqual(["one", "two", "three"]);
	await vi.waitFor(() => expect(answers).toHaveLength(2));
	answers[1]!();
	await vi.waitFor(() => expect(answers).toHaveLength(3));
	answers[2]!();
	await Promise.all(saves);
	expect(server).toEqual(["one", "two", "three"]);
	expect(off()).toEqual(["one", "two", "three"]);
});

it("keeps a saved change when the server's event about an older one comes late", async () => {
	let emit: (event: ServerEvent) => void = () => {};
	const socket = {
		onEvent: (listener: (event: ServerEvent) => void) => ((emit = listener), () => {}),
	} as unknown as ThreadSocket;
	const store = new BotsStore({} as ApiClient, socket);
	const bot = (disabledTools: string[]) => ({ id: "b1", disabledTools }) as unknown as Bot;
	let server: string[] = [];
	store.read<BotList>(BOTS, async () => {
		const read = { bots: [bot(server)], groups: [], sections: [], pins: [] };
		await new Promise((done) => setTimeout(done, 5));
		return read;
	});
	await vi.waitFor(() => expect(store.peek(BOTS)).toBeDefined());
	const turnOff = (tool: string) =>
		store.save<BotList>(
			BOTS,
			(list) => ({ ...list, bots: list.bots.map((b) => bot(withItem(b.disabledTools ?? [], tool, true))) }),
			async (list) => void (server = list.bots[0]!.disabledTools ?? []),
		);
	await Promise.all([turnOff("one"), turnOff("two")]);
	emit({ kind: "bot", bot: bot(["one"]) });
	await turnOff("three");
	expect(server).toEqual(["one", "two", "three"]);
});

it("does not send a refused change again with the next one", async () => {
	const store = new BotsStore({} as ApiClient, { onEvent: () => () => {} } as unknown as ThreadSocket);
	let server = ["old"];
	store.read("rules", async () => server);
	await vi.waitFor(() => expect(store.peek("rules")).toEqual(["old"]));
	const refused = store.save<string[]>(
		"rules",
		(rules) => withItem(rules, "mail.send", true),
		() => Promise.reject(new Error("refused")),
	);
	const removed = store.save<string[]>(
		"rules",
		(rules) => withItem(rules, "old", false),
		async (next) => void (server = next),
	);
	expect(store.peek("rules")).toEqual(["mail.send"]);
	await expect(refused).rejects.toThrow("refused");
	await removed;
	expect(server).toEqual([]);
	expect(store.peek("rules")).toEqual([]);
});

it("goes on to the next change when one is never answered, and says so", async () => {
	vi.useFakeTimers();
	try {
		const store = new BotsStore({} as ApiClient, { onEvent: () => () => {} } as unknown as ThreadSocket);
		store.read("rules", async () => ["a", "b"]);
		await vi.advanceTimersByTimeAsync(0);
		const stuck = store.save<string[]>(
			"rules",
			(rules) => withItem(rules, "a", false),
			() => new Promise(() => {}),
		);
		const said = expect(stuck).rejects.toThrow("The server did not answer");
		const sent: string[][] = [];
		const next = store.save<string[]>(
			"rules",
			(rules) => withItem(rules, "b", false),
			async (rules) => void sent.push(rules),
		);
		await vi.advanceTimersByTimeAsync(31_000);
		await said;
		await next;
		expect(sent).toEqual([["a"]]);
	} finally {
		vi.useRealTimers();
	}
});

it("reads the list again when the answer to a change that ran out of time comes after all", async () => {
	vi.useFakeTimers();
	try {
		const store = new BotsStore({} as ApiClient, { onEvent: () => () => {} } as unknown as ThreadSocket);
		let server = ["a"];
		store.read("rules", async () => server);
		await vi.advanceTimersByTimeAsync(0);
		const slow = store.save<string[]>(
			"rules",
			(rules) => withItem(rules, "b", true),
			(next) => new Promise<void>((done) => setTimeout(() => done(void (server = next)), 35_000)),
		);
		const said = expect(slow).rejects.toThrow("may not be saved");
		await vi.advanceTimersByTimeAsync(31_000);
		await said;
		expect(store.peek("rules")).toEqual(["a"]);
		await vi.advanceTimersByTimeAsync(5_000);
		expect(store.peek("rules")).toEqual(["a", "b"]);
	} finally {
		vi.useRealTimers();
	}
});

it("drops typed text only when the save it was sent with is done and it is still the same", async () => {
	const { typed } = new BotsStore({} as ApiClient, { onEvent: () => () => {} } as unknown as ThreadSocket);
	let done = () => {};
	const save = () => new Promise<void>((resolve) => (done = resolve));
	typed.set("rules", "X");
	const first = typed.keep("rules", "X", save());
	expect(typed.saving("rules")).toBe(true);
	typed.set("rules", "Y");
	done();
	await first;
	expect(typed.saving("rules")).toBe(false);
	expect(typed.get("rules")).toBe("Y");
	const second = typed.keep("rules", "Y", save());
	done();
	await second;
	expect(typed.get("rules")).toBeUndefined();
	await expect(typed.keep("rules", "Y", Promise.reject(new Error("refused")))).rejects.toThrow("refused");
	expect(typed.saving("rules")).toBe(false);
});

it("does not tell every screen about each key typed in a box that waits to be saved", () => {
	const store = new BotsStore({} as ApiClient, { onEvent: () => () => {} } as unknown as ThreadSocket);
	const before = store.snapshot();
	store.typed.set("rules", "Never");
	expect(store.typed.get("rules")).toBe("Never");
	expect(store.snapshot()).toBe(before);
});

it("refuses a change to a list that has not loaded", async () => {
	const store = new BotsStore({} as ApiClient, { onEvent: () => () => {} } as unknown as ThreadSocket);
	store.read("rules", () => new Promise(() => {}));
	const sent = vi.fn(async () => {});
	await expect(store.save<string[]>("rules", (rules) => rules, sent)).rejects.toThrow("not loaded");
	expect(sent).not.toHaveBeenCalled();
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
