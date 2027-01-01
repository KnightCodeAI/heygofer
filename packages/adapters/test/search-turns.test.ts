import { searchChats } from "@heygofer/adapters";
import { searchInTurn } from "@heygofer/core/memory";
import type { Database } from "@heygofer/ports";
import { expect, it } from "vitest";

it("a search on the screen takes its turn with the bots' searches of old messages", async () => {
	const asked: string[] = [];
	const sql = {
		query: async (text: string) => {
			asked.push(text);
			return { rows: [] };
		},
	};
	const database = {
		account: async (_accountId: string, work: (scope: typeof sql) => Promise<unknown>) => work(sql),
	} as unknown as Database;
	const finish: (() => void)[] = [];
	const bots = [1, 2].map(() => searchInTurn("a", () => new Promise<void>((done) => finish.push(done))));
	const names = { bots: new Map([["b", "Bot"]]), groups: new Map<string, string>() };
	const found = searchChats(database, "a", "lisbon", names);
	const searched = () => asked.some((text) => text.includes("statement_timeout"));
	await new Promise((resolve) => setTimeout(resolve, 50));
	expect(searched()).toBe(false);
	finish[0]!();
	expect(await found).toEqual({ hits: [], more: false, late: false });
	expect(searched()).toBe(true);
	finish[1]!();
	await Promise.all(bots);
});

const names = { bots: new Map([["b", "Bot"]]), groups: new Map<string, string>() };
const answering = (answer: (text: string, values: unknown[]) => Promise<{ rows: unknown[] }>) => {
	const sql = { query: (text: string, values: unknown[] = []) => answer(text, values) };
	return {
		account: async (_accountId: string, work: (scope: typeof sql) => Promise<unknown>) => work(sql),
	} as unknown as Database;
};

it("a search that nobody waits for leaves the queue and asks the database for nothing", async () => {
	let searched = false;
	const database = answering(async (text) => {
		if (text.includes("statement_timeout")) searched = true;
		return { rows: [] };
	});
	const finish: (() => void)[] = [];
	const bots = [1, 2].map(() => searchInTurn("a", () => new Promise<void>((done) => finish.push(done))));
	const typedOn = new AbortController();
	const found = searchChats(database, "a", "lisbon", names, typedOn.signal);
	setTimeout(() => typedOn.abort(new Error("typed on")), 20);
	const late = new Promise((resolve) => setTimeout(resolve, 500, "still waiting"));
	await expect(Promise.race([found, late])).rejects.toThrow("typed on");
	for (const done of finish) done();
	await Promise.all(bots);
	expect(searched).toBe(false);
});

it("a search has one time for all it reads, and says there is more when the time is over", async () => {
	const limits: number[] = [];
	const database = answering(async (text) => {
		const limit = /statement_timeout = (\d+)/.exec(text)?.[1];
		if (limit) limits.push(Number(limit));
		if (!text.includes("history_search h")) return { rows: [] };
		await new Promise((resolve) => setTimeout(resolve, 60));
		if (!text.includes("OFFSET 0")) throw Object.assign(new Error("canceling statement"), { code: "57014" });
		return { rows: Array.from({ length: 500 }, (_, entry) => ({ id: "b", entry, at: 1, headed: null, prompt: true })) };
	});
	expect(await searchChats(database, "a", "lisbon", names)).toEqual({ hits: [], more: true, late: false });
	expect(limits[0]).toBeLessThanOrEqual(5_000);
	expect(limits.at(-1)).toBeLessThanOrEqual(limits[0]! - 50);
});
