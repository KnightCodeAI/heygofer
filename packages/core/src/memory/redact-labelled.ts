export const REDACTED = "[redacted]";

export const ESCAPED_BREAK = "(?<=\\\\[bfnrt]|\\\\u[0-9a-fA-F]{4}|(?:\\x1b|\\\\u001[bB])\\[[0-?]{0,64}[ -/]{0,4}[@-~])";
const PLAIN_KEYS =
	"primary|foreign|public|publishable|unique|composite|natural|surrogate|candidate|partition|sort|range|hash|row|column|item|map|dict|json|cache|lookup|group|order|index|object|storage|file|idempotency|dedupe|routing|registry|translation|message|locale|config|settings?|feature|query|state|lock|event|job|issue|project|parent|route|theme|status|flag|max";
const PLAIN_TOKENS =
	"next|prev|previous|page|pagination|continuation|cursor|sync|start|end|first|last|max|per|bos|eos|sep|cls|pad|unk|mask|stop|special";
const COMPOUND = "passwd|passcode|api[_ -]?key|access[_ -]?key|client[_ -]?secret";
const NOT_AFTER = (words: string) => `(?<!(?:(?<![a-z0-9])|${ESCAPED_BREAK})(?:${words})_)`;
const FLAGS = "has|is|needs|requires?";
const LAST_PART = [
	`(?<=_)(?:${NOT_AFTER(FLAGS)}(?:password|secret|${COMPOUND})`,
	`${NOT_AFTER(`${FLAGS}|${PLAIN_TOKENS}`)}(?<!(?:[?&]|&amp;|\\\\u0026)access_)token`,
	`(?<=[a-z0-9]_{1,2})${NOT_AFTER(PLAIN_KEYS)}key)`,
].join("|");
const KEY_LABEL = `(?:password|secret|token|${COMPOUND})`;
const PREFIXED_LABEL = `(?:(?:[\\w.-]{0,64}[.-])?(?:${KEY_LABEL}|pwd)|[\\w.-]{0,64}${LAST_PART})\\s*[:=]`;
export const BREAK_AND_LABEL = `\\\\+(?:(?:[bfnrt]|u[0-9a-f]{4})(?:${KEY_LABEL}|pwd)\\s*[:=]|(?:[nr]|u000[ad])${PREFIXED_LABEL})`;
export const LABEL_START = `(?:(?:\\b|${ESCAPED_BREAK})(?:${KEY_LABEL}|pwd)|${LAST_PART})\\s*[:=]`;

