import type { Database } from "@heygofer/ports";
import { expect, it } from "vitest";
import { HistoryIndex } from "../src/memory/index.ts";

function slowDatabase() {
	const open: { finish: () => void; fail: (error: Error) => void }[] = [];
	const state = { started: 0, running: 0, most: 0 };
	const account = async () => {
		state.started++;
		state.most = Math.max(state.most, ++state.running);
		try {
			await new Promise<void>((finish, fail) => open.push({ finish, fail }));
		} finally {
			state.running--;
		}
		return { rows: [] };
	};
	return { database: { account } as unknown as Database, open, state };
}

const settled = () => new Promise((resolve) => setImmediate(resolve));

const searchIn = (database: Database, accountId: string, bot: string, signal?: AbortSignal) =>
	new HistoryIndex(database, accountId, bot, async () => {
		throw new Error("not read for a later page");
	}).search({ query: "lisbon", cursor: "10:99" }, signal);

it("runs at most three searches of old messages at a time, whichever bot asks", async () => {
	const { database, open, state } = slowDatabase();
	const search = (bot: string, signal?: AbortSignal) => searchIn(database, `account of ${bot}`, bot, signal);
	const stopped = new AbortController();
	const searches = [
		...["a", "a", "b", "c"].map((bot) => search(bot)),
		search("d", stopped.signal),
		...["e", "f"].map((bot) => search(bot)),
	];
	const results = Promise.allSettled(searches);
	await settled();
	expect(state).toEqual({ started: 3, running: 3, most: 3 });
	stopped.abort();
	open.shift()!.fail(new Error("canceling statement due to statement timeout"));
	await settled();
	expect(state.started).toBe(4);
	while (open.length > 0) {
		open.shift()!.finish();
		await settled();
	}
	expect((await results).map(({ status }) => status)).toEqual([
		"rejected",
		"fulfilled",
		"fulfilled",
		"fulfilled",
		"rejected",
		"fulfilled",
		"fulfilled",
	]);
	expect(state).toEqual({ started: 6, running: 0, most: 3 });
	const later = ["g", "h", "i", "j"].map((bot) => search(bot));
	await settled();
	expect(state.running).toBe(3);
	while (open.length > 0) {
		open.shift()!.finish();
		await settled();
	}
	await Promise.all(later);
});

it("keeps a place for the searches of other accounts when one account has many", async () => {
	const { database, open, state } = slowDatabase();
	const answered: string[] = [];
	const ask = (accountId: string, count: number) =>
		Array.from({ length: count }, (_, bot) =>
			searchIn(database, accountId, `${accountId}-${bot}`).then(() => answered.push(accountId)),
		);
	const searches = ask("a", 5);
	await settled();
	expect(state.running).toBe(2);
	searches.push(...ask("b", 1));
	await settled();
	expect(state.running).toBe(3);
	searches.push(...ask("c", 3), ...ask("d", 1));
	while (open.length > 0) {
		open.shift()!.finish();
		await settled();
	}
	await Promise.all(searches);
	expect(answered.join("")).toBe("aabcadcaca");
	expect(state).toEqual({ started: 10, running: 0, most: 3 });
});

it("lets a stopped search leave the queue at once, without a turn of its account", async () => {
	const { database, open, state } = slowDatabase();
	const running = ["a", "b", "c"].map((account) => searchIn(database, account, account));
	await settled();
	const stopped = new AbortController();
	const ended: string[] = [];
	const waiting = searchIn(database, "d", "d-1", stopped.signal).catch((error: Error) => ended.push(error.message));
	const next = [searchIn(database, "d", "d-2"), searchIn(database, "e", "e")];
	await settled();
	stopped.abort(new Error("stopped by the owner"));
	await settled();
	expect(ended).toEqual(["stopped by the owner"]);
	expect(state).toEqual({ started: 3, running: 3, most: 3 });
	await expect(searchIn(database, "f", "f", stopped.signal)).rejects.toThrow("stopped by the owner");
	while (open.length > 0) {
		open.shift()!.finish();
		await settled();
	}
	await Promise.all([...running, waiting, ...next]);
	expect(state).toEqual({ started: 5, running: 0, most: 3 });
});
