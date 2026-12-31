import { expect, it } from "vitest";
import { wrongAnswer } from "../src/index.ts";

it("names a field that is missing from an answer, has the wrong type, or is not in the contract", () => {
	const check = (answer: unknown) => wrongAnswer("POST", "/api/billing/top-up", answer);
	expect(check({ url: "https://pay.example" })).toBeUndefined();
	expect(check({})).toMatch(/^topUp: .*url/);
	expect(check({ url: 1 })).toMatch(/^topUp: \/url/);
	expect(check({ url: "https://pay.example", customer: "cus_1", metadata: { account: "acc_1" } })).toBe(
		"topUp: not in its schema: .customer, .metadata, .metadata.account",
	);
	expect(wrongAnswer("GET", "/healthz", { ok: true })).toBeUndefined();
});
