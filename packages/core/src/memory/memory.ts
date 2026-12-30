import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import type { Database } from "@heygofer/ports";
import type { Conversation } from "@knightcode/durable";
import { NotesStore } from "./notes.ts";
import {
	type Helper,
	notesInPrompt,
	RECALL_ENTRY,
	type RecallData,
	renderRecalled,
	renderStandingRules,
	selectRecall,
	standingRules,
} from "./recall.ts";
import { type Embedder, searchNotes } from "./search.ts";

const context = BACKGROUND_CONTEXT;
const CANDIDATES = 20;

export async function recallNotes(input: {
	database: Database;
	accountId: string;
	botId: string;
	root: Conversation;
	message: string;
	requestId: string;
	helper?: Helper;
	embedder?: Embedder;
}): Promise<string[]> {
	const { database, accountId, botId, root } = input;
	const inBot = <T>(work: (store: NotesStore) => Promise<T>) =>
		database.account(accountId, (sql) => work(new NotesStore(sql, accountId, botId)));
	const rules = standingRules(await inBot((store) => store.active()));
	const ruled = new Set(rules.map((rule) => rule.name));
	const candidates = (
		await inBot((store) =>
			searchNotes(store, input.message, { limit: CANDIDATES, ...(input.embedder ? { embedder: input.embedder } : {}) }),
		)
	).filter((hit) => !ruled.has(hit.name));
	const inPrompt = candidates.length ? notesInPrompt(await root.context(context)) : new Set<string>();
	const names = candidates.length
		? await selectRecall({
				message: input.message,
				candidates,
				inPrompt,
				...(input.helper ? { helper: input.helper } : {}),
			})
		: [];
	const notes = await inBot(async (store) => {
		const read = [];
		for (const name of names) read.push(await store.get(name));
		return read.filter((note) => note !== undefined);
	});
	if (notes.length === 0 && rules.length === 0) return [];
	const data: RecallData = { notes: notes.map((note) => ({ name: note.name, version: note.version })) };
	const content = [notes.length ? renderRecalled(notes) : "", renderStandingRules(rules)].filter(Boolean).join("\n\n");
	await root.submit(
		{
			type: "write",
			requestId: `recall:${input.requestId}`,
			entry: {
				kind: RECALL_ENTRY,
				model: [{ role: "user", content, timestamp: Date.now() }],
				data,
			},
		},
		context,
	);
	return notes.map((note) => note.name);
}
