import { expect, it } from "vitest";
import { asksForComputer, latestUserText, onComputerText } from "../src/computers/computer-asked.ts";
import { type BrowserRequest, computerTools } from "../src/computers/browser-tools.ts";

it("reads the owner asking for the computer, its browser or screen, and not a request to avoid it", () => {
	for (const text of [
		"Use your computer and tell me what is the latest version of knightcode",
		"can you open it in your browser?",
		"check the price using the browser",
		"Did you open it in the browser of yours?",
		"look it up on your computer please",
		"open the changelog in your own browser",
	])
		expect(asksForComputer(text), text).toBe(true);
	for (const text of [
		"What is the latest version of knightcode?",
		"don't use your browser, just tell me",
		"no need to use the computer for this",
		"my computer is slow today",
	])
		expect(asksForComputer(text), text).toBe(false);
});

it("takes the latest user message, in either content form", () => {
	expect(
		latestUserText([
			{ role: "user", content: "first" },
			{ role: "assistant", content: [{ type: "text", text: "ok" }] },
			{ role: "user", content: [{ type: "text", text: "Use your computer" }] },
			{ role: "toolResult", content: [{ type: "text", text: "page" }] },
		]),
	).toBe("Use your computer");
	expect(latestUserText([])).toBe("");
});

it("says where to do it instead: the page in the browser, or a search there", () => {
	expect(onComputerText("web_fetch", { url: "https://knightcode.dev/changelog" })).toContain(
		"open https://knightcode.dev/changelog with browser_navigate",
	);
	expect(onComputerText("web_search", { query: "knightcode latest" })).toContain(
		"https://duckduckgo.com/?q=knightcode%20latest",
	);
});

it("opens a page and shows its text and elements in the same call", async () => {
	const requests: BrowserRequest[] = [];
	const tools = computerTools({
		browser: async (request) => {
			requests.push(request);
			return request.action === "snapshot"
				? { url: "https://knightcode.dev/changelog", title: "Changelog", snapshot: "Page text:\nv0.27.1" }
				: { url: "https://knightcode.dev/changelog", title: "Changelog" };
		},
		desktop: async () => ({}),
		fillLogin: async () => ({}),
		showScreen: async () => "screen.png",
	});
	const navigate = tools.find((tool) => tool.name === "browser_navigate")!;
	const result = (await (navigate.execute as (...args: unknown[]) => unknown)(
		{ url: "https://knightcode.dev/changelog" },
		undefined as never,
		undefined as never,
	)) as {
		output: { text: string }[];
	};
	expect(requests.map((request) => request.action)).toEqual(["navigate", "snapshot"]);
	expect(result.output[0]!.text).toContain("v0.27.1");
});
