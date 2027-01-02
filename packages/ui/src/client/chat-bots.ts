import type { Bot } from "@heygofer/protocol";

export type ChatBots = ReadonlyMap<string, Bot>;

const same = (a: Bot, b: Bot): boolean =>
	(Object.keys({ ...a, ...b }) as (keyof Bot)[]).every(
		(key) => a[key] === b[key] || (typeof a[key] === "object" && JSON.stringify(a[key]) === JSON.stringify(b[key])),
	);

export function chatBots(before: ChatBots, bots: readonly Bot[]): ChatBots {
	const now = new Map(
		bots.map((bot) => {
			const { preview: _preview, lastActivityAt: _at, unreadRev: _rev, ...rest } = bot;
			const shown = { ...rest, unread: 0 };
			const known = before.get(bot.id);
			return [bot.id, known && same(known, shown) ? known : shown];
		}),
	);
	return now.size === before.size && [...now].every(([id, bot]) => before.get(id) === bot) ? before : now;
}
