import type pg from "pg";
import { afterEach, expect, it, vi } from "vitest";
import type { SocketHub } from "../src/sockets/hub.ts";
import { uiSocket } from "../src/sockets/ui-socket.ts";

afterEach(() => vi.restoreAllMocks());

it.each([
	["too long to read", { type: "submit", botId: "b1", text: "a".repeat(100_001), requestId: "r1" }, "bad_frame"],
	["for a group that is gone", { type: "submit", groupId: "g1", text: "hi", requestId: "r1" }, "not_found"],
	["for a card in a group, which has none", { type: "answer", groupId: "open", entryId: "e1", value: "yes", requestId: "r1" }, "failed"],
	["for a group it cannot look up", { type: "submit", groupId: "broken", text: "hi", requestId: "r1" }, "failed"],
	["the bot takes no messages for now", { type: "submit", botId: "paused", text: "hi", requestId: "r1" }, "held"],
	["that fails", { type: "submit", botId: "b1", text: "hi", requestId: "r1" }, "failed"],
])("names the message it refuses: one %s", async (_, frame, code) => {
	const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
	const said: unknown[] = [];
	const socket = uiSocket(
		{ send: (text) => void said.push(JSON.parse(text)), close: () => undefined },
		{
			pool: { connect: async () => ({ query: async () => ({ rows: [{ seq: 0 }] }), release: () => undefined }) } as unknown as pg.Pool,
			hub: { join: () => undefined } as unknown as SocketHub,
			verifyTicket: async () => ({ accountId: "a1", sessionId: "s1" }),
			handle: async (_, botId) => {
				if (botId === "paused") return false;
				throw new Error("no database");
			},
			isNotFound: () => false,
			open: async () => undefined,
			groups: {
				view: async (_, groupId) => {
					if (groupId === "broken") throw new Error("no database");
					return groupId === "open" ? { entries: [], running: false, hasEarlier: false } : undefined;
				},
				submit: async () => undefined,
				stop: async () => undefined,
			},
		},
	);
	await socket.message(JSON.stringify({ type: "auth", ticket: "good" }));
	await socket.message(JSON.stringify(frame));
	expect(said.at(-1)).toMatchObject({ type: "error", code, requestId: "r1" });
	expect(logged).toHaveBeenCalledTimes(code === "failed" ? 1 : 0);
});
