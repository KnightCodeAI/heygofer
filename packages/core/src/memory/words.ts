const UNSPACED =
	"\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Thai}\\p{Script=Lao}\\p{Script=Khmer}\\p{Script=Myanmar}";
const RUNS = new RegExp(`[${UNSPACED}]+|(?:(?![${UNSPACED}])[\\p{L}\\p{M}\\p{N}])+`, "gu");
const WITHOUT_SPACES = new RegExp(`^[${UNSPACED}]`, "u");
const JOINED = /[\p{L}\p{N}]+(?:[@._:/-][\p{L}\p{N}]+)+/gu;
const PARTICLE = /^[\p{Script=Hiragana}]$/u;
const LETTER = /[\p{L}\p{N}]/u;
const PREFIX_FROM = 5;
const LONG_MESSAGE = 200;

const STOP_WORDS = new Set(
	"a about after all also am an and any are as at be been before but by can could did didn do does doesn don for from get go had has have he her here him his how i if in into is isn it its just let ll me more much my no not now of on only or our out please re she should so some tell than that the their them then there these they this those to too up us ve was we were what when where which who why will with won would you your".split(
		" ",
	),
);

export interface SearchTerm {
	word: string;
	within: boolean;
	prefix?: string;
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });
const normal = (text: string) => text.normalize("NFKC").toLowerCase();

const singular = (word: string) =>
	word.length > 4 && word.endsWith("ies")
		? word.slice(0, -3)
		: word.length > 3 && /[^sui]s$/.test(word)
			? word.slice(0, -1)
			: word;

export function searchTerms(query: string): SearchTerm[] {
	const text = normal(query);
	const terms = new Map<string, SearchTerm>();
	const add = (term: SearchTerm) => void terms.set(term.word, terms.get(term.word) ?? term);
	for (const [joined] of text.matchAll(JOINED)) add({ word: joined, within: true });
	for (const [run] of text.matchAll(RUNS)) {
		if (WITHOUT_SPACES.test(run)) {
			for (const { segment, isWordLike } of segmenter.segment(run))
				if (isWordLike && !PARTICLE.test(segment)) add({ word: segment, within: true });
			continue;
		}
		if ([...run].length < 2) continue;
		const stem = singular(run);
		add({ word: run, within: false, ...(stem.length >= PREFIX_FROM ? { prefix: stem } : {}) });
	}
	return [...terms.values()];
}

export const telling = (terms: readonly SearchTerm[]) => terms.filter((term) => !STOP_WORDS.has(term.word));

export function askedTerms(query: string): SearchTerm[] {
	const all = searchTerms(query);
	const words = telling(all);
	return words.length > 0 ? words : all;
}

function matcher(terms: readonly SearchTerm[]): (text: string) => SearchTerm[] {
	const plain = terms.filter((term) => !term.within);
	return (text) => {
		const lower = normal(text);
		const words = [...new Set(lower.match(RUNS) ?? [])];
		return [
			...terms.filter((term) => term.within && lower.includes(term.word)),
			...plain.filter((term) =>
				words.some((word) => (term.prefix ? word.startsWith(term.prefix) : singular(word) === singular(term.word))),
			),
		];
	};
}

export function matchingNotes<Note extends { name: string; description: string; body: string }>(
	notes: readonly Note[],
	terms: readonly SearchTerm[],
): { note: Note; score: number }[] {
	const matching = matcher(terms);
	const found = notes.map((note) => ({ note, terms: matching(`${note.name} ${note.description} ${note.body}`) }));
	const counts = new Map<string, number>();
	for (const { terms } of found) for (const { word } of terms) counts.set(word, (counts.get(word) ?? 0) + 1);
	return found
		.filter(({ terms }) => terms.length > 0)
		.map(({ note, terms }) => ({
			note,
			score: terms.reduce((sum, { word }) => sum + Math.log(1 + notes.length / counts.get(word)!), 0),
		}))
		.sort((a, b) => b.score - a.score);
}

export const tsqueryOf = ({ word, prefix }: SearchTerm): string =>
	prefix ? `${prefix}:*` : [...new Set([word, singular(word), `${word}s`])].join(" | ");

export function mainPoint(message: string): string | undefined {
	if (message.length <= LONG_MESSAGE) return undefined;
	const sentences = message.split(/(?<=[。！？])|(?<=[.!?؟])\s+|\n+/).map((sentence) => sentence.trim());
	const asked = sentences.findLast((sentence) => /[?？؟]$/.test(sentence));
	return (asked ?? sentences.findLast((sentence) => LETTER.test(sentence)))?.slice(-LONG_MESSAGE);
}
