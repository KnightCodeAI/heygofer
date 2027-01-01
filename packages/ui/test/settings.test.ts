import { describe, expect, it } from "vitest";
import { openItems } from "../src/features/onboarding/Checklist.tsx";
import { previewAction } from "../src/features/settings/Approvals.tsx";
import { autoTopUpProblem, validTopUp } from "../src/features/settings/Billing.tsx";
import { limitsOf } from "../src/shared/UsageCaps.tsx";
import { typedAmount } from "../src/shared/typed-amount.ts";
import { anchorOf } from "../src/primitives/settings-parts.tsx";
import { deviceHint } from "../src/features/settings/Devices.tsx";

describe("settings", () => {
	const rules = {
		allow: [{ id: "a", kind: "tool" as const, value: "github.comment" }],
		block: [{ id: "b", kind: "site" as const, value: "https://bank.example.com" }],
	};
	it("previews what happens to an action in each mode", () => {
		expect(previewAction({ mode: "never", ...rules }, "https://bank.example.com/pay")).toMatch(/^Refused/);
		expect(previewAction({ mode: "ask", ...rules }, "github.comment")).toMatch(
			/without asking: it is on the Always allow/,
		);
		expect(previewAction({ mode: "ask", ...rules }, "email.send")).toMatch(/^Asks first/);
		expect(previewAction({ mode: "auto", ...rules }, "email.send")).toMatch(/reviewer/);
		expect(previewAction({ mode: "ask", ...rules }, "  ")).toBe("");
	});
	it("says which signed-in device is this one, and when each other one was last used", () => {
		const now = Date.parse("2026-12-01T12:00:00Z");
		const device = {
			id: "d",
			name: "Safari on iOS",
			signedInAt: now - 3 * 86_400_000,
			lastSeenAt: now - 3 * 3_600_000,
			current: false,
		};
		expect(deviceHint(device, now)).toMatch(/^Last used 3h ago · signed in /);
		expect(deviceHint({ ...device, lastSeenAt: now }, now)).toMatch(/^Last used just now · /);
		expect(deviceHint({ ...device, current: true }, now)).toMatch(/^This device · signed in /);
	});
	it("refuses top-ups under $5", () => {
		expect(validTopUp(4)).toBe(false);
		expect(validTopUp(4.99)).toBe(false);
		expect(validTopUp(5)).toBe(true);
		expect(validTopUp(Number.NaN)).toBe(false);
	});
	it("says which automatic top-up amount cannot be used, and takes a dollar sign", () => {
		expect(autoTopUpProblem("5", "$1,000")).toBeUndefined();
		expect(autoTopUpProblem("", "15")).toMatch(/balance/);
		expect(autoTopUpProblem("0", "15")).toMatch(/balance/);
		expect(autoTopUpProblem("5", "2")).toMatch(/smallest top-up/);
		expect(autoTopUpProblem("5", "ten")).toMatch(/smallest top-up/);
		expect(autoTopUpProblem("7.50", "1,250.5")).toBeUndefined();
		expect(autoTopUpProblem("7,50", "15")).toMatch(/balance/);
		expect(autoTopUpProblem("5", "20,00")).toMatch(/smallest top-up/);
	});
	it("reads an amount of dollars only when it can mean one thing", () => {
		expect(["$1,250.50", "12.50", ".5", "75", "1 250", "1,00,000"].map(typedAmount)).toEqual([
			1250.5, 12.5, 0.5, 75, 1250, 100_000,
		]);
		for (const typed of ["7,50", "7 50", "1.250,50", "ten", ".", "", "-5", "1,,000", "9".repeat(308), "9".repeat(400)])
			expect(typedAmount(typed), typed).toBeNaN();
	});
	it("takes a bot's cap only when its amount can mean one thing, and an empty field or 0 as no cap", () => {
		const none = { dailyUsd: "", monthlyUsd: "", dailyTokens: "", monthlyTokens: "" };
		expect(limitsOf({ ...none, dailyUsd: "$1,250.50", monthlyUsd: "0", dailyTokens: "1,500,000" })).toEqual({
			dailyUsd: 1250.5,
			dailyTokens: 1_500_000,
		});
		for (const wrong of [{ dailyUsd: "7,50" }, { monthlyTokens: "7,50" }, { dailyTokens: "2.5" }, { monthlyUsd: "-1" }])
			expect(limitsOf({ ...none, ...wrong }), JSON.stringify(wrong)).toBeUndefined();
	});
	it("makes anchors and lists open onboarding steps", () => {
		expect(anchorOf("Model for new bots")).toBe("model-for-new-bots");
		expect(
			openItems([
				{ id: "bot", done: true },
				{ id: "app", done: false },
			]).map((i) => i.id),
		).toEqual(["app"]);
	});
});

describe("approval lists", () => {
	it("previews Always ask over Always allow, and names narrowed allows for a bare tool", async () => {
		const { previewAction, ruleHint } = await import("../src/features/settings/Approvals.tsx");
		const settings = {
			mode: "ask" as const,
			allow: [
				{ id: "a", kind: "tool" as const, value: "github.comment" },
				{ id: "n", kind: "tool" as const, value: "email.send", target: "dana@example.com", botId: "b1" },
			],
			ask: [{ id: "q", kind: "tool" as const, value: "github.comment" }],
			block: [],
		};
		expect(previewAction(settings, "github.comment")).toMatch(/^Asks first: it is on the Always ask list/);
		expect(previewAction(settings, "email.send")).toBe(
			"Asks first, since it changes something. Always allow covers it for dana@example.com.",
		);
		expect(ruleHint(settings.allow[1]!, (id) => (id === "b1" ? "Echo" : "?"))).toBe("Tool · Echo only");
		expect(ruleHint(settings.allow[0]!, () => "?")).toBe("Tool · every bot");
	});
});
