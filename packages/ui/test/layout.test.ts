import type { Entry } from "@heygofer/protocol";
import { describe, expect, it } from "vitest";
import { summarize, summaryLabel } from "../src/features/chat/BotMessageRow.tsx";
import { bubblePlaces, layoutEntries, STAMP_GAP_MS } from "../src/features/chat/layout.ts";
import { formatAge, formatDay, formatStamp, formatTime, libraryGroup } from "../src/framework/time.ts";

const at = (iso: string) => Date.parse(iso);
const msg = (id: string, createdAt: number, role: "user" | "assistant" = "assistant"): Entry => ({
	kind: "message",
	id,
	role,
	text: id,
	createdAt,
});

describe("layoutEntries", () => {
	it("puts a day stamp before the first entry of each day", () => {
		const rows = layoutEntries(
			[msg("a", at("2026-10-18T08:55:00+05:30")), msg("b", at("2026-10-19T21:24:00+05:30"))],
			"Asia/Kolkata",
		);
		expect(rows.map((r) => r.kind)).toEqual(["day", "entry", "day", "entry"]);
	});

	it("groups consecutive messages from the same speaker and gives each its place", () => {
		const t = at("2026-10-19T21:25:00+05:30");
		const rows = layoutEntries([msg("a", t), msg("b", t), msg("c", t), msg("d", t, "user")], "Asia/Kolkata");
		expect(rows.filter((r) => r.kind === "entry").map((r) => (r.kind === "entry" ? r.place : ""))).toEqual([
			"first",
			"middle",
			"last",
			"single",
		]);
	});

	it("keeps each entry the same object when the chat grows, a routine run's answers included", () => {
		const t = at("2026-10-19T21:25:00+05:30");
		const run: Entry = {
			kind: "routine-run",
			id: "r1",
			createdAt: t,
			routineId: "rt_1",
			name: "PR review",
			source: "github",
			title: "PR #13 opened in ada/site",
			prompt: "Review it.",
			status: "done",
			messages: [{ id: "41", text: "One fix in PR #13.", createdAt: t }],
		};
		const drawn = (entries: Entry[]) =>
			layoutEntries(entries, "Asia/Kolkata").flatMap((row) => (row.kind === "entry" ? [row.entry] : []));
		const all = [msg("a", t), run, msg("b", t, "user")];
		const before = drawn(all);
		const after = drawn([...all, msg("c", t)]);
		expect(before).toHaveLength(4);
		for (const [index, entry] of before.entries()) expect(after[index]).toBe(entry);
	});

	it("breaks a group at a card or an event", () => {
		const t = at("2026-10-19T21:25:00+05:30");
		const rows = layoutEntries(
			[msg("a", t), { kind: "event", id: "e", text: "Renamed", createdAt: t }, msg("b", t)],
			"Asia/Kolkata",
		);
		expect(rows.filter((r) => r.kind === "entry").map((r) => (r.kind === "entry" ? r.place : ""))).toEqual([
			"single",
			"single",
			"single",
		]);
	});

	it("puts a routine run's answer in the chat as the bot's own messages, but not a quiet run's", () => {
		const t = at("2026-10-19T21:25:00+05:30");
		const run = (
			id: string,
			status: "done" | "quiet" | "running",
			messages: { id: string; text: string; createdAt?: number; streaming?: boolean }[],
		): Entry => ({
			kind: "routine-run",
			id,
			createdAt: t,
			routineId: "rt_1",
			name: "PR review",
			source: "github",
			title: "PR #13 opened in ada/site",
			prompt: "Review it.",
			status,
			messages: messages.map((message) => ({ createdAt: t, ...message })),
		});
		const rows = layoutEntries(
			[
				run("r1", "done", [
					{ id: "41", text: "One fix in PR #13." },
					{ id: "42", text: "The rest is fine." },
				]),
				run("r2", "quiet", [{ id: "43", text: "PASS" }]),
				run("alongside-9", "running", [{ id: "1", text: "Read", createdAt: 0, streaming: true }]),
			],
			"Asia/Kolkata",
		);
		const entries = rows.flatMap((row) => (row.kind === "entry" ? [row] : []));
		expect(entries.map((row) => [row.entry.kind, row.entry.id, row.place])).toEqual([
			["routine-run", "r1", "single"],
			["message", "41", "first"],
			["message", "42", "last"],
			["routine-run", "r2", "single"],
			["routine-run", "alongside-9", "single"],
			["message", "alongside-9:1", "single"],
		]);
		const last = entries.at(-1)!.entry;
		expect(last.kind === "message" && last.role === "assistant" && last.streaming && last.createdAt).toBe(t);
	});
});

