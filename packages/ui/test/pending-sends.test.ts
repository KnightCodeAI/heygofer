import { expect, it } from "vitest";
import { allArrived, unconfirmedSends, withSend } from "../src/features/chat/Thread.tsx";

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

it("draws only what the server does not have while the view does not reach the last message at send time", () => {
	const stored = { ...row("a"), stored: true };
	expect(unconfirmedSends(msgs(), { after: "m3", rows: [stored] })).toEqual([]);
	expect(unconfirmedSends(msgs(), { after: "m3", rows: [stored, row("b")] })).toEqual([row("b")]);
	expect(unconfirmedSends(msgs("m3"), { after: "m3", rows: [stored] })).toEqual([stored]);
});

it("keeps a queued message through the older view the server sends first when a chat opens again", () => {
	const queued = { after: "m3", rows: [{ ...row("a"), stored: true }] };
	expect([msgs("m1"), msgs("m1", "m2"), msgs("m1", "m2", "m3")].map((sent) => allArrived(sent, queued))).toEqual([
		false,
		false,
		false,
	]);
	expect(allArrived(msgs("m1", "m2", "m3", "n1"), queued)).toBe(true);
});

it("adds a second send to a queued message that the view does not reach yet", () => {
	const queued = { after: "m3", rows: [{ ...row("a"), stored: true }] };
	const both = withSend(msgs("m1"), queued, row("b"));
	expect(both).toEqual({ after: "m3", rows: [...queued.rows, row("b")] });
	expect(unconfirmedSends(msgs("m1", "m2", "m3"), both)).toEqual(both.rows);
	expect(withSend(msgs("m3", "n1"), queued, row("b"))).toEqual({ after: "n1", rows: [row("b")] });
});
