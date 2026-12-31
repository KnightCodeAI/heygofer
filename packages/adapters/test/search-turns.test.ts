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
