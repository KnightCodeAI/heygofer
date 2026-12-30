import { afterEach, expect, it, vi } from "vitest";
import { watching } from "../src/framework/reply-sound.ts";

afterEach(() => vi.unstubAllGlobals());

it("knows which chat is open, and that an address it cannot read is none", () => {
	vi.stubGlobal("document", { hidden: false, hasFocus: () => true });
	vi.stubGlobal("location", { pathname: "/bots/b1/files" });
	expect(watching("b1")).toBe(true);
	vi.stubGlobal("location", { pathname: "/bots/%" });
	expect(watching("b1")).toBe(false);
});
