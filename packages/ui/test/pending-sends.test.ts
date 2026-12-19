import type { ConversationView, Entry } from "@heygofer/protocol";
import { expect, it } from "vitest";
import { lastSeen, notArrived, waitingRows } from "../src/features/chat/waiting.ts";

const mine = (id: string, sentAs?: string, text = id): Entry => ({
	kind: "message",
	id,
	role: "user",
	text,
	createdAt: 0,
	...(sentAs ? { sentAs } : {}),
});
const reply = (id: string): Entry => ({ kind: "message", id, role: "assistant", text: id, createdAt: 0 });
const row = (id: string, more: { seen?: string; stored?: boolean; text?: string } = {}) => ({
	id,
	text: id,
	at: 0,
	...more,
});
const view = (entries: Entry[], running = false): ConversationView => ({ entries, running, hasEarlier: false });
const drawn = (shown: ConversationView | undefined, rows: ReturnType<typeof row>[]) =>
	waitingRows(shown, rows).map((one) => one.id);

it("stops drawing a message once the chat has it, by the id it was sent with", () => {
	const rows = [row("a", { seen: "m1" }), row("b", { seen: "m1" })];
	expect(drawn(view([mine("m1")]), rows)).toEqual(["a", "b"]);
	expect(drawn(view([mine("m1"), mine("m2", "from-the-phone")]), rows)).toEqual(["a", "b"]);
	expect(drawn(view([mine("m1"), mine("m2", "a")]), rows)).toEqual(["b"]);
	expect(drawn(view([mine("m1"), mine("m2", "b")]), rows)).toEqual([]);
});

it("knows a message from a server that does not say the id by its words, after what was seen", () => {
	const rows = [row("a", { seen: "m1", text: "yes" })];
	expect(drawn(view([mine("m1", undefined, "yes")]), rows)).toEqual(["a"]);
	expect(drawn(view([mine("m1", undefined, "yes"), mine("m2", undefined, "yes")]), rows)).toEqual([]);
});

it("keeps a queued message through the older view the server sends first, and one sent meanwhile", () => {
	const rows = [row("a", { seen: "m3", stored: true }), row("b", { seen: "m1" })];
	expect(drawn(undefined, rows)).toEqual(["b"]);
	expect(drawn(view([mine("m1")]), rows)).toEqual(["b"]);
	expect(notArrived([mine("m1")], rows)).toEqual(rows);
	expect(drawn(view([mine("m1"), mine("m2"), mine("m3")], true), rows)).toEqual(["a", "b"]);
});

it("draws a stored message until the bot that was idle takes it, and not once the chat moved on without it", () => {
	const rows = [row("a", { seen: "r1", stored: true })];
	expect(drawn(view([mine("m1"), reply("r1")]), rows)).toEqual(["a"]);
	expect(drawn(view([mine("m1"), reply("r1"), reply("r2")], true), rows)).toEqual(["a"]);
	expect(drawn(view([mine("m1"), reply("r1"), reply("r2")]), rows)).toEqual([]);
	expect(drawn(view([]), rows)).toEqual([]);
	expect(drawn(view([mine("m9")], true), [...rows, row("b", { seen: "m9", stored: true })])).toEqual(["a", "b"]);
});

it("takes the last settled entry as seen", () => {
	expect(lastSeen([mine("m1"), { ...reply("streaming"), streaming: true } as Entry])).toBe("m1");
	expect(lastSeen(undefined)).toBeUndefined();
});
