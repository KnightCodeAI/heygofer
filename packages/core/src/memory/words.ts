const usedIn = (...scripts: string[]) => `[${scripts.map((script) => `\\p{Script_Extensions=${script}}`).join("")}]`;
const UNSPACED = `[${usedIn("Han", "Hiragana", "Katakana", "Thai", "Lao", "Khmer", "Myanmar")}--${usedIn("Latin", "Cyrillic", "Greek")}]`;
const RUNS = new RegExp(`${UNSPACED}+|(?:(?!${UNSPACED})[\\p{L}\\p{M}\\p{N}])+`, "gv");
const WITHOUT_SPACES = new RegExp(`^${UNSPACED}`, "v");
const PART = `[[\\p{L}\\p{N}]--[${UNSPACED}${usedIn("Hangul")}]]`;
const JOINED = new RegExp(`(?<!${PART})${PART}+(?:[@._:\\/\\-]${PART}+)+`, "gv");
const JOINT = /[@._:/-]/;
const PARTICLE = /^[\p{Script=Hiragana}]$/u;
const LETTER = /[\p{L}\p{N}]/u;
const PREFIX_FROM = 5;
const LONG_MESSAGE = 200;
export const SEARCH_TEXT_MAX = 2_000;

const STOP_WORDS = new Set(
	"a about after all also am an and any anything are as at be been before but by can could did didn do does doesn don for from get go had has have he her here him his how i if in into is isn it its just know let like ll me more much my need no not now of on only or our out please re really said say see she should so some something tell than that the their them then there these they thing things think this those to too up us ve want was we were what when where which who why will with won would you your".split(
		" ",
	),
);

export interface SearchTerm {
	word: string;
	within: boolean;
	forms: string[];
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });
const normal = (text: string) => text.normalize("NFC").toLowerCase();

function formsOf(word: string): string[] {
	if (word === "news") return [word];
	if (word.length > 4 && /[^aeiou]ies$/.test(word)) return [word, `${word.slice(0, -3)}y`, word.slice(0, -1)];
	if (/..(?:[sxz]|[cs]h)es$/.test(word)) return [word, word.slice(0, -2), word.slice(0, -1)];
	return word.length > 3 && /[^sui]s$/.test(word) ? [word, word.slice(0, -1)] : [word];
}

export function searchTerms(query: string): SearchTerm[] {
	const text = normal(query.slice(0, SEARCH_TEXT_MAX));
	const terms: SearchTerm[] = [];
	const taken = new Set<string>();
	const add = (word: string, within: boolean, forms: string[]) => {
		if (!forms.some((form) => taken.has(form))) terms.push({ word, within, forms });
		for (const form of forms) taken.add(form);
	};
	for (const [joined] of text.matchAll(JOINED)) add(joined, true, [joined]);
	for (const [run] of text.matchAll(RUNS)) {
		if (!WITHOUT_SPACES.test(run)) {
			if ([...run].length > 1) add(run, false, formsOf(run));
			continue;
		}
		for (const { segment, isWordLike } of segmenter.segment(run))
			if (isWordLike && !PARTICLE.test(segment)) add(segment, true, [segment]);
	}
	return terms;
}

export const telling = (terms: readonly SearchTerm[]) => terms.filter((term) => !STOP_WORDS.has(term.word));

export function askedTerms(query: string): SearchTerm[] {
	const all = searchTerms(query);
	const words = telling(all);
	return words.length > 0 ? words : all;
}

export function wholeFirst(terms: readonly SearchTerm[]): SearchTerm[] {
	const parts = new Set(terms.filter(({ word }) => JOINT.test(word)).flatMap(({ word }) => word.split(JOINT)));
	const isPart = (term: SearchTerm) => parts.has(term.word);
	return [...terms.filter((term) => !isPart(term)), ...terms.filter(isPart)];
}

function addTo<Key, Item>(map: Map<Key, Set<Item>>, key: Key, item: Item): void {
	const held = map.get(key);
	if (held) held.add(item);
	else map.set(key, new Set([item]));
}

export function noteMatcher<Note extends { name: string; description: string; body: string }>(
	notes: readonly Note[],
): (terms: readonly SearchTerm[]) => { note: Note; score: number }[] {
	const texts = notes.map((note) => normal(`${note.name} ${note.description} ${note.body}`));
	const holding = new Map<string, Set<number>>();
	for (const [index, text] of texts.entries()) for (const [word] of text.matchAll(RUNS)) addTo(holding, word, index);
	const wordsOfForm = new Map<string, Set<string>>();
	for (const word of holding.keys()) for (const form of formsOf(word)) addTo(wordsOfForm, form, word);
	const words = [...holding.keys()];
	const matches = (term: SearchTerm): Iterable<number> => {
		if (term.within) return texts.flatMap((text, index) => (text.includes(term.word) ? [index] : []));
		const alike = new Set(term.forms.flatMap((form) => [...(wordsOfForm.get(form) ?? [])]));
		const prefixes = term.forms.filter((form) => form.length >= PREFIX_FROM);
		if (prefixes.length > 0)
			for (const word of words) if (prefixes.some((prefix) => word.startsWith(prefix))) alike.add(word);
		return new Set([...alike].flatMap((word) => [...holding.get(word)!]));
	};
	return (terms) => {
		const scores = new Map<number, number>();
		for (const term of terms) {
			const found = [...matches(term)];
			const weight = Math.log(1 + notes.length / found.length);
			for (const index of found) scores.set(index, (scores.get(index) ?? 0) + weight);
		}
		return [...scores]
			.sort(([a, first], [b, second]) => second - first || a - b)
			.map(([index, score]) => ({ note: notes[index]!, score }));
	};
}

export function tsqueryOf({ forms }: SearchTerm): string {
	const base = forms.reduce((a, b) => (b.length < a.length ? b : a));
	const plural = /[^aeiou]y$/.test(base)
		? `${base.slice(0, -1)}ies`
		: `${base}${/(?:[sxz]|[cs]h)$/.test(base) ? "es" : "s"}`;
	const own = forms.map((form) => (form.length >= PREFIX_FROM ? `${form}:*` : form));
	return (forms.includes(plural) ? own : [...own, plural]).join(" | ");
}

export function mainPoint(message: string): string | undefined {
	if (message.length <= LONG_MESSAGE) return undefined;
	const sentences = message.split(/(?<=[。！？])|(?<=[.!?؟])\s+|\n+/).map((sentence) => sentence.trim());
	const asked = sentences.findLast((sentence) => /[?？؟]$/.test(sentence));
	return (asked ?? sentences.findLast((sentence) => LETTER.test(sentence)))?.slice(-LONG_MESSAGE).toWellFormed();
}
