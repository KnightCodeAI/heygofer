import { ApiError } from "@heygofer/protocol";
import { expect, it } from "vitest";
import { notStarted } from "../src/shared/pages/not-started.ts";

it("says why a page's button did not start, in words the owner can use", () => {
	const lapsed = "Your plan has lapsed: routines are paused until you subscribe again.";
	expect(notStarted(new ApiError(402, "plan", lapsed))).toEqual({
		text: "That did not start",
		detail: lapsed,
		tone: "error",
	});
	expect(notStarted(new ApiError(503, "unreachable")).detail).toBe("The server did not answer. Try again in a moment.");
	expect(notStarted(new ApiError(404, "not_found", "no routine rt_81")).detail).toBe(
		"What it starts is no longer there. Ask the bot about it in the chat.",
	);
});
