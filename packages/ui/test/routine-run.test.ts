import { createApiClient, createFakeBackend, type Routine, type RoutineRunEntry } from "@heygofer/protocol";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ThreadSocket } from "../src/client/socket.ts";
import { BotsStore, StoreContext } from "../src/client/store.ts";
import { routineState } from "../src/features/routines/RoutineList.tsx";
import { eventParts, RoutineRunRow, RunConversationLink, runLabel } from "../src/shared/routines/RoutineRun.tsx";

describe("a routine's run in the chat", () => {
	it("says a reminder is done once it ran at its time, not after a Test before it", () => {
		const state = (lastRunAt: number | undefined, ...times: number[]) => stateBefore(undefined, lastRunAt, ...times);
		const stateBefore = (endsAt: number | undefined, lastRunAt: number | undefined, ...times: number[]) =>
			routineState({
				active: false,
				...(endsAt ? { endsAt } : {}),
				triggers: times.map((at) => ({ id: `t${at}`, kind: "schedule", at, timeZone: "UTC" })),
				...(lastRunAt ? { lastRunAt } : {}),
			} as never);
		expect([state(undefined, 5_000), state(1_000, 5_000), state(5_010, 5_000), state(5_010, 5_000, 9_000)]).toEqual([
			"Paused",
			"Paused",
			"Done",
			"Paused",
		]);
		const ends = 7_000;
		expect([
			stateBefore(ends, 5_010, 5_000, 9_000),
			stateBefore(ends, 1_000, 5_000, 9_000),
			stateBefore(ends, 1_000, 9_000),
		]).toEqual(["Done", "Paused", "Paused"]);
	});

	it("says that a reminder turned on after its time has ended, and that one that ran is still done", async () => {
		const api = createApiClient(createFakeBackend().fetch, "https://bots.example");
		const botId = (await api.listBots({})).bots[0]!.id;
		const at = Date.now() - 60_000;
		const state = async (test: boolean) => {
			const { id } = await api.createRoutine({
				botId,
				name: "Call Ada",
				prompt: "Remind me to call Ada.",
				triggers: [{ kind: "schedule", at, timeZone: "UTC" }],
				grant: { actions: [], targets: [], limits: {} },
				active: false,
			});
			if (test) await api.testRoutine({ id });
			return routineState(await api.updateRoutine({ id, active: true }));
		};
		expect([await state(false), await state(true)]).toEqual(["Ended", "Done"]);
	});

	it("names what started a run in a few words for its row", () => {
		expect(runLabel({ source: "email", title: "Received an email from ada@example.com" })).toBe("New email");
		expect(runLabel({ source: "slack", title: "Raghav mentioned it in #deploys" })).toBe("Slack mention");
		expect(runLabel({ source: "slack", title: "Raghav posted in #deploys" })).toBe("New Slack message");
		expect(runLabel({ source: "github", title: "PR #12 opened in ada/site" })).toBe("PR #12 opened");
		expect(runLabel({ source: "webhook", title: "Received a webhook: deploy.finished" })).toBe("Webhook received");
		expect(runLabel({ source: "schedule", title: "Ran on its schedule" })).toBe("Scheduled run");
		for (const source of ["email", "webhook", "slack", "github", "app", "schedule", "reminder", "test"] as const)
			expect(runLabel({ source, title: "x" }).split(" ").length).toBeLessThanOrEqual(5);
	});

	it("lays out an email under its subject and a webhook's JSON formatted", () => {
		expect(
			eventParts({ source: "email", event: "From: ada@example.com\nSubject: Invoice 2231\n\nIt is overdue.\n\nAda" }),
		).toEqual({ subject: "Invoice 2231", body: "It is overdue.\n\nAda" });
		expect(eventParts({ source: "webhook", event: '{"type":"deploy","ok":true}' })).toEqual({
			body: '{\n  "type": "deploy",\n  "ok": true\n}',
			code: true,
		});
		expect(eventParts({ source: "webhook", event: "plain text" })).toEqual({ body: "plain text" });
		expect(
			eventParts({
				source: "github",
				event:
					"event: pr.opened\nrepository: ada/site\nnumber: 13\ntitle: Add retry\nby: ada\ndescription:\nRetries uploads.\nurl: https://github.com/ada/site/pull/13",
			}),
		).toEqual({ subject: "#13 Add retry", body: "Retries uploads.\n\nhttps://github.com/ada/site/pull/13" });
		expect(eventParts({ source: "slack", event: "mention by Ada in #deploys\nship it?" })).toEqual({
			body: "ship it?",
		});
	});
});

