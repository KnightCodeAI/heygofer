export const REDACTED = "[redacted]";

export const ESCAPED_BREAK = "(?<=\\\\[bfnrt]|\\\\u[0-9a-fA-F]{4}|(?:\\x1b|\\\\u001[bB])\\[[0-?]{0,64}[ -/]{0,4}[@-~])";
const KEY_LABEL = "(?:password|passwd|passcode|secret|token|api[_ -]?key|access[_ -]?key|client[_ -]?secret)";
const LABEL = `(?:${KEY_LABEL}|pwd)\\s*[:=]`;
export const BREAK_AND_LABEL = `\\\\+(?:[bfnrt]|u[0-9a-f]{4})${LABEL}`;

const LABELLED = new RegExp(`(?:\\b|${ESCAPED_BREAK})${LABEL}\\s*`, "gi");
const LABELLED_KEY = new RegExp(`(?:\\b|${ESCAPED_BREAK})${KEY_LABEL}(\\\\*["'])\\s*:\\s*`, "gi");
const NEXT_LABEL = new RegExp(BREAK_AND_LABEL, "iy");
const AFTER_STRING = /\s*(?:[,:\]}]|$)/y;
const OPENING = /(\\+)"/y;
const NUMBER = /\d[^\s,}\]"'\\]*/y;

function matchAt(pattern: RegExp, text: string, at: number): RegExpExecArray | null {
	pattern.lastIndex = at;
	return pattern.exec(text);
}

const opensString = (escapes: number): boolean => (escapes & (escapes + 1)) === 0;
const closesString = (escapes: number, open: number): boolean => escapes % (2 * open + 2) === open;

function* quotesOf(text: string, from: number, quote: string): Generator<{ at: number; escapes: number } | "line end"> {
	const mark = new RegExp(`\\\\+|${quote}|[\\r\\n]`, "g");
	let run = { end: -1, escapes: 0 };
	for (let match = matchAt(mark, text, from); match; match = mark.exec(text)) {
		if (match[0] === quote) yield { at: match.index, escapes: run.end === match.index ? run.escapes : 0 };
		else if (match[0].startsWith("\\")) run = { end: mark.lastIndex, escapes: match[0].length };
		else yield "line end";
	}
}

function stringEnd(text: string, from: number, quote: string, open: number): { value: number; closed: boolean } {
	for (const found of quotesOf(text, from, quote)) {
		if (found === "line end") break;
		if (found.escapes < open) return { value: found.at - found.escapes, closed: false };
		if (closesString(found.escapes, open)) return { value: found.at - open, closed: true };
	}
	const line = matchAt(/[^\r\n]*/y, text, from);
	return { value: from + (line?.[0].length ?? 0), closed: false };
}

function stringsOpenAfter(text: string, open: number[]): number[] {
	let strings = open;
	for (const found of quotesOf(text, 0, '"')) {
		if (found === "line end") {
			strings = [];
			continue;
		}
		strings = strings.filter((escapes) => escapes <= found.escapes);
		const inner = strings.at(-1);
		if (inner !== undefined && closesString(found.escapes, inner)) strings.pop();
		else if (opensString(found.escapes)) strings.push(found.escapes);
	}
	return strings;
}

const endsString = (text: string, quote: number): boolean => matchAt(AFTER_STRING, text, quote + 1) !== null;

function unquotedEnd(text: string, start: number, open: number | undefined): number {
	let at = start;
	let escapes = 0;
	let doubled = -1;
	while (at < text.length && !/\s/.test(text[at]!)) {
		if (text[at] === "\\") {
			if (matchAt(NEXT_LABEL, text, at)) return at;
			const run = at;
			while (text[at] === "\\") at++;
			escapes = at - run;
			continue;
		}
		if (text[at] === '"' && open !== undefined && (escapes < open || closesString(escapes, open))) {
			if (at !== doubled && endsString(text, at)) return at - Math.min(escapes, open);
			doubled = at + 1;
		}
		escapes = 0;
		at++;
	}
	return at;
}

function labelledEnd(text: string, start: number, open: number | undefined, valueGoesOn: boolean): number {
	const quote = text[start]!;
	if (quote === '"' && open !== undefined && endsString(text, start)) return start;
	const close = quote === '"' || quote === "'" ? text.indexOf(quote, start + 1) : -1;
	if (close > 0) return valueGoesOn ? Math.max(close + 1, unquotedEnd(text, start, open)) : close + 1;
	const unquoted = unquotedEnd(text, start, open);
	const escapes = matchAt(OPENING, text, start)?.[1]?.length;
	if (!escapes || !opensString(escapes) || escapes <= (open ?? 0)) return unquoted;
	const { value, closed } = stringEnd(text, start + escapes + 1, '"', escapes);
	return closed ? Math.max(value + escapes + 1, unquoted) : unquoted;
}

function withoutKeyValues(text: string): string {
	let kept = "";
	let from = 0;
	for (let match = matchAt(LABELLED_KEY, text, 0); match; match = LABELLED_KEY.exec(text)) {
		const start = LABELLED_KEY.lastIndex;
		const quote = match[1]!;
		const escapes = quote.length - 1;
		if (!opensString(escapes)) continue;
		let end = start;
		if (text.startsWith(quote, start)) {
			const { value, closed } = stringEnd(text, start + quote.length, quote.at(-1)!, escapes);
			if (value > start + quote.length) end = closed ? value + quote.length : value;
		} else end += matchAt(NUMBER, text, start)?.[0].length ?? 0;
		if (end === start) continue;
		kept += `${text.slice(from, start)}${quote}${REDACTED}${quote}`;
		from = LABELLED_KEY.lastIndex = end;
	}
	return kept + text.slice(from);
}

function withoutUnquotedKeyValues(text: string): string {
	let kept = "";
	let from = 0;
	let open: number[] = [];
	for (let match = matchAt(LABELLED, text, 0); match; match = LABELLED.exec(text)) {
		const start = LABELLED.lastIndex;
		open = stringsOpenAfter(text.slice(from, start), open);
		const valueGoesOn = from > 0 && matchAt(NEXT_LABEL, text, from) !== null;
		const end = start < text.length ? labelledEnd(text, start, open.at(-1), valueGoesOn) : start;
		kept += `${text.slice(from, start)}${end > start ? REDACTED : ""}`;
		from = LABELLED.lastIndex = end;
	}
	return kept + text.slice(from);
}

export const withoutLabelled = (text: string): string => withoutUnquotedKeyValues(withoutKeyValues(text));
