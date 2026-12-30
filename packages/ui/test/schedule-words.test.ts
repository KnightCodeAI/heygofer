import { describe, expect, it } from "vitest";
import { byRoutine, slotSource, slotState } from "../src/features/routines/RoutineCalendar.tsx";
import { routineColor } from "../src/shared/routines/routine-color.ts";
import { cronWords, triggerWords } from "../src/framework/schedule-words.ts";

const at = (hour: number, minute = 0) =>
	new Date(2000, 0, 1, hour, minute).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

describe("schedule words", () => {
	it("says the common cron shapes plainly", () => {
		expect(cronWords("0 9 * * *")).toBe(`Every day at ${at(9)}`);
		expect(cronWords("0 8 * * 1-5")).toBe(`Weekdays at ${at(8)}`);
		expect(cronWords("0 10 * * 0,6")).toBe(`Weekends at ${at(10)}`);
		expect(cronWords("30 13 * * 5,1,3")).toBe(`Mondays, Wednesdays and Fridays at ${at(13, 30)}`);
		expect(cronWords("0 16 * * 5")).toBe(`Fridays at ${at(16)}`);
		expect(cronWords("0 * * * *")).toBe("Every hour");
		expect(cronWords("15 * * * *")).toBe("Every hour at :15");
		expect(cronWords("0 */2 * * *")).toBe("Every 2 hours");
		expect(cronWords("30 */6 * * *")).toBe("Every 6 hours, at :30");
		expect(cronWords("*/10 * * * *")).toBe("Every 10 minutes");
		expect(cronWords("0 9 1 * *")).toBe(`Monthly on the 1st at ${at(9)}`);
		expect(cronWords("0 9 22 * *")).toBe(`Monthly on the 22nd at ${at(9)}`);
		expect(cronWords("0 9 * 1 *")).toBeUndefined();
		expect(cronWords("nonsense")).toBeUndefined();
	});

	it("names another time zone, says a custom schedule as its cron, and an event trigger by what it waits for", () => {
		expect(triggerWords({ kind: "schedule", cron: "0 9 * * *", timeZone: "Asia/Tokyo" }, "Europe/London")).toBe(
			`Every day at ${at(9)} (Asia/Tokyo)`,
		);
		expect(triggerWords({ kind: "schedule", cron: "0 9 * * *", timeZone: "Europe/London" }, "Europe/London")).toBe(
			`Every day at ${at(9)}`,
		);
		expect(triggerWords({ kind: "schedule", cron: "0 9 * 1 *", timeZone: "UTC" }, "UTC")).toBe(
			"Custom schedule: 0 9 * 1 *",
		);
		expect(triggerWords({ kind: "webhook" } as never)).toBe("When its webhook is called");
	});
});

describe("calendar colours and groups", () => {
	it("uses a routine's own colour, and the first colour while it loads", () => {
		expect(routineColor({ color: "teal" })).toBe("teal");
		expect(routineColor(undefined)).toBe("blue");
	});

	it("groups a day's runs by routine in the order they first run, and counts a running run as to come", () => {
		const slot = (routineId: string, at: number) => ({ key: `${routineId}${at}`, routineId, botId: "b", at });
		expect(
			byRoutine([slot("x", 1), slot("y", 2), slot("x", 3)]).map((group) => [group.routineId, group.slots.length]),
		).toEqual([
			["x", 2],
			["y", 1],
		]);
		expect(slotState({ done: { status: "running" } as never })).toBe("next");
		expect(slotState({ done: { status: "failed" } as never })).toBe("failed");
		expect(slotState({ done: { status: "succeeded" } as never })).toBe("done");
		expect(slotState({ done: { status: "stopped" } as never })).toBe("stopped");
		expect(slotState({})).toBe("next");
	});

	it("marks each run with the logo of what starts it: the event it came from, else its schedule", () => {
		const ran = (startedBy: "user" | "routine" | "email" | "webhook" | "channel") => ({
			done: { id: "r", botId: "b", title: "t", startedBy, status: "succeeded" as const, startedAt: 1 },
		});
		const daily = { triggers: [{ kind: "schedule" as const, cron: "0 9 * * *", timeZone: "UTC" }] };
		const reminder = { triggers: [{ kind: "schedule" as const, at: 5, timeZone: "UTC" }] };
		const prs = { triggers: [{ kind: "github" as const, repo: "ada/site", events: ["pr.opened"] }] };
		const app = { triggers: [{ kind: "composio" as const, appId: "composio:gmail", event: "new_mail" }] };
		expect(slotSource({}, daily)).toEqual({ source: "schedule" });
		expect(slotSource({}, reminder)).toEqual({ source: "reminder" });
		expect(slotSource(ran("routine"), prs)).toEqual({ source: "github" });
		expect(slotSource(ran("routine"), app)).toEqual({ source: "app", appId: "composio:gmail" });
		expect(slotSource(ran("email"), daily)).toEqual({ source: "email" });
		expect(slotSource(ran("webhook"), undefined)).toEqual({ source: "webhook" });
		expect(slotSource(ran("channel"), undefined)).toEqual({ source: "slack" });
		expect(slotSource(ran("user"), daily)).toEqual({ source: "test" });
	});
});
