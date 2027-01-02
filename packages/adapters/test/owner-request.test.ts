import { AssistantEntry, UserEntry } from "@knightcode/durable";
import { expect, it } from "vitest";
import { ownerRequest } from "../src/bots/finish-check.ts";
import type { RunningBot } from "../src/runs/runner.ts";

const said = (id: number, kind: string, text: string) => ({ id, kind, model: [{ content: [{ type: "text", text }] }] });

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
	expect((await ownerRequest(bot, 0 as never))?.replies.at(-1)).toEqual({
		id: 280,
		text: "The plan is ready.",
	});
	expect(asked).toEqual([60, 60]);
});
