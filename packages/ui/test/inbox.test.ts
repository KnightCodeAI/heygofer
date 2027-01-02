import type { Bot, InboxItem } from "@heygofer/protocol";
import { describe, expect, it } from "vitest";
import { awayFor, isAway } from "../src/features/inbox/CatchUp.tsx";
import { groupInbox, leadsTo } from "../src/features/inbox/Inbox.tsx";

const item = (id: string, botId: string, createdAt: number, extra: Partial<InboxItem> = {}): InboxItem => ({
	id,
	kind: "question",
	botId,
	title: id,
	createdAt,
	pinned: false,
	done: false,
	read: false,
	...extra,
});
const bot = (id: string) => ({ id, name: id }) as Bot;

describe("leadsTo", () => {
	it("opens Connect apps for an account item that names no entry, never the page of a bot called account", () => {
		expect(leadsTo(item("old", "account", 1))).toEqual({ to: { name: "connectors" }, label: "Connect apps" });
		expect(leadsTo(item("new", "account", 1, { entryId: "app:gmail" })).to).toEqual({
			name: "connectors",
			appId: "gmail",
		});
		expect(leadsTo(item("own", "wren", 1)).to).toMatchObject({ name: "bot", botId: "wren" });
	});
});

describe("groupInbox", () => {
	const items = [
		item("a", "inbox", 3),
		item("b", "reviewer", 1),
		item("c", "inbox", 5, { pinned: true }),
		item("d", "reviewer", 2, { done: true }),
		item("e", "reviewer", 4, { read: true }),
	];
	it("puts pinned first, then bots in sidebar order, newest first, hiding done", () => {
		const groups = groupInbox(items, [bot("reviewer"), bot("inbox")], "open");
		expect(groups.map((g) => [g.key, g.items.map((i) => i.id)])).toEqual([
			["pinned", ["c"]],
			["reviewer", ["e", "b"]],
			["inbox", ["a"]],
		]);
	});
	it("shows what belongs to the account and not to a bot, before the bots", () => {
		const groups = groupInbox([...items, item("f", "account", 1)], [bot("reviewer"), bot("inbox")], "open");
		expect(groups.map((g) => [g.title, g.items.map((i) => i.id)]).slice(0, 2)).toEqual([
			["Pinned", ["c"]],
			["Your account", ["f"]],
		]);
	});
	it("leaves out what an archived bot left open", () => {
		const groups = groupInbox([item("g", "archived", 1)], [bot("reviewer")], "open");
		expect(groups).toEqual([]);
	});
	it("filters unread and done", () => {
		expect(
			groupInbox(items, [bot("reviewer"), bot("inbox")], "unread").flatMap((g) => g.items.map((i) => i.id)),
		).toEqual(["c", "b", "a"]);
		expect(groupInbox(items, [bot("reviewer"), bot("inbox")], "done").flatMap((g) => g.items.map((i) => i.id))).toEqual(
			["d"],
		);
	});
});

describe("awayFor", () => {
	it("reads ?away durations, else the gap since the last activity", () => {
		expect(awayFor("5h", 0, undefined)).toBe(5 * 3_600_000);
		expect(awayFor("30m", 0, undefined)).toBe(30 * 60_000);
		expect(awayFor(null, 10 * 3_600_000, 3_600_000)).toBe(9 * 3_600_000);
		expect(awayFor(null, 10, undefined)).toBe(0);
		expect(isAway(awayFor("4h"))).toBe(true);
		expect(isAway(awayFor("3h"))).toBe(false);
	});
});
