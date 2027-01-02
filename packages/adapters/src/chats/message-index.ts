import { HistoryIndex, type StoredChat } from "@heygofer/core/memory";
import { botsWithNewEntries, entriesFrom } from "@heygofer/core/threads";
import type { Database } from "@heygofer/ports";
import type { EntryId } from "@knightcode/durable";

const INDEX_MS = 2_000;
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

export async function indexNewMessages(database: Database, accountId: string, only?: string): Promise<boolean> {
	const work = (async () => {
		let whole = true;
		for (const botId of only ? [only] : await database.account(accountId, botsWithNewEntries))
			await indexMessages(database, accountId, botId).catch((error: unknown) => {
				whole = false;
				console.error("search: messages were not indexed", botId, error);
			});
		return whole;
	})();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<false>((resolve) => {
		timer = setTimeout(() => resolve(false), INDEX_MS);
	});
	try {
		return await Promise.race([work, late]);
	} finally {
		clearTimeout(timer);
		work.catch(() => undefined);
	}
}
