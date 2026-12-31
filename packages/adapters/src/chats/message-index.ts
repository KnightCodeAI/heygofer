import { HistoryIndex, type StoredChat } from "@heygofer/core/memory";
import { botsWithNewEntries, entriesFrom } from "@heygofer/core/threads";
import type { Database } from "@heygofer/ports";
import type { EntryId } from "@knightcode/durable";

const INDEX_MS = 5_000;
const indexing = new Map<string, Promise<void>>();

export function indexMessages(database: Database, accountId: string, botId: string): Promise<void> {
	const running = indexing.get(botId);
	if (running) return running;
	const chat: StoredChat = {
		entries: async ({ minEntryId = 0 as EntryId }, limit) => ({
			items: await database.account(accountId, (sql) => entriesFrom(sql, botId, Number(minEntryId), limit)),
		}),
	};
	const work = new HistoryIndex(database, accountId, botId, async () => chat)
		.sync()
		.finally(() => indexing.delete(botId));
	indexing.set(botId, work);
	return work;
}

export async function indexNewMessages(database: Database, accountId: string): Promise<void> {
	const work = (async () => {
		for (const botId of await database.account(accountId, botsWithNewEntries))
			await indexMessages(database, accountId, botId);
	})();
	work.catch(() => undefined);
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error("the old messages are still being prepared for search")), INDEX_MS);
	});
	try {
		await Promise.race([work, late]);
	} finally {
		clearTimeout(timer);
	}
}
