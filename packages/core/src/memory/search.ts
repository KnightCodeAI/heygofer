import type { NotesStore, StoredNote } from "./notes.ts";
import { mainPoint, noteMatcher, SEARCH_TEXT_MAX, searchTerms, telling } from "./words.ts";

export interface Embedder {
	model: string;
	embed(texts: string[]): Promise<number[][]>;
}

export interface NoteHit {
	name: string;
	description: string;
	version: number;
	updatedAt: number;
	score: number;
}

const DAY = 86_400_000;
const MIN_SIMILARITY = 0.35;

function cosine(a: number[], b: number[]): number {
	let dot = 0;
	let na = 0;
	let nb = 0;
	for (let i = 0; i < Math.min(a.length, b.length); i++) {
		dot += a[i]! * b[i]!;
		na += a[i]! * a[i]!;
		nb += b[i]! * b[i]!;
	}
	return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

const recency = (note: StoredNote, now: number) =>
	note.evergreen ? 1 : 1 + 0.5 * Math.exp(-Math.max(0, now - note.updatedAt) / (30 * DAY));

async function vectorsFor(store: NotesStore, notes: StoredNote[], embedder: Embedder): Promise<Map<string, number[]>> {
	const vectors = new Map<string, number[]>();
	const missing: StoredNote[] = [];
	for (const note of notes) {
		const vector = await store.vector(note.name, note.version, embedder.model);
		if (vector) vectors.set(note.name, vector);
		else missing.push(note);
	}
	if (missing.length > 0) {
		const embedded = await embedder.embed(missing.map((note) => `${note.name}: ${note.description}\n${note.body}`));
		for (const [index, note] of missing.entries()) {
			const vector = embedded[index];
			if (!vector) continue;
			await store.setVector(note.name, note.version, embedder.model, vector);
			vectors.set(note.name, vector);
		}
	}
	return vectors;
}

export async function searchNotes(
	store: NotesStore,
	message: string,
	options: { limit: number; embedder?: Embedder; now?: number },
): Promise<NoteHit[]> {
	const notes = await store.active();
	if (notes.length === 0) return [];
	const point = mainPoint(message);
	const queries = [...(point === undefined ? [] : [point]), message.slice(0, SEARCH_TEXT_MAX)];
	const similar = queries.map(() => new Map<string, number>());
	if (options.embedder) {
		try {
			const vectors = await vectorsFor(store, notes, options.embedder);
			for (const [index, wanted] of (await options.embedder.embed(queries)).entries())
				for (const [name, vector] of vectors) {
					const similarity = cosine(wanted, vector);
					if (similarity >= MIN_SIMILARITY) similar[index]?.set(name, similarity);
				}
		} catch {}
	}
	const now = options.now ?? Date.now();
	const matching = noteMatcher(notes);
	const ranked = queries.map((query, index) =>
		ranking(notes, matching(telling(searchTerms(query))), similar[index]!, now),
	);
	const hits = new Map<string, NoteHit>();
	for (let place = 0; place < notes.length; place++)
		for (const hit of ranked.flatMap((list) => list[place] ?? [])) if (!hits.has(hit.name)) hits.set(hit.name, hit);
	return [...hits.values()].slice(0, options.limit);
}

function ranking(
	notes: StoredNote[],
	matches: { note: StoredNote; score: number }[],
	similar: Map<string, number>,
	now: number,
): NoteHit[] {
	const scores = new Map(similar);
	for (const { note, score } of matches)
		scores.set(note.name, (scores.get(note.name) ?? 0) + score / matches[0]!.score);
	const named = new Map(notes.map((note) => [note.name, note]));
	return [...scores]
		.map(([name, score]) => {
			const note = named.get(name)!;
			return {
				name,
				description: note.description,
				version: note.version,
				updatedAt: note.updatedAt,
				score: score * recency(note, now),
			};
		})
		.sort((a, b) => b.score - a.score);
}

export function openAiCompatibleEmbedder(input: { baseUrl: string; apiKey: string; modelId: string }): Embedder {
	return {
		model: input.modelId,
		async embed(texts) {
			const response = await fetch(`${input.baseUrl.replace(/\/$/, "")}/embeddings`, {
				method: "POST",
				headers: { authorization: `Bearer ${input.apiKey}`, "content-type": "application/json" },
				body: JSON.stringify({ model: input.modelId, input: texts }),
			});
			if (!response.ok) throw new Error(`embeddings failed (${response.status})`);
			const body = (await response.json()) as { data: { index: number; embedding: number[] }[] };
			return body.data.sort((a, b) => a.index - b.index).map((item) => item.embedding);
		},
	};
}
