import { describe, expect, it } from "vitest";
import { dayState, monthCells, monthStart } from "../src/features/routines/RoutineCalendar.tsx";
import { runDuration } from "../src/shared/routines/RunHistory.tsx";
import { routineState } from "../src/features/routines/RoutineList.tsx";
import { TRIGGER_KINDS } from "../src/features/routines/TriggerPicker.tsx";

describe("routines", () => {
	it("offers all seven trigger kinds, each starting as its own kind", () => {
		expect(TRIGGER_KINDS.map((k) => k.kind)).toEqual([
			"schedule",
			"github",
			"slack",
			"email",
			"composio",
			"webhook",
			"watch",
		]);
		for (const k of TRIGGER_KINDS) expect(k.start().kind).toBe(k.kind);
	});
	it("formats run durations in seconds, minutes and hours", () => {
		expect(runDuration({ startedAt: 0, endedAt: 42_000 })).toBe("42s");
		expect(runDuration({ startedAt: 0, endedAt: 250_000 })).toBe("4m 10s");
		expect(runDuration({ startedAt: 0, endedAt: 3_720_000 })).toBe("1h 2m");
		expect(runDuration({ startedAt: 0 }, 5_000)).toBe("5s");
	});
	it("says a reminder is done once it ran at its time, not after a Test before it", () => {
		const state = (lastRunAt: number | undefined, ...times: number[]) =>
			routineState({
				active: false,
				triggers: times.map((at) => ({ id: `t${at}`, kind: "schedule", at, timeZone: "UTC" })),
				...(lastRunAt ? { lastRunAt } : {}),
			} as never);
		expect([state(undefined, 5_000), state(1_000, 5_000), state(5_010, 5_000), state(5_010, 5_000, 9_000)]).toEqual([
			"Paused",
			"Paused",
			"Done",
			"Paused",
		]);
	});
});

describe("the routines calendar", () => {
	it("lays every month out in six weeks from Monday, so the grid keeps its height, with blanks around the month", () => {
		const cells = monthCells(monthStart(new Date(2026, 11, 15).getTime()));
		expect(cells).toHaveLength(42);
		expect(cells[0]).toBeUndefined();
		expect(new Date(cells[1]!).getDate()).toBe(1);
		expect(new Date(cells[31]!).getDate()).toBe(31);
		expect(cells.slice(32).every((cell) => cell === undefined)).toBe(true);
		const february = monthCells(monthStart(new Date(2027, 1, 10).getTime()));
		expect(february).toHaveLength(42);
		expect(february.filter((cell) => cell !== undefined)).toHaveLength(28);
		expect(monthCells(monthStart(new Date(2026, 10, 3).getTime())).filter((cell) => cell !== undefined)).toHaveLength(
			30,
		);
	});

	it("dots a day red when a run failed, teal while runs are to come, and green when all ran", () => {
		const ran = { done: { status: "completed" } } as never;
		const failed = { done: { status: "failed" } } as never;
		expect(dayState([])).toBeUndefined();
		expect(dayState([ran, {}])).toBe("next");
		expect(dayState([ran, failed, {}])).toBe("failed");
		expect(dayState([ran, ran])).toBe("done");
		const stopped = { done: { status: "stopped" } as never };
		expect(dayState([ran, stopped])).toBe("stopped");
		expect(dayState([ran, stopped, {}])).toBe("next");
	});
});
