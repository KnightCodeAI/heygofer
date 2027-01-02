import { expect, it } from "vitest";
import { OnceRequest } from "../src/account/once.ts";

it("clears on a second try what the first one gave, also when the field is there without a value", () => {
	const once = new OnceRequest({} as never, "acct-1", "routine", "request-1");
	const made = { id: "r1", marks: { model: "the first try's model" }, at: 0 };
	const now: { model?: string | null | undefined } = { model: undefined };
	expect(once.changed(made, now, { model: null })).toEqual({ model: null });
	expect(once.changed(made, {}, { model: null })).toEqual({ model: null });
});
