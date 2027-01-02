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

it("names an undeclared field on one list item although another item of the list declares it", () => {
	const message = { kind: "message", id: "m1", role: "assistant", text: "Hi", createdAt: 1 };
	const event = { kind: "event", id: "e1", text: "Renamed", createdAt: 2 };
	const check = (entries: unknown[]) =>
		wrongAnswer("POST", "/api/bots/b1/history", { entries, running: false, hasEarlier: false });
	expect(check([message, event])).toBeUndefined();
	expect(check([message, { ...event, role: "assistant" }])).toBe("getHistory: not in its schema: .entries[].role");
	expect(check([{ ...event, role: "assistant" }, message])).toBe("getHistory: not in its schema: .entries[].role");
});
