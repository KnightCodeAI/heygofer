export const REDACTED = "[redacted]";

export const ESCAPED_BREAK = "(?<=\\\\[bfnrt]|\\\\u[0-9a-fA-F]{4}|(?:\\x1b|\\\\u001[bB])\\[[0-?]{0,64}[ -/]{0,4}[@-~])";
const KEY_LABEL = "(?:password|passwd|passcode|secret|token|api[_ -]?key|access[_ -]?key|client[_ -]?secret)";
const LABEL = `(?:${KEY_LABEL}|pwd)\\*{0,3}\\s*[:=](?:\\*{1,2}(?=\\s))?`;
const PREFIXED_LABEL = `\\*{0,3}(?:[\\w.-]{0,64}[.-])?${LABEL}`;
export const BREAK_AND_LABEL = `\\\\+(?:(?:[bfnrt]|u[0-9a-f]{4})${LABEL}|(?:[nr]|u000[ad])${PREFIXED_LABEL})`;
export const LABEL_START = `(?:\\b|${ESCAPED_BREAK})${LABEL}`;

const LABELLED = new RegExp(`${LABEL_START}\\s*`, "gi");
const LABEL_AFTER = new RegExp(LABEL_START, "gi");
const LABELLED_KEY = new RegExp(`(?:\\b|${ESCAPED_BREAK})${KEY_LABEL}(\\\\*)(["'])\\s*:\\s*`, "gi");
const NEXT_LABEL = new RegExp(BREAK_AND_LABEL, "iy");
const LINE_LABEL = new RegExp(PREFIXED_LABEL, "iy");
const LABEL_AT_END = new RegExp(`${LABEL_START}\\s*\\\\*$`, "i");
const CUT_AT = new RegExp(`(?<!\\\\)${BREAK_AND_LABEL}|${LABEL_START}|(?<=\\.{3}|…)(?:[\\s"']|\\\\+[nrt"'])`, "i");
const AFTER_STRING = /\s*(?:[,:\]}]|$)/y;
const NOT_IN_WORD = /(?:^|[^\p{L}\p{N}]|\\[bfnrt]|\\u[0-9a-fA-F]{4})[bfru]{0,2}$/iu;
const IN_WORD = /[\p{L}\p{N}]/u;
const ENDS = /^(?:[\s,:;&>)\]}"'\\|]|$)/;
const VALUE_QUOTE = /(\\*)(["'])/y;
const NUMBER = /\d[^\s,}\]"'\\]*(?=[\r\n]|\s*(?:[,}\]"'\\]|$))/y;
const WORD = `(?!${LABEL_START}|${BREAK_AND_LABEL})(?:[^\\s"'\\\\]|'(?=[\\p{L}\\p{N}])|\\\\+(?!["'\\\\]))`;
const WORD_AFTER_STRING = new RegExp(
	`(\\\\*")([,:])(?![,:\\]}[{])${WORD}(?:${WORD})*?(?=[,\\]}](?:[,"'\\s\\]}[{\\\\]|$)|\\\\*"|'(?![\\p{L}\\p{N}])|${BREAK_AND_LABEL}|\\s|$)`,
	"iuy",
);

export type EndOfTaken = (from: number, end: number, limit?: number) => number;
type Quote = { at: number; escapes: number; mark: Mark | "break" | "written" };
type Mark = '"' | "'";
type Written = { backslash: number } & Record<Mark, number>;
type OpenString = { mark: Mark; escapes: number; inside: Written };

const OPEN_MAX = 32;
const OUTSIDE: Written = { backslash: 1, '"': 0, "'": 0 };

function matchAt(pattern: RegExp, text: string, at: number): RegExpExecArray | null {
	pattern.lastIndex = at;
	return pattern.exec(text);
}

const endsString = (text: string, quote: number): boolean => matchAt(AFTER_STRING, text, quote + 1) !== null;
const closes = (open: OpenString, escapes: number): boolean =>
	escapes >= open.escapes && (escapes - open.escapes) % open.inside.backslash === 0;

function* quotesOf(text: string, from: number, written = false): Generator<Quote> {
	const marks = written ? /\\+(?:[nr]|u000[aAdD])?|["']|[\r\n]/g : /\\+|["']|[\r\n]/g;
	let run = { end: -1, escapes: 0 };
	for (let match = matchAt(marks, text, from); match; match = marks.exec(text)) {
		const slashes = /^\\*/.exec(match[0])![0].length;
		if (slashes > 0 && slashes < match[0].length) yield { at: match.index, escapes: slashes, mark: "written" };
		else if (slashes > 0) run = { end: marks.lastIndex, escapes: slashes };
		else {
			const mark = match[0] === '"' || match[0] === "'" ? match[0] : "break";
			yield { at: match.index, escapes: run.end === match.index ? run.escapes : 0, mark };
		}
	}
}

export class OpenStrings {
	readonly #text: string;
	readonly #written: boolean;
	readonly #open: OpenString[] = [];
	#read = 0;

	constructor(text: string, writtenBreaks = false) {
		this.#text = text;
		this.#written = writtenBreaks;
	}

	readTo(end: number): void {
		const from = this.#read;
		this.#read = end;
		for (const { at, escapes, mark } of quotesOf(this.#text.slice(from, end), 0, this.#written))
			this.#take({ at: from + at, escapes, mark });
	}

	skipTo(end: number): void {
		this.#read = end;
	}

	get double(): OpenString | undefined {
		return this.#open.findLast(({ mark }) => mark === '"');
	}

	opened(mark: Mark, escapes: number): OpenString | undefined {
		const here = this.#open.at(-1)?.inside ?? OUTSIDE;
		const expected = escapes === here[mark];
		if (!expected && (escapes & (escapes + 1)) !== 0) return undefined;
		const backslash = expected ? here.backslash : escapes + 1;
		const inside = { ...here, backslash: 2 * backslash, [mark]: escapes + backslash };
		return { mark, escapes, inside };
	}

	closedBy({ at, escapes, mark }: Quote): OpenString | undefined {
		if (mark === "'" && IN_WORD.test(this.#text[at + 1] ?? "")) return undefined;
		return this.#open.findLast((open) => open.mark === mark && closes(open, escapes));
	}

	endOfDouble(quote: Quote): number | undefined {
		if (quote.mark !== '"') return undefined;
		const open = this.closedBy(quote);
		if (!open && quote.escapes >= (this.double?.escapes ?? 0)) return undefined;
		return endsString(this.#text, quote.at) ? quote.at - (open ?? quote).escapes : undefined;
	}

	#take(quote: Quote): void {
		const { at, escapes, mark } = quote;
		if (mark === "break") {
			this.#open.length = 0;
			return;
		}
		if (mark === "written") {
			const line = this.#open.findLastIndex(({ inside: { backslash } }) => {
				const own = backslash / 2;
				return escapes >= own && (escapes - own) % backslash === 0;
			});
			if (line >= 0) this.#open.length = line + 1;
			return;
		}
		const closed = this.closedBy(quote);
		if (closed) {
			this.#open.length = this.#open.indexOf(closed);
			return;
		}
		if (mark === "'") {
			const before = this.#text.slice(Math.max(0, at - escapes - 8), at - escapes);
			if (!NOT_IN_WORD.test(before) || /^(?:\s|$)/.test(this.#text.slice(at + 1, at + 2))) return;
		} else {
			const deeper = this.#open.findIndex((open) => open.mark === '"' && open.escapes > escapes);
			if (deeper >= 0) this.#open.length = deeper;
		}
		const opened = this.opened(mark, escapes);
		if (!opened) return;
		if (this.#open.length === OPEN_MAX) this.#open.splice(1, 1);
		this.#open.push(opened);
	}
}

function keyValueEnd(text: string, from: number, own: OpenString, strings: OpenStrings): number {
	let cut = text.length;
	for (const quote of quotesOf(text, from)) {
		const { at, escapes, mark } = quote;
		const next = text.slice(at + 1, at + 2);
		if (mark === own.mark && closes(own, escapes)) {
			const end = at - own.escapes;
			if (ENDS.test(next)) return end + own.escapes + 1;
			cut = end;
			if (end > from && /[\s=:,([{]/.test(text[end - 1]!)) break;
			if (mark === '"' || !IN_WORD.test(next)) return end + own.escapes + 1;
			cut = text.length;
			continue;
		}
		const around = mark === "break" ? quote : ENDS.test(next) ? strings.closedBy(quote) : undefined;
		if (around || (mark === own.mark && escapes < own.escapes)) {
			cut = at - (around ?? quote).escapes;
			break;
		}
	}
	const label = text.slice(from, cut).search(CUT_AT);
	return label < 0 ? cut : from + label;
}

function withoutKeyValues(text: string): { text: string; spaced: number[] } {
	const strings = new OpenStrings(text);
	const spaced: number[] = [];
	let kept = "";
	let from = 0;
	for (let match = matchAt(LABELLED_KEY, text, 0); match; match = LABELLED_KEY.exec(text)) {
		const start = LABELLED_KEY.lastIndex;
		const [, slashes = "", keyQuote = ""] = match;
		strings.readTo(start);
		const [quote = "", escaped = "", kind] = matchAt(VALUE_QUOTE, text, start) ?? [];
		const own = kind && strings.opened(kind as Mark, escaped.length);
		let end = start;
		const first = start + quote.length;
		if (own && (kind !== keyQuote || escaped === slashes)) {
			const closes = strings.closedBy({ at: first - 1, escapes: own.escapes, mark: own.mark });
			if (closes && ENDS.test(text.slice(first, first + 1))) continue;
			end = keyValueEnd(text, first, own, strings);
			if (end <= first || text.slice(first, end) === quote) continue;
		} else end += matchAt(NUMBER, text, start)?.[0].length ?? 0;
		if (end === start) continue;
		const shown = quote || `${slashes}${keyQuote}`;
		kept += `${text.slice(from, start)}${shown}${REDACTED}${shown}`;
		if (/\s/.test(text.slice(start, end))) spaced.push(kept.length);
		from = LABELLED_KEY.lastIndex = end;
		strings.skipTo(end);
	}
	return { text: kept + text.slice(from), spaced };
}

function unquotedEnd(text: string, start: number, strings: OpenStrings): number {
	const label = matchAt(LABEL_AFTER, text, start)?.index ?? text.length;
	let at = start;
	let escapes = 0;
	let doubled = -1;
	while (at < label && !/\s/.test(text[at]!)) {
		if (text[at] === "\\") {
			if (matchAt(NEXT_LABEL, text, at)) return at;
			const run = at;
			while (text[at] === "\\") at++;
			escapes = at - run;
			continue;
		}
		if (text[at] === '"' && strings.double) {
			const end = at === doubled ? undefined : strings.endOfDouble({ at, escapes, mark: '"' });
			if (end !== undefined) return end;
			doubled = escapes === 0 ? at + 1 : -1;
		}
		escapes = 0;
		at++;
	}
	return at;
}

function labelBefore(text: string, from: number, quote: number, next: number): number | undefined {
	if (ENDS.test(text.slice(next, next + 1))) return undefined;
	const near = Math.max(from, quote - 64);
	const label = LABEL_AT_END.exec(text.slice(near, quote));
	return label ? near + label.index : undefined;
}

function pairEnd(text: string, start: number, strings: OpenStrings): number | undefined {
	const [quote = "", slashes = "", kind] = matchAt(VALUE_QUOTE, text, start) ?? [];
	const escapes = slashes.length;
	const own = kind && strings.opened(kind as Mark, escapes);
	const from = start + quote.length;
	if (!own || (own.mark === '"' && escapes > 0 && escapes <= (strings.double?.escapes ?? 0))) return undefined;
	if (escapes > 0 && strings.closedBy({ at: from - 1, escapes, mark: own.mark })) return undefined;
	for (const found of quotesOf(text, from)) {
		if (found.mark !== kind || !closes(own, found.escapes)) {
			if (found.mark === "break" || (found.mark === kind && found.escapes < escapes)) return undefined;
			if (strings.endOfDouble(found) !== undefined) return undefined;
			continue;
		}
		const end = found.at + 1;
		const value = end - quote.length;
		const label = labelBefore(text, from, value, end);
		if (label !== undefined) return label;
		return /\s/.test(text.slice(from, value)) ? end : unquotedEnd(text, end, strings);
	}
	return undefined;
}

function quotedEnd(text: string, start: number, close: number, strings: OpenStrings): number {
	if (strings.double)
		for (const quote of quotesOf(text.slice(0, close), start + 1)) {
			const end = strings.endOfDouble(quote);
			if (end !== undefined) return end;
		}
	return labelBefore(text, start + 1, close, close + 1) ?? close + 1;
}

function withoutPlainValues(
	{ text, spaced }: { text: string; spaced: number[] },
	endOfTaken: (text: string) => EndOfTaken,
): string {
	const withLonger = endOfTaken(text);
	const strings = new OpenStrings(text);
	let kept = "";
	let from = 0;
	let runsTo = 0;
	let next = 0;
	for (let match = matchAt(LABELLED, text, 0); match; match = LABELLED.exec(text)) {
		const start = LABELLED.lastIndex;
		strings.readTo(start);
		const mark = text[start];
		const quoted = mark === '"' || mark === "'";
		const empty =
			start === text.length ||
			(/[\r\n]/.test(match[0]) && matchAt(LINE_LABEL, text, start) !== null) ||
			(quoted && strings.endOfDouble({ at: start, escapes: 0, mark }) !== undefined);
		const close = quoted && start >= runsTo ? text.indexOf(mark, start + 1) : -1;
		let end = start;
		if (!empty && close >= 0) end = quotedEnd(text, start, close, strings);
		else if (!empty) {
			while (next < spaced.length && spaced[next]! <= start) next++;
			const until = spaced[next] ?? text.length;
			end = Math.min(until, Math.max(pairEnd(text, start, strings) ?? start, unquotedEnd(text, start, strings)));
			if (start >= runsTo) runsTo = Math.min(until, start + matchAt(/\S*/y, text, start)![0].length);
		}
		if (end > start) end = withLonger(start, end, matchAt(LABEL_AFTER, text, end)?.index);
		const word = end === start && strings.double ? matchAt(WORD_AFTER_STRING, text, start) : null;
		kept += text.slice(from, start);
		if (word) kept += `${word[1]}${word[2]}${word[1]}${REDACTED}${word[1]}`;
		else if (end > start) kept += REDACTED;
		from = LABELLED.lastIndex = word ? WORD_AFTER_STRING.lastIndex : end;
		if (quoted && end > start) strings.skipTo(end);
	}
	return kept + text.slice(from);
}

export const withoutLabelled = (text: string, endOfTaken: (text: string) => EndOfTaken): string =>
	withoutPlainValues(withoutKeyValues(text), endOfTaken);
