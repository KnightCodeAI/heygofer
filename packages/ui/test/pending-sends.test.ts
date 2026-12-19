import { expect, it } from "vitest";
import { unconfirmedSends } from "../src/features/chat/Thread.tsx";

const row = (id: string) => ({ id, text: id, at: 0 });
const msgs = (...ids: string[]) => ids.map((id) => ({ id }));

it("confirms sends by the user messages that arrive after the last one at send time", () => {
	const pending = { after: "m3", rows: [row("a"), row("b")] };
	expect(unconfirmedSends(msgs("m1", "m2", "m3"), pending)).toHaveLength(2);
	expect(unconfirmedSends(msgs("m1", "m2", "m3", "n1"), pending)).toEqual([row("b")]);
	expect(unconfirmedSends(msgs("m2", "m3", "n1"), pending)).toEqual([row("b")]);
	expect(unconfirmedSends(msgs("m3", "n1", "n2"), pending)).toEqual([]);
	expect(unconfirmedSends(msgs("m0", "m1", "m2", "m3"), pending)).toHaveLength(2);
	expect(unconfirmedSends(msgs(), { rows: [row("a")] })).toHaveLength(1);
	expect(unconfirmedSends(msgs("n1"), { rows: [row("a")] })).toEqual([]);
});

it("does not bring back what the server has once the chat was cleared, and keeps what it has not", () => {
	const stored = { ...row("a"), stored: true };
	expect(unconfirmedSends(msgs(), { after: "m3", rows: [stored] })).toEqual([]);
	expect(unconfirmedSends(msgs(), { after: "m3", rows: [stored, row("b")] })).toEqual([row("b")]);
	expect(unconfirmedSends(msgs("m3"), { after: "m3", rows: [stored] })).toEqual([stored]);
});
