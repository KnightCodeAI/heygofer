import { describe, expect, it } from "vitest";
import { computerActionShown } from "../src/approvals/computer-check.ts";
import {
	type BrowserRequest,
	type BrowserResult,
	browserSteps,
	BROWSER_STEPS_MAX,
	type ComputerAccess,
	refOf,
} from "../src/computers/browser-tools.ts";

function page(url: string, answers: Record<string, BrowserResult> = {}) {
	const requests: BrowserRequest[] = [];
	let at = url;
	const computer: ComputerAccess = {
		browser: async (request) => {
			requests.push(request);
			if (request.action === "act") {
				const answer = answers[request.ref] ?? {};
				if (answer.url) at = answer.url;
				return { url: at, ...answer };
			}
			if (request.action === "snapshot") return { url: at, title: "Form", snapshot: 'Elements:\n[3] textbox "Name"' };
			return { url: at };
		},
		desktop: async () => ({}),
		fillLogin: async (ref) => ({ url: at, ...(ref === "9" ? {} : { error: "no such field" }) }),
		showScreen: async () => "screen.png",
	};
	return { computer, requests };
}
const said = (result: { output: { type: string; text?: string }[] }) => result.output.map((part) => part.text).join("");

describe("refOf", () => {
	it("reads a ref from a bare number, brackets or a whole snapshot line, and leaves words alone", () => {
		expect(refOf("12")).toBe("12");
		expect(refOf("[12]")).toBe("12");
		expect(refOf(' [12] button "Send now"')).toBe("12");
		expect(refOf("page")).toBe("page");
		expect(refOf("dialog")).toBe("dialog");
		expect(refOf("12abc")).toBe("12abc");
	});
});

describe("browserSteps", () => {
	it("runs every step in order and ends with one snapshot", async () => {
		const { computer, requests } = page("https://forms.example.com/a");
		const result = await browserSteps(computer, [
			{ ref: '[3] textbox "Name"', do: "type", text: "Ada" },
			{ ref: "4", do: "type", text: "ada@example.com" },
			{ ref: "5", do: "click" },
		]);
		expect(result.isError).toBeUndefined();
		expect(said(result)).toMatch(/^Did all 3 steps\.\n\nURL: https:\/\/forms\.example\.com\/a\nTitle: Form\nElements:/);
		expect(requests.map((request) => request.action)).toEqual(["location", "act", "act", "act", "snapshot"]);
		expect(requests[1]).toEqual({ action: "act", ref: "3", do: "type", text: "Ada" });
	});

	it("stops at the first step that fails and says which steps were done", async () => {
		const { computer, requests } = page("https://forms.example.com/a", { "4": { error: "That element is hidden." } });
		const result = await browserSteps(computer, [
			{ ref: "3", do: "type", text: "Ada" },
			{ ref: "4", do: "click" },
			{ ref: "5", do: "click" },
		]);
		expect(result.isError).toBe(true);
		expect(result.output.map((part) => part.type === "text" && part.text)).toEqual([
			"Step 2 (click 4) failed. Steps 1 to 1 were done. The steps after it were not run.",
			expect.stringMatching(/^That element is hidden\.\n\nURL: [\s\S]*Elements:/),
		]);
		expect(requests.filter((request) => request.action === "act")).toHaveLength(2);
	});

	it("stops once the page's address changes, so later steps are not typed into a page the bot has not seen", async () => {
		const { computer, requests } = page("https://forms.example.com/a", { "5": { url: "https://other.example/next" } });
		const result = await browserSteps(computer, [
			{ ref: "5", do: "click" },
			{ ref: "6", do: "type", text: "secret plans" },
		]);
		expect(result.isError).toBe(true);
		expect(said(result)).toContain(
			"The page changed to another address after step 1 (click 5), so steps 2 to 2 were not run",
		);
		expect(requests.some((request) => request.action === "act" && request.ref === "6")).toBe(false);
	});

	it("fills a vault login unseen as a step, answers a page dialog, and refuses too many steps or none", async () => {
		const { computer, requests } = page("https://forms.example.com/a");
		const done = await browserSteps(computer, [
			{ ref: "9", do: "type", vaultItem: "v1", field: "password" },
			{ ref: "dialog", do: "accept" },
		]);
		expect(said(done)).toContain("Did all 2 steps.");
		expect(requests).toContainEqual({ action: "dialog", accept: true });
		const missing = await browserSteps(computer, [{ ref: "9", do: "type", vaultItem: "v1" }]);
		expect(said(missing)).toContain("Say which field");
		expect((await browserSteps(computer, [])).isError).toBe(true);
		const many = Array.from({ length: BROWSER_STEPS_MAX + 1 }, () => ({ ref: "3", do: "click" as const }));
		expect(said(await browserSteps(computer, many))).toContain(`At most ${BROWSER_STEPS_MAX} steps`);
	});
});

describe("what browser_steps shows the reviewer after outside text", () => {
	it("all the typing of its steps on the page's site; nothing for clicks and vault fills", () => {
		expect(
			computerActionShown(
				"browser_steps",
				{
					steps: [
						{ ref: "3", do: "type", text: "Ada" },
						{ ref: "4", do: "click" },
						{ ref: "9", do: "type", vaultItem: "v1", field: "password" },
						{ ref: "dialog", do: "accept", text: "yes" },
					],
				},
				"https://forms.example.com/a?b",
			),
		).toEqual({ on: "a web page", page: "https://forms.example.com", types: "Ada\nyes" });
		expect(computerActionShown("browser_steps", { steps: [{ ref: "4", do: "click" }] })).toBeUndefined();
	});
});