const LABELLED = new RegExp(`${LABEL_START}\\s*`, "gi");
const LABEL_AFTER = new RegExp(LABEL_START, "gi");
const LABELLED_KEY = new RegExp(`(?:(?:\\b|${ESCAPED_BREAK})${KEY_LABEL}|${LAST_PART})(\\\\*)(["'])\\s*:\\s*`, "gi");
const NEXT_LABEL = new RegExp(BREAK_AND_LABEL, "iy");
const LINE_LABEL = new RegExp(PREFIXED_LABEL, "iy");
const AFTER_STRING = /\s*(?:[,:\]}]|$)/y;
const LABEL_AT_END = new RegExp(`${LABEL_START}\\s*\\\\*$`, "i");
const VALUE_QUOTE = /(\\*)(["'])/y;
const NUMBER = /\d[^\s,}\]"'\\]*/y;
const WORD_AFTER_STRING =
	/(\\*")([,:])(?![,:\]}])(?:[^\s"'\\[{]|\\+(?!["'\\]))(?:[^\s"'\\]|\\+(?!["'\\]))*?(?=[,\]}](?:["'\s\]}[{\\]|$)|\\*["']|\s|$)/y;

function matchAt(pattern: RegExp, text: string, at: number): RegExpExecArray | null {
	pattern.lastIndex = at;
	return pattern.exec(text);
}

const opensString = (escapes: number): boolean => (escapes & (escapes + 1)) === 0;
const closesString = (escapes: number, open: number): boolean => escapes % (2 * open + 2) === open;
const endsString = (text: string, quote: number): boolean => matchAt(AFTER_STRING, text, quote + 1) !== null;

function* quotesOf(text: string, from: number): Generator<{ at: number; escapes: number; mark: string }> {
	const marks = /\\+|["']|[\r\n]/g;
	let run = { end: -1, escapes: 0 };
	for (let match = matchAt(marks, text, from); match; match = marks.exec(text)) {
		if (match[0].startsWith("\\")) run = { end: marks.lastIndex, escapes: match[0].length };
		else yield { at: match.index, escapes: run.end === match.index ? run.escapes : 0, mark: match[0] };
	}
}

function stringsOpenAfter(text: string, open: number[]): number[] {
	let strings = open;
	for (const { escapes, mark } of quotesOf(text, 0)) {
		if (mark === "'") continue;
		if (mark !== '"') {
			strings = [];
			continue;
		}
		strings = strings.filter((each) => each <= escapes);
		const inner = strings.at(-1);
		if (inner !== undefined && closesString(escapes, inner)) strings.pop();
		else if (opensString(escapes)) strings.push(escapes);
	}
	return strings;
}

type StringValue = { from: number; quote: string; escapes: number; around: number | undefined };

function stringEnd(text: string, { from, quote, escapes, around }: StringValue): { value: number; closed: boolean } {
	const bare = quote === "'" && escapes === 0;
	const backslash = around === undefined ? 1 : 2 * around + 2;
	let cut: number | undefined;
	for (const found of quotesOf(text, from)) {
		if (found.mark === quote) {
			if (found.escapes < escapes) return { value: cut ?? found.at - found.escapes, closed: false };
			if (bare ? Math.floor(found.escapes / backslash) % 2 === 0 : closesString(found.escapes, escapes))
				return { value: found.at - escapes, closed: true };
		} else if (found.mark !== '"' && found.mark !== "'") break;
		else if (endsString(text, found.at)) {
			if (bare && around !== undefined && (found.escapes < around || closesString(found.escapes, around)))
				return { value: found.at - Math.min(found.escapes, around), closed: false };
			if (found.escapes % 2 === 0) cut ??= found.at;
		}
	}
	return { value: cut ?? from + matchAt(/[^\r\n]*/y, text, from)![0].length, closed: false };
}

function unquotedEnd(text: string, start: number, open: number | undefined): number {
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
		if (text[at] === '"' && open !== undefined && (escapes < open || closesString(escapes, open))) {
			if (at !== doubled && endsString(text, at)) return at - Math.min(escapes, open);
			doubled = escapes === 0 ? at + 1 : -1;
		}
		escapes = 0;
		at++;
	}
	return at;
}

function labelBefore(text: string, from: number, quote: number): number | undefined {
	const near = Math.max(from, quote - 64);
	const label = LABEL_AT_END.exec(text.slice(near, quote));
	return label ? near + label.index : undefined;
}

function pairEnd(text: string, start: number, open: number | undefined): number | undefined {
	const [quote = "", slashes = "", kind = ""] = matchAt(VALUE_QUOTE, text, start) ?? [];
	const escapes = slashes.length;
	if (!quote || !opensString(escapes) || (escapes > 0 && escapes <= (open ?? 0))) return undefined;
	const from = start + quote.length;
	const { value, closed } = stringEnd(text, { from, quote: kind, escapes, around: open });
	if (!closed) return undefined;
	const label = labelBefore(text, from, value);
	if (label !== undefined) return label;
	const end = value + quote.length;
	return /\s/.test(text.slice(from, value)) ? end : unquotedEnd(text, end, open);
}

function labelledEnd(text: string, start: number, open: number | undefined, valueGoesOn: boolean): number {
	const quote = text[start]!;
	if (quote === '"' && open !== undefined && endsString(text, start)) return start;
	const close = !valueGoesOn && (quote === '"' || quote === "'") ? text.indexOf(quote, start + 1) : -1;
	if (close < 0) return Math.max(pairEnd(text, start, open) ?? start, unquotedEnd(text, start, open));
	const inside = stringEnd(text, { from: start + 1, quote, escapes: 0, around: open });
	if (open !== undefined && !inside.closed && inside.value < close) return inside.value;
	return labelBefore(text, start + 1, close) ?? close + 1;
}

export type KeepsValue = (text: string, start: number, end: number) => boolean;

function withoutKeyValues(text: string, keeps: KeepsValue): string {
	let kept = "";
	let from = 0;
	let counted = 0;
	let open: number[] = [];
	for (let match = matchAt(LABELLED_KEY, text, 0); match; match = LABELLED_KEY.exec(text)) {
		const start = LABELLED_KEY.lastIndex;
		const [, slashes = "", keyQuote = ""] = match;
		if (!opensString(slashes.length)) continue;
		open = stringsOpenAfter(text.slice(counted, start), open);
		counted = start;
		const around = open.at(-1);
		const opening = matchAt(VALUE_QUOTE, text, start);
		const [quote = "", escaped = "", kind = ""] = opening ?? [];
		const otherKind = kind === "'" || slashes ? 0 : around === undefined ? 0 : 2 * around + 1;
		let end = start;
		if (opening && escaped.length === (kind === keyQuote ? slashes.length : otherKind)) {
			const first = start + quote.length;
			const { value, closed } = stringEnd(text, { from: first, quote: kind, escapes: escaped.length, around });
			if (value > first) end = closed ? value + quote.length : value;
		} else end += matchAt(NUMBER, text, start)?.[0].length ?? 0;
		if (end === start) continue;
		if (keeps(text, start, end)) {
			LABELLED_KEY.lastIndex = end;
			continue;
		}
		const shown = quote || `${slashes}${keyQuote}`;
		kept += `${text.slice(from, start)}${shown}${REDACTED}${shown}`;
		from = LABELLED_KEY.lastIndex = end;
	}
	return kept + text.slice(from);
}

function withoutUnquotedKeyValues(text: string, keeps: KeepsValue): string {
	let kept = "";
	let from = 0;
	let counted = 0;
	let open: number[] = [];
	for (let match = matchAt(LABELLED, text, 0); match; match = LABELLED.exec(text)) {
		const start = LABELLED.lastIndex;
		open = stringsOpenAfter(text.slice(counted, start), open);
		counted = start;
		const valueGoesOn = from > 0 && !/\s/.test(text.slice(from, start));
		const empty = start === text.length || (/[\r\n]/.test(match[0]) && matchAt(LINE_LABEL, text, start) !== null);
		const end = empty ? start : labelledEnd(text, start, open.at(-1), valueGoesOn);
		const word = end === start && open.length ? matchAt(WORD_AFTER_STRING, text, start) : null;
		kept += text.slice(from, start);
		if (word) kept += `${word[1]}${word[2]}${word[1]}${REDACTED}${word[1]}`;
		else if (end > start) kept += keeps(text, start, end) ? text.slice(start, end) : REDACTED;
		from = LABELLED.lastIndex = word ? WORD_AFTER_STRING.lastIndex : end;
	}
	return kept + text.slice(from);
}

export const withoutLabelled = (text: string, keeps: KeepsValue): string =>
	withoutUnquotedKeyValues(withoutKeyValues(text, keeps), keeps);
