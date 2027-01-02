import type { Database, Sql } from "@heygofer/ports";
import { absoluteDates, isoDay, type NoteInput, noteName, NotesStore, type StoredNote } from "./notes.ts";
import type { Helper } from "./recall.ts";

export async function countRun(sql: Sql, accountId: string, botId: string): Promise<void> {
	await sql.query(
		"INSERT INTO memory_dream_state (bot_id, account_id, last_at, runs) VALUES ($1, $2, 0, 1) ON CONFLICT (bot_id) DO UPDATE SET runs = memory_dream_state.runs + 1",
		[botId, accountId],
	);
}

type Plan = {
	delete: { name: string; newer: string }[];
	merge: { name: string; description: string; body: string; from: string[] }[];
};

const texts = (value: unknown): string[] =>
	Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];

function parsePlan(reply: string): Plan {
	const plan: Plan = { delete: [], merge: [] };
	const start = reply.indexOf("{");
	const end = reply.lastIndexOf("}");
	if (start < 0 || end <= start) return plan;
	let given: Record<string, unknown>;
	try {
		given = JSON.parse(reply.slice(start, end + 1)) as Record<string, unknown>;
	} catch {
		return plan;
	}
	for (const item of Array.isArray(given.merge) ? (given.merge as unknown[]) : []) {
		const merge = (item ?? {}) as Record<string, unknown>;
		const name = typeof merge.name === "string" ? noteName(merge.name) : "";
		if (!name || typeof merge.body !== "string") continue;
		const description = typeof merge.description === "string" ? merge.description : name;
		plan.merge.push({ name, description, body: merge.body, from: texts(merge.from) });
	}
	for (const item of Array.isArray(given.delete) ? (given.delete as unknown[]) : []) {
		const { name, newer } = (item ?? {}) as Record<string, unknown>;
		if (typeof name === "string" && typeof newer === "string") plan.delete.push({ name, newer });
	}
	return plan;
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
		await store.lock();
		await store.letGoEnded(now);
		for (const note of await store.active(now)) {
			const body = absoluteDates(note.body, note.updatedAt);
			if (body !== note.body) await store.write({ ...note, body }, note.updatedAt);
		}
		const seen = new Map<string, StoredNote>();
		for (const note of await store.active(now)) {
			const key = `${note.site ?? ""}\n${note.body.trim().toLowerCase()}`;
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
					"everything else. A note that is only for one website says nothing about another website, so neither merge nor " +
					"delete it because of a note for another one. For each note to delete, name the newer note that contradicts it: the notes " +
					"are listed newest first. " +
					'Reply with JSON: {"delete": [{"name", "newer"}], "merge": [{"name", "description", "body", "from": [names]}]}.',
				notes
					.map(
						(note) =>
							`## ${note.name}${note.site ? `, only for ${note.site}` : ""} (${isoDay(note.updatedAt)}): ${note.description}\n${note.body}`,
					)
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
			const current = new Map((await store.active(now)).map((note) => [note.name, note.version]));
			const unchanged = current.size === read.size && notes.every((note) => current.get(note.name) === note.version);
			for (const merge of plan.merge) {
				const from = [...new Set(merge.from)].filter((name) => read.has(name));
				if (from.length === 0) continue;
				const sources = [];
				for (const name of from) {
					const note = await asRead(name);
					if (note) sources.push(note);
				}
				if (sources.length < from.length || (!from.includes(merge.name) && (await store.get(merge.name)))) continue;
				if (new Set(sources.flatMap((note) => note.site ?? [])).size > 1) continue;
				const newest = Math.max(...sources.map((note) => note.updatedAt));
				for (const name of from) if (name !== merge.name) await store.letGo(name, "merged", now);
				await store.write(
					{ name: merge.name, description: merge.description, body: merge.body, ...mergedKeeps(sources) },
					newest,
				);
				merged.push(merge.name);
			}
			const shown = new Map(notes.map((note) => [note.name, note]));
			for (const { name, newer } of plan.delete) {
				const [old, by] = [shown.get(name), shown.get(newer)];
				if (!unchanged || !old || !by || by.updatedAt <= old.updatedAt || !(await asRead(name))) continue;
				if (by.site && old.site !== by.site) continue;
				await store.letGo(name, "contradicted", now);
				deleted.push(name);
			}
		});
	}
	await inBot(async (store, sql) => {
		await store.lock();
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
	const sites = new Set(sources.flatMap((note) => note.site ?? []));
	return {
		type,
		...(sites.size === 1 ? { site: [...sites][0] } : {}),
		...(sources.every((note) => note.evergreen) ? { evergreen: true } : {}),
		...(ends ? { endsOn: ends } : {}),
		...(quote ? { quote } : {}),
		...(sources.some((note) => note.outside) ? { outside: true, pending: false } : {}),
	};
}
