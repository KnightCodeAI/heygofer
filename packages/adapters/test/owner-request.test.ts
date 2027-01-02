import { ROUTINE_RUN_ENTRY } from "@heygofer/core/threads";
import { AssistantEntry, UserEntry } from "@knightcode/durable";
import { expect, it } from "vitest";
import { ownerRequest } from "../src/bots/finish-check.ts";
import type { RunningBot } from "../src/runs/runner.ts";

const said = (id: number, kind: string, text: string) => ({
	id,
	kind,
	model: [{ content: [{ type: "text", text }], timestamp: id }],
});
const botThatSaid = (entries: ReturnType<typeof said>[]) => {
	const newestFirst = entries.toReversed();
	return {
		harness: { root: async () => ({ entries: async () => ({ items: newestFirst }) }) },
	} as unknown as RunningBot;
};

it("leaves out what was written after the turn that is settled", async () => {
	const report = said(2, AssistantEntry.kind, "The price fell.");
	const next = [said(3, UserEntry.kind, "Is the plan ready?"), said(4, AssistantEntry.kind, "Let me look.")];
	const routine = { ...said(1, UserEntry.kind, ""), kind: ROUTINE_RUN_ENTRY };
	expect(
		(await ownerRequest(botThatSaid([routine, report, ...next]), { since: 0 as never, until: 4 }))?.replies,
	).toEqual([{ id: 4, text: "Let me look." }]);
	expect(await ownerRequest(botThatSaid([routine, report, ...next]), { since: 0 as never, until: 2 })).toBeUndefined();
	const joined = said(0, UserEntry.kind, "Is the plan ready?");
	expect(
		(await ownerRequest(botThatSaid([joined, report, ...next]), { since: 0 as never, until: 2 }))?.replies,
	).toEqual([{ id: 2, text: "The price fell." }]);
});

it("reads a routine's run back in small pages, only as far as the owner's words", async () => {
	const run = [
		...Array.from({ length: 200 }, (_, index) => said(index, AssistantEntry.kind, "before")),
		said(200, UserEntry.kind, "Is the plan ready?"),
		...Array.from({ length: 79 }, (_, index) => said(201 + index, AssistantEntry.kind, `step ${index}`)),
		said(280, AssistantEntry.kind, "The plan is ready."),
	].reverse();
	const asked: number[] = [];
	const root = {
		entries: async (_query: unknown, limit: number, from = 0) => {
			asked.push(limit);
			const next = from + limit;
			return { items: run.slice(from, next), ...(next < run.length ? { next } : {}) };
		},
	};
	const bot = { harness: { root: async () => root } } as unknown as RunningBot;
	expect((await ownerRequest(bot, { since: 0 as never }))?.replies.at(-1)).toEqual({
		id: 280,
		text: "The plan is ready.",
	});
	expect(asked).toEqual([60, 60]);
});
