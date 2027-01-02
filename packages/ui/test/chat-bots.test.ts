import { defaultSeed } from "@heygofer/protocol";
import { expect, it } from "vitest";
import { chatBots } from "../src/client/chat-bots.ts";

it("a chat's bots stay the same objects when only what the bot list shows of them changes", () => {
	const { bots } = defaultSeed();
	const [first, second] = [bots[0]!, bots[1]!];
	const before = chatBots(new Map(), bots);
	const listed = bots.map((bot) =>
		bot === first ? { ...bot, unread: 7, unreadRev: 7, preview: "New", lastActivityAt: 1 } : bot,
	);
	expect(chatBots(before, listed)).toBe(before);
	expect(before.get(first.id)!.unread).toBe(0);
	const renamed = chatBots(
		before,
		bots.map((bot) => (bot === first ? { ...bot, name: "Renamed" } : bot)),
	);
	expect(renamed.get(first.id)!.name).toBe("Renamed");
	expect(renamed.get(second.id)).toBe(before.get(second.id));
	expect(chatBots(before, bots.slice(1)).has(first.id)).toBe(false);
});