describe("formatDay", () => {
	it("spells the day stamp like the transcript shows it", () => {
		expect(formatDay(at("2026-10-18T08:55:14+05:30"), "Asia/Kolkata")).toBe("Sun, Oct 18 8:55 AM");
		expect(formatTime(at("2026-10-19T21:24:58+05:30"), "Asia/Kolkata")).toBe("9:24 PM");
	});
});

describe("stamps", () => {
	const at = (iso: string) => Date.parse(iso);
	it("stamps a long quiet spell within a day, and runs do not join across it", () => {
		const t = at("2026-11-08T10:00:00Z");
		const rows = layoutEntries(
			[msg("a", t), msg("b", t + 13 * 60_000), msg("c", t + 13 * 60_000 + STAMP_GAP_MS + 1)],
			"UTC",
		);
		expect(rows.map((row) => (row.kind === "day" ? "day" : `${row.entry.id}:${row.place}`))).toEqual([
			"day",
			"a:first",
			"b:last",
			"day",
			"c:single",
		]);
	});
	it("says Today for today's stamps", () => {
		const now = at("2026-11-08T12:00:00Z");
		expect(formatStamp(at("2026-11-08T08:42:00Z"), now, "UTC")).toBe("Today 8:42 AM");
		expect(formatStamp(at("2026-11-07T23:59:00Z"), now, "UTC")).toBe("Yesterday 11:59 PM");
		expect(formatStamp(at("2026-11-04T03:12:00Z"), now, "UTC")).toBe("Wed, Nov 4 3:12 AM");
	});
	it("shows Library ages and day groups as the reference does", () => {
		const now = new Date(2026, 10, 8, 15, 0).getTime();
		expect(
			[30_000, 5 * 60_000, 3 * 3_600_000, 2 * 86_400_000, 65 * 86_400_000, 400 * 86_400_000].map((ago) =>
				formatAge(now - ago, now),
			),
		).toEqual(["now", "5m", "3h", "2d", "2mo", "1y"]);
		expect(libraryGroup(new Date(2026, 10, 8, 0, 1).getTime(), now)).toBe("today");
		expect(libraryGroup(new Date(2026, 10, 7, 23, 59).getTime(), now)).toBe("week");
		expect(libraryGroup(new Date(2026, 10, 2, 0, 0).getTime(), now)).toBe("week");
		expect(libraryGroup(new Date(2026, 10, 1, 23, 59).getTime(), now)).toBe("older");
	});
	it("folds consecutive bot messages into one row and summarizes them as the reference does", () => {
		const t = at("2026-11-08T08:00:00Z");
		const bm = (id: string, peerBotId: string, direction: "to" | "from" = "to"): Entry => ({
			kind: "bot-message",
			id,
			direction,
			peerBotId,
			intent: "request",
			text: id,
			createdAt: t,
		});
		const rows = layoutEntries([msg("a", t), bm("b1", "x"), bm("b2", "x", "from"), msg("c", t), bm("d", "y")], "UTC");
		const runs = rows.flatMap((row) => (row.kind === "entry" && row.run ? [row.run.map((entry) => entry.id)] : []));
		expect(runs).toEqual([["b1", "b2"], ["d"]]);
		const run = (...entries: Entry[]) => entries as Extract<Entry, { kind: "bot-message" }>[];
		expect(summaryLabel(summarize(run(bm("1", "x"))))).toBe("Messaged");
		expect(summaryLabel(summarize(run(bm("1", "x", "from"))))).toBe("Message from");
		expect(summarize(run(bm("1", "x"), bm("2", "y")))).toEqual({ kind: "fanout", peers: ["x", "y"] });
		expect(summaryLabel(summarize(run(bm("1", "x"), bm("2", "x", "from"))))).toBe("2 messages with");
	});
});

describe("the bubbles of one reply", () => {
	it("join where they touch, broken by a card or table, and keep joining the messages around them", () => {
		expect(bubblePlaces("single", [true])).toEqual(["single"]);
		expect(bubblePlaces("single", [true, true, true])).toEqual(["first", "middle", "last"]);
		expect(bubblePlaces("single", [true, false, true])).toEqual(["single", "single", "single"]);
		expect(bubblePlaces("middle", [true, true])).toEqual(["middle", "middle"]);
		expect(bubblePlaces("first", [true, true])).toEqual(["first", "middle"]);
		expect(bubblePlaces("last", [false, true])).toEqual(["single", "single"]);
	});
});
