import type { Entry } from "@heygofer/protocol";
import { expect, it } from "vitest";
import { ChatDesks, deskKey } from "../src/client/drafts.ts";
import { lastSeen, stillWaiting } from "../src/features/chat/waiting.ts";

const mine = (id: string, sentAs?: string, text = id): Entry => ({
	kind: "message",
	id,
	role: "user",
	text,
	createdAt: 0,
	...(sentAs ? { sentAs } : {}),
});
const reply = (id: string): Entry => ({ kind: "message", id, role: "assistant", text: id, createdAt: 0 });
const row = (id: string, more: { seen?: string; seenAt?: number; stored?: boolean; text?: string } = {}) => ({
	id,
	text: id,
	at: 0,
	...more,
});
const left = (entries: Entry[], rows: ReturnType<typeof row>[], busy = false) =>
	stillWaiting(entries, busy, rows).map((one) => one.id);

it("stops showing a message once the chat has it, by the id it was sent with", () => {
	const rows = [row("a", { seen: "m1" }), row("b", { seen: "m1" })];
	expect(left([mine("m1")], rows)).toEqual(["a", "b"]);
	expect(left([mine("m1"), mine("m2", "from-the-phone")], rows)).toEqual(["a", "b"]);
	expect(left([mine("m1"), mine("m2", "a")], rows)).toEqual(["b"]);
	expect(left([mine("m1"), mine("m2", "b")], rows)).toEqual(["a"]);
	expect(left([mine("m2", "a"), mine("m1")], rows)).toEqual(["b"]);
	expect(stillWaiting([mine("m1")], false, rows)).toBe(rows);
});

it("knows a message from a server that does not say the id by its words, after what was seen", () => {
	const rows = [row("a", { seen: "m1", text: "yes" })];
	expect(left([mine("m1", undefined, "yes")], rows)).toEqual(["a"]);
	expect(left([mine("m1", undefined, "yes"), mine("m2", undefined, "yes")], rows)).toEqual([]);
});

it("keeps a message sent before the chat had loaded, whatever the chat held by then", () => {
	const rows = [row("yes", { stored: true })];
	const loaded = [mine("m1", undefined, "yes"), reply("r1")];
	const [kept] = stillWaiting(loaded, false, rows);
	expect(kept).toEqual({ ...rows[0], seen: "r1", seenAt: 0 });
	expect(left([...loaded, mine("m2", "yes")], [kept!])).toEqual([]);
	expect(left([], rows)).toEqual(["yes"]);
});

it("forgets a stored message for good once the idle bot's chat moved on without it", () => {
	const waits = row("a", { seen: "r1", stored: true });
	const offline = row("b", { seen: "r1" });
	expect(left([mine("m1"), reply("r1")], [waits])).toEqual(["a"]);
	expect(left([mine("m1"), reply("r1"), reply("r2")], [waits], true)).toEqual(["a"]);
	const after = stillWaiting([mine("m1"), reply("r1"), reply("r2")], false, [waits, offline]);
	expect(after).toEqual([offline]);
});

it("forgets a stored message once nothing from before it is left in the chat, also while the bot works", () => {
	const at = (entry: Entry, createdAt: number) => ({ ...entry, createdAt });
	const waits = row("a", { seen: "r1", seenAt: 20, stored: true });
	expect(left([at(mine("m1"), 10), at(mine("m2", "other"), 30)], [waits], true)).toEqual(["a"]);
	expect(left([at(mine("m2", "other"), 30)], [waits], true)).toEqual([]);
	expect(left([], [waits])).toEqual([]);
	expect(left([], [{ ...waits, stored: false }])).toEqual(["a"]);
});

it("forgets what waits in the chat of a cleared bot and its routines, not in another bot's", () => {
	const desks = new ChatDesks();
	const keys = [deskKey({ botId: "ana" }), deskKey({ botId: "ana" }, "weekly"), deskKey({ botId: "anabel" })];
	for (const key of keys) desks.pending(key, () => [row("a")]);
	desks.forgetPending(deskKey({ botId: "ana" }));
	expect(keys.map((key) => desks.read(key).pending?.length)).toEqual([0, 0, 1]);
});

it("takes the last settled entry as seen", () => {
	expect(lastSeen([mine("m1"), { ...reply("streaming"), streaming: true } as Entry])).toEqual({
		seen: "m1",
		seenAt: 0,
	});
	expect(lastSeen(undefined)).toEqual({});
});

it("puts back exactly what a Stop dropped, in its own chat, with its files, above what is there", () => {
	const desks = new ChatDesks();
	const [chat, weekly] = [deskKey({ botId: "ana" }), deskKey({ botId: "ana" }, "weekly")];
	const file = new File(["notes"], "notes.txt");
	desks.draft(chat, () => ({ text: "half a thought" }));
	desks.pending(chat, () => [row("a"), row("b"), row("c")]);
	desks.sent("a", chat, { text: "first", files: [] });
	desks.sent("b", chat, { text: "second", files: [file], quote: { id: "p1", text: "the plan" } });
	desks.sent("c", chat, { text: "answered", files: [] });
	desks.sent("w", weekly, { text: "for the report", files: [] });
	const told: Entry[] = [
		mine("m1", "c"),
		{ kind: "event", id: "e1", text: "Stopped", createdAt: 0, unread: ["a", "b", "w", "from-the-phone"] },
	];
	expect(desks.hears([mine("m0")])).toBe(false);
	expect(desks.hears(told)).toBe(true);
	desks.hear(told);
	expect(desks.hears(told)).toBe(false);
	expect(desks.read(chat)).toMatchObject({
		draft: { text: "first\nsecond\nhalf a thought", files: [file], quote: { id: "p1", text: "the plan" } },
		pending: [],
	});
	expect(desks.read(weekly).draft.text).toBe("for the report");
	desks.sent("d", weekly, { text: "gone with the clear", files: [] });
	desks.forgetPending(chat);
	expect(desks.hears([{ kind: "event", id: "e2", text: "Stopped", createdAt: 0, unread: ["d"] }])).toBe(false);
});
