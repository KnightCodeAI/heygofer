import { describe, expect, it } from "vitest";
import { sharedText } from "../src/framework/share.ts";

describe("share", () => {
	it("joins a share's title, text and link, without repeating a link the text already holds", () => {
		expect(
			sharedText(new URLSearchParams({ title: "An article", text: "Worth reading", url: "https://example.com/a" })),
		).toBe("An article\nWorth reading\nhttps://example.com/a");
		expect(sharedText(new URLSearchParams({ text: "See https://example.com/a", url: "https://example.com/a" }))).toBe(
			"See https://example.com/a",
		);
		expect(sharedText(new URLSearchParams({ title: " ", text: "" }))).toBeUndefined();
		expect(sharedText(new URLSearchParams({ text: "x".repeat(9_000) }))).toHaveLength(8_000);
	});
});
