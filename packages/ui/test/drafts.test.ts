import { describe, expect, it, vi } from "vitest";
import { ChatDesks, deskKey } from "../src/client/drafts.ts";

const notes = { name: "notes.txt" } as File;

describe("what is in a chat's message box", () => {
	it("stays with its chat, and a routine has its own", () => {
		const desks = new ChatDesks();
		desks.draft(deskKey({ botId: "b1" }), () => ({ text: "for b1" }));
		desks.draft(deskKey({ botId: "b1" }, "r1"), () => ({ text: "for the routine" }));
		desks.draft(deskKey({ groupId: "b1" }), () => ({ text: "for the group" }));
		expect(
			[deskKey({ botId: "b1" }), deskKey({ botId: "b1" }, "r1"), deskKey({ groupId: "b1" })].map(
				(key) => desks.read(key).draft.text,
			),
		).toEqual(["for b1", "for the routine", "for the group"]);
	});

	it("takes a message back above what was typed since, with its files and its reply", () => {
		const desks = new ChatDesks();
		desks.draft("bot:b1", () => ({ text: "typed since" }));
		desks.putBack("bot:b1", { text: "not sent", files: [notes], replyTo: { id: "m1", text: "Hi" } });
		expect(desks.read("bot:b1").draft).toEqual({
			text: "not sent\ntyped since",
			files: [notes],
			replyTo: { id: "m1", text: "Hi" },
			quote: undefined,
		});
	});

	it("counts as a draft while any chat holds text, a file or a paste that waits for a choice", () => {
		const desks = new ChatDesks();
		const told = vi.fn();
		desks.subscribe(told);
		const holds = [{ text: "a" }, { files: [notes] }, { paste: { text: "long", start: 0, end: 0 } }].map((draft) => {
			desks.draft("bot:b2", () => draft);
			const any = desks.anyDraft;
			desks.draft("bot:b2", () => ({ text: " ", files: [], paste: undefined }));
			return [any, desks.anyDraft];
		});
		expect(holds).toEqual([
			[true, false],
			[true, false],
			[true, false],
		]);
		expect(told).toHaveBeenCalledTimes(6);
	});

	it("shows what is being uploaded until each one ends, also when one fails", async () => {
		const desks = new ChatDesks();
		const names = () => desks.read("bot:b1").uploading?.flat();
		let end = () => undefined as void;
		const first = desks.whileUploading("bot:b1", ["a.pdf"], () => new Promise<void>((resolve) => (end = resolve)));
		const second = desks.whileUploading("bot:b1", ["a.pdf", "b.pdf"], () => Promise.reject(new Error("refused")));
		expect(names()).toEqual(["a.pdf", "a.pdf", "b.pdf"]);
		await expect(second).rejects.toThrow("refused");
		expect(names()).toEqual(["a.pdf"]);
		end();
		await first;
		expect(names()).toEqual([]);
		expect(desks.read("bot:b2").uploading).toBeUndefined();
	});
});