const LIVE_ROUTINE: Routine = {
	id: "rt_brief",
	botId: "reviewer",
	name: "Morning brief",
	prompt: "Brief me.",
	triggers: [{ kind: "schedule", cron: "0 9 * * *", timeZone: "UTC" }],
	grant: { actions: [], targets: [], limits: {} },
	active: true,
	color: "teal",
};

const runEntry = (overrides: Partial<RoutineRunEntry> = {}): RoutineRunEntry => ({
	kind: "routine-run",
	id: "run_1",
	createdAt: 1_700_000_000_000,
	routineId: LIVE_ROUTINE.id,
	name: LIVE_ROUTINE.name,
	source: "schedule",
	title: "Ran on its schedule",
	prompt: "Brief me.",
	status: "done",
	messages: [],
	...overrides,
});

function renderWithRoutines(routines: Routine[] | undefined, node: ReactNode): string {
	const fake = createFakeBackend();
	const api = createApiClient(fake.fetch, "https://bots.example");
	const store = new BotsStore(
		api,
		new ThreadSocket(
			() => fake.connect(),
			async () => "ticket",
		),
	);
	if (routines !== undefined) store.set("routines:all", () => ({ routines }));
	return renderToStaticMarkup(createElement(StoreContext.Provider, { value: store }, node));
}

describe("the state on a run's row", () => {
	it("says that a run was stopped, not that it failed", () => {
		const row = renderWithRoutines(
			[LIVE_ROUTINE],
			createElement(RoutineRunRow, { runs: [runEntry({ status: "stopped" })] }),
		);
		expect(row).toContain("· stopped");
		expect(row).not.toContain("failed");
	});
});

describe("Open conversation for a routine run", () => {
	const onOpen = () => {};

	it("shows the link when the routine exists and hides it once the routines list loads without it", () => {
		const run = runEntry();
		const present = renderWithRoutines([LIVE_ROUTINE], createElement(RunConversationLink, { run, replies: 2, onOpen }));
		expect(present).toContain('data-ref="open-routine-conversation"');
		expect(present).toContain("2 replies");

		const deleted = renderWithRoutines([], createElement(RunConversationLink, { run, replies: 2, onOpen }));
		expect(deleted).toBe("");
	});

	it("hides the link on a single run row and a grouped quiet run row when the routine was deleted", () => {
		const single = runEntry();
		expect(
			renderWithRoutines([LIVE_ROUTINE], createElement(RoutineRunRow, { runs: [single], replies: 1, onOpen })),
		).toContain('data-ref="open-routine-conversation"');

		const singleDeleted = renderWithRoutines([], createElement(RoutineRunRow, { runs: [single], replies: 1, onOpen }));
		expect(singleDeleted).toContain('data-ref="routine-run"');
		expect(singleDeleted).not.toContain('data-ref="open-routine-conversation"');

		const quietRuns = [
			runEntry({ id: "run_q1", status: "quiet" }),
			runEntry({ id: "run_q2", status: "quiet", createdAt: 1_700_000_060_000 }),
		];
		expect(
			renderWithRoutines([LIVE_ROUTINE], createElement(RoutineRunRow, { runs: quietRuns, replies: 1, onOpen })),
		).toContain('data-ref="open-routine-conversation"');

		const groupDeleted = renderWithRoutines([], createElement(RoutineRunRow, { runs: quietRuns, replies: 1, onOpen }));
		expect(groupDeleted).toContain('data-ref="routine-run-group"');
		expect(groupDeleted).not.toContain('data-ref="open-routine-conversation"');
	});

	it("does not show the link while the routines list is still loading", () => {
		const run = runEntry();
		expect(renderWithRoutines(undefined, createElement(RunConversationLink, { run, replies: 2, onOpen }))).toBe("");
		expect(
			renderWithRoutines(undefined, createElement(RoutineRunRow, { runs: [run], replies: 2, onOpen })),
		).not.toContain('data-ref="open-routine-conversation"');
	});
});
