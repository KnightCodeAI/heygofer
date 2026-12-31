const usedIn = (...scripts: string[]) => `[${scripts.map((script) => `\\p{Script_Extensions=${script}}`).join("")}]`;
const UNSPACED = `[${usedIn("Han", "Hiragana", "Katakana", "Thai", "Lao", "Khmer", "Myanmar")}--${usedIn("Latin", "Cyrillic", "Greek")}]`;
const RUNS = new RegExp(`${UNSPACED}+|(?:(?!${UNSPACED})[\\p{L}\\p{M}\\p{N}])+`, "gv");
const WITHOUT_SPACES = new RegExp(`^${UNSPACED}`, "v");
const PART = `[[\\p{L}\\p{M}\\p{N}]--[${UNSPACED}${usedIn("Hangul")}]]`;
const JOINED = new RegExp(`(?<!${PART})${PART}+(?:[@._:\\/\\-]${PART}+)+`, "gv");
const PARTICLE = /^[\p{Script=Hiragana}]$/u;
const LETTER = /[\p{L}\p{N}]/u;
const PREFIX_FROM = 5;
const LONG_MESSAGE = 200;
export const SEARCH_TEXT_MAX = 2_000;

const STOP_WORDS = new Set(
	"a about after all also am an and any anything are as at be been before but by can could did didn do does doesn don for from get go had has have he her here him his how i if in into is isn it its just know let like ll me more much my need no not now of on only or our out please re really said say see she should so some something tell than that the their them then there these they thing things think this those thus to too up us ve want was we were what when where which who why will with won would you your".split(
		" ",
	),
);

export interface SearchTerm {
	word: string;
	within: boolean;
	forms: string[];
	part?: boolean;
	wholes: string[];
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });
export const lowered = (text: string) => text.replaceAll("İ", "I").toLowerCase().replaceAll("ς", "σ");
const normal = (text: string) =>
	lowered(text.normalize("NFC")).replace(/(?<![\p{L}\p{M}\p{N}])[\p{Variation_Selector}\p{Me}]+/gu, "");

function endingsOf(word: string): string[] {
	if (word === "news") return [word];
	if (word.length > 4 && /[^aeiou]ies$/.test(word)) return [word, `${word.slice(0, -3)}y`, word.slice(0, -1)];
	if (/..(?:[sxz]|[cs]h)es$/.test(word)) return [word, word.slice(0, -2), word.slice(0, -1)];
	return word.length > 3 && /[^s]s$/.test(word) ? [word, word.slice(0, -1)] : [word];
}

function formsOf(word: string): string[] {
	return STOP_WORDS.has(word) ? [word] : endingsOf(word).filter((form) => form === word || !STOP_WORDS.has(form));
}

export function searchTerms(query: string): SearchTerm[] {
	const text = normal(query.slice(0, SEARCH_TEXT_MAX));
	const terms: SearchTerm[] = [];
	const held = new Map<string, SearchTerm>();
	const add = (word: string, within: boolean, forms: string[], whole?: string) => {
		const common = STOP_WORDS.has(word);
		const same = common ? held.get(` ${word}`) : forms.map((form) => held.get(form)).find((term) => term);
		const part = whole !== undefined;
		const term = same ?? { word, within, forms, part, wholes: [] };
		if (!same) terms.push(term);
		term.forms = [...new Set([...term.forms, ...forms])];
		term.part &&= part;
		if (part) term.wholes = [...new Set([...term.wholes, whole])];
		for (const form of common ? [` ${word}`] : forms) if (!held.has(form)) held.set(form, term);
	};
	const joined = [...text.matchAll(JOINED)].map(({ 0: word, index }) => ({
		word,
		from: index,
		to: index + word.length,
	}));
	for (const { word } of joined) add(word, true, [word]);
	for (const { 0: run, index } of text.matchAll(RUNS)) {
		if (!WITHOUT_SPACES.test(run)) {
			const whole = joined.find(({ from, to }) => index >= from && index < to);
			if ([...run].length > 1) add(run, false, formsOf(run), whole?.word);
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
	return [...terms.filter((term) => !term.part), ...terms.filter((term) => term.part)];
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
	const holdingWithin = (words: readonly string[]) => {
		const sought = words.map((word) => ({ word, found: [] as number[] }));
		const starting = Array.from<typeof sought | undefined>({ length: 0x10000 });
		for (const one of sought) (starting[one.word.charCodeAt(0)] ??= []).push(one);
		for (const [index, text] of texts.entries())
			for (let at = 0; at < text.length; at++) {
				const here = starting[text.charCodeAt(at)];
				if (here === undefined) continue;
				for (const { word, found } of here) if (found.at(-1) !== index && text.startsWith(word, at)) found.push(index);
			}
		return new Map(sought.map(({ word, found }) => [word, found]));
	};
	const matches = (term: SearchTerm): Iterable<number> => {
		const alike = new Set(term.forms.flatMap((form) => [...(wordsOfForm.get(form) ?? [])]));
		if (term.word.length >= PREFIX_FROM) for (const word of words) if (word.startsWith(term.word)) alike.add(word);
		return new Set([...alike].flatMap((word) => [...holding.get(word)!]));
	};
	return (terms) => {
		const scores = new Map<number, number>();
		const within = holdingWithin(terms.flatMap((term) => (term.within ? [term.word] : [])));
		for (const term of terms) {
			const found = term.within ? within.get(term.word)! : [...matches(term)];
			const weight = Math.log(1 + notes.length / found.length);
			for (const index of found) scores.set(index, (scores.get(index) ?? 0) + weight);
		}
		return [...scores]
			.sort(([a, first], [b, second]) => second - first || a - b)
			.map(([index, score]) => ({ note: notes[index]!, score }));
	};
}

export function spellings({ forms }: SearchTerm): string[] {
	const base = forms.reduce((a, b) => (b.length < a.length ? b : a));
	const plural = /[^aeiou]y$/.test(base)
		? `${base.slice(0, -1)}ies`
		: `${base}${/(?:[sxz]|[cs]h)$/.test(base) ? "es" : "s"}`;
	const single = !STOP_WORDS.has(base) && !/..[^s]s$/.test(base);
	const pairs = /^\p{N}+$/u.test(base) || (single && formsOf(plural).includes(base));
	const all = pairs ? [...new Set([...forms, plural])] : forms;
	return [...all, ...all.filter((form) => form.endsWith("σ")).map((form) => `${form.slice(0, -1)}ς`)];
}

export const tsqueryOf = (term: SearchTerm): string =>
	spellings(term)
		.map((form) => (form === term.word && form.length >= PREFIX_FROM ? `${form}:*` : form))
		.join(" | ");

export function mainPoint(message: string): string | undefined {
	if (message.length <= LONG_MESSAGE) return undefined;
	const sentences = message.split(/(?<=[。！？])|(?<=[.!?؟])\s+|\n+/).map((sentence) => sentence.trim());
	const asked = sentences.findLast((sentence) => /[?？؟]$/.test(sentence));
	return (asked ?? sentences.findLast((sentence) => LETTER.test(sentence)))?.slice(-LONG_MESSAGE).toWellFormed();
}
