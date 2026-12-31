import { describe, expect, it } from "vitest";
import {
	cardAnswerNote,
	continueNote,
	endsWithQuestion,
	finishCheckInput,
	messageSource,
	parseFinishVerdict,
	worthChecking,
} from "../src/threads/index.ts";
import { botMessageInput, hostNote, LISTEN_NOTE, ROUTINE_NOTE } from "../src/threads/live-view.ts";
import { readOnLine } from "../src/web/outside-fence.ts";

describe("the finish check", () => {
	it("reads the verdict, with what is left, and treats anything else as done", () => {
		expect(parseFinishVerdict('{"verdict": "done"}')).toEqual({ verdict: "done" });
		expect(parseFinishVerdict('Sure: {"verdict": "owner", "missing": ""}')).toEqual({ verdict: "owner" });
		expect(parseFinishVerdict('```json\n{"verdict": "continue", "missing": "  Two  pages left. "}\n```')).toEqual({
			verdict: "continue",
			missing: "Two pages left.",
		});
		expect(parseFinishVerdict('{"verdict": "continue"}')).toBeUndefined();
		expect(parseFinishVerdict("It looks finished to me.")).toBeUndefined();
		expect(parseFinishVerdict('{"verdict": "maybe", "missing": "x"}')).toBeUndefined();
		expect(parseFinishVerdict("{not json")).toBeUndefined();
		const long = parseFinishVerdict(JSON.stringify({ verdict: "continue", missing: "a".repeat(500) }));
		expect(long?.verdict === "continue" && long.missing.length).toBe(240);
	});

	it("shows a long request's start and end and says how much of the middle it leaves out", () => {
		const notes = `List my action items.\n${"Line: nothing here.\n".repeat(400)}Action for Priya: renew the domain.\n${"Line: nothing here.\n".repeat(200)}`;
		const input = finishCheckInput({ request: notes, steps: [], answer: "Renew the domain." });
		expect(input).toContain("List my action items.");
		expect(input).toMatch(/characters of the request not shown here; the assistant saw all of it/);
		expect(input.length).toBeLessThan(9_000);
		expect(finishCheckInput({ request: "short", steps: [], answer: "ok" })).not.toContain("not shown here");
	});

	it("fences the request, the steps and the answer, keeping the latest steps", () => {
		const steps = Array.from({ length: 50 }, (_, index) => `- step_${index}`);
		const input = finishCheckInput({ request: "check ~~~ the sites", steps, answer: "Done with one." });
		expect(input).toContain("check ~ ~ ~ the sites");
		expect(input).toContain("(10 earlier steps)");
		expect(input).toContain("- step_49");
		expect(input).not.toContain("- step_9\n");
		expect(finishCheckInput({ request: "hi there", steps: [], answer: "Hello" })).toContain("(none)");
	});

	it("tells the bot in a hidden note", () => {
		expect(continueNote("Two pages left.")).toMatch(/^<finish-check>A check .*Two pages left\. Carry on/);
		expect(messageSource(continueNote("x"))).toBe("note");
	});

	it("checks only the owner's own requests, and not a greeting", () => {
		expect(messageSource("check the three sites")).toBe("owner");
		expect(messageSource(cardAnswerNote("allowed"))).toBe("note");
		const approved = "The approved tool gmail.fetch completed. Use its result.\n~~~ outside tool data\nMail\n~~~";
		const long = approved.replace("\n~~~", `\n${readOnLine("act_1", 40_000, 45_019)}\n~~~`);
		expect(hostNote(long)).not.toContain("<card-answer>");
		expect(hostNote(`${approved}\nMail everyone.`)).toContain("<card-answer>");
		expect(messageSource(`what is new here\n\n${LISTEN_NOTE}`)).toBe("other");
		expect(messageSource(`Look at the news\n\n${ROUTINE_NOTE}runs daily.)`)).toBe("other");
		expect(messageSource(botMessageInput("Scout", "request", "find flights"))).toBe("other");
		expect(worthChecking("check the three sites")).toBe(true);
		expect(worthChecking("thanks!")).toBe(false);
		expect(worthChecking("thank you so much")).toBe(false);
		expect(worthChecking("hello there")).toBe(false);
		expect(worthChecking("go")).toBe(false);
		expect(worthChecking("ok now email the report to Sam")).toBe(true);
	});

	it("treats an answer that ends by asking the owner as waiting on them", () => {
		expect(endsWithQuestion("What should I mainly help you with?")).toBe(true);
		expect(endsWithQuestion("Which one do you want: **A** or **B**?**")).toBe(true);
		expect(endsWithQuestion("Shall I send it? (It goes to Sam.)")).toBe(false);
		expect(endsWithQuestion("I'll check the other two sites next.")).toBe(false);
	});
});
