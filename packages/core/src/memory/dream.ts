import type { Database, Sql } from "@heygofer/ports";
import { absoluteDates, isoDay, type NoteInput, NotesStore, type StoredNote } from "./notes.ts";
import type { Helper } from "./recall.ts";

export async function countRun(sql: Sql, accountId: string, botId: string): Promise<void> {
	await sql.query(
		"INSERT INTO memory_dream_state (bot_id, account_id, last_at, runs) VALUES ($1, $2, 0, 1) ON CONFLICT (bot_id) DO UPDATE SET runs = memory_dream_state.runs + 1",
		[botId, accountId],
	);
}

type Plan = { delete?: string[]; merge?: { name: string; description: string; body: string; from: string[] }[] };

function parsePlan(reply: string): Plan {
	const start = reply.indexOf("{");
	const end = reply.lastIndexOf("}");
	if (start < 0 || end <= start) return {};
	try {
		return JSON.parse(reply.slice(start, end + 1)) as Plan;
	} catch {
		return {};
	}
}

export async function dream(
	bot: { database: Database; accountId: string; botId: string; helper: Helper },
	options: { minHours: number; minRuns: number; now?: number },
): Promise<{ ran: boolean; deleted: string[]; merged: string[] }> {
	const now = options.now ?? Date.now();
	const inBot = <T>(work: (notes: NotesStore, sql: Sql) => Promise<T>) =>
		bot.database.account(bot.accountId, (sql) => work(new NotesStore(sql, bot.accountId, bot.botId), sql));
	const state = await inBot(
		async (_notes, sql) =>
			(
				await sql.query<{ last_at: string; runs: number }>(
					"SELECT last_at, runs FROM memory_dream_state WHERE bot_id = $1",
					[bot.botId],
				)
			).rows[0],
	);
	if (!state || now - Number(state.last_at) < options.minHours * 3_600_000 || state.runs < options.minRuns)
		return { ran: false, deleted: [], merged: [] };
	const deleted: string[] = [];
	const merged: string[] = [];
	const notes = await inBot(async (store) => {
		await store.letGoEnded(now);
		for (const note of await store.active(now)) {
			const body = absoluteDates(note.body, note.updatedAt);
			if (body !== note.body) await store.write({ ...note, body }, note.updatedAt);
		}
		const seen = new Map<string, StoredNote>();
		for (const note of await store.active(now)) {
			const key = note.body.trim().toLowerCase();
			if (seen.has(key)) {
				await store.letGo(note.name, "duplicate", now);
				deleted.push(note.name);
			} else seen.set(key, note);
		}
		return store.active(now);
	});
	if (notes.length > 1) {
		const plan = parsePlan(
			await bot.helper(
				"You tidy a bot's notes. Merge notes that say the same thing, and delete notes a newer note contradicts. Keep " +
					'everything else. Reply with JSON: {"delete": [names], "merge": [{"name", "description", "body", "from": [names]}]}.',
				notes
					.map((note) => `## ${note.name} (${isoDay(note.updatedAt)}): ${note.description}\n${note.body}`)
					.join("\n\n"),
			),
		);
		const read = new Map(notes.map((note) => [note.name, note.version]));
		await inBot(async (store) => {
			await store.lock();
			const asRead = async (name: string) => {
				const note = read.has(name) ? await store.get(name) : undefined;
				return note && note.version === read.get(name) && !note.letGo && !note.pending ? note : undefined;
			};
			for (const merge of plan.merge ?? []) {
				const from = [...new Set(merge.from ?? [])].filter((name) => read.has(name));
				if (from.length === 0 || typeof merge.name !== "string" || typeof merge.body !== "string") continue;
				const sources = (await Promise.all(from.map(asRead))).filter((note) => note !== undefined);
				if (sources.length < from.length || (!from.includes(merge.name) && (await store.get(merge.name)))) continue;
				const newest = Math.max(...sources.map((note) => note.updatedAt));
				for (const name of from) if (name !== merge.name) await store.letGo(name, "merged", now);
				await store.write(
					{ name: merge.name, description: merge.description ?? merge.name, body: merge.body, ...mergedKeeps(sources) },
					newest,
				);
				merged.push(merge.name);
			}
			for (const name of plan.delete ?? [])
				if (await asRead(name)) {
					await store.letGo(name, "contradicted", now);
					deleted.push(name);
				}
		});
	}
	await inBot(async (store, sql) => {
		await store.purgeLetGo(now);
		await sql.query("UPDATE memory_dream_state SET last_at = $1, runs = 0 WHERE bot_id = $2", [now, bot.botId]);
	});
	return { ran: true, deleted, merged };
}

export function mergedKeeps(
	sources: readonly Pick<StoredNote, "type" | "evergreen" | "endsOn" | "quote" | "outside" | "site" | "updatedAt">[],
): Pick<NoteInput, "type" | "evergreen" | "endsOn" | "quote" | "outside" | "site" | "pending"> {
	const newestFirst = [...sources].sort((a, b) => b.updatedAt - a.updatedAt);
	const quote = newestFirst.find((note) => note.quote)?.quote;
	const ends = sources.every((note) => note.endsOn)
		? sources
				.map((note) => note.endsOn!)
				.sort()
				.at(-1)
		: undefined;
	const type = sources.every((note) => note.type === sources[0]!.type) ? sources[0]!.type : newestFirst[0]!.type;
	const site = sources[0]!.site;
	return {
		type,
		...(site && sources.every((note) => note.site === site) ? { site } : {}),
		...(sources.every((note) => note.evergreen) ? { evergreen: true } : {}),
		...(ends ? { endsOn: ends } : {}),
		...(quote ? { quote } : {}),
		...(sources.some((note) => note.outside) ? { outside: true, pending: false } : {}),
	};
}
