import { REDACTED } from "./redact-labelled.ts";

const NAME =
	/(?:_(?:password|passwd|passcode|pwd|secret|token)|(?<=[a-z0-9]_?)_key|pgpassword|secret_key_base)(?:_?\d{1,2})?(?:\\*["'])?[ \t]*(?::=?(?!:)|=>?(?!=))[ \t]*/gi;
const HARMLESS =
	/(?:^|[^a-z0-9])(?:public|publishable|primary|foreign|unique|composite|partition|sort|cache|idempotency|translation|flag|shift|next|prev|previous|page|sync|cursor|continuation|pagination|max|min|total|input|output|bos|eos|pad|mask)$/i;
const IN_LINK = /(?:[?&]|&amp;|\\u0026)\w*$/i;
const QUOTE = /(\\*)(["'])/y;
const QUOTE_OR_BREAK = /(?<!\\)(\\*)(["'])|[\r\n]/g;
const WORD = /(?:(?:Bearer|Basic)[ \t]+)?(?![`,]|#[ \t])(?:[^\s"'\\]|'(?=[\p{L}\p{N}])|\\+(?![nrtbf"'\\]))+/iuy;
const LINK_WORD = /(?![`,])(?:[^\s"'\\&<>#]|\\+(?![nrtbfu"'\\]))+/iuy;
const PLAIN = /[\w.+-]+/y;
const NO_SECRET = /^(?:\[redacted\].*|true|false|null|none|undefined|your[-_ ][a-z_ -]*|<[a-z_ -]*>)?[-,;.)}\]]*$/i;
const VARIABLE = /^(?:\$\{\{|(?:\${1,2}\{?|process\.env\.)[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+(?::-|:\?\w*)?\}?[,;.)}\]]*)$/;

function quotedEnd(text: string, from: number, escapes: number, mark: string): number {
	QUOTE_OR_BREAK.lastIndex = from;
	for (let next = QUOTE_OR_BREAK.exec(text); next; next = QUOTE_OR_BREAK.exec(text)) {
		const extra = (next[1]?.length ?? 0) - escapes;
		if (next[2] === undefined || extra < 0) return next.index;
		if (next[2] === mark && extra % (2 * escapes + 2) === 0) return next.index + extra;
		if (extra === 0 && mark === "'") return next.index;
	}
	return text.length;
}

function valueAt(text: string, at: number, label: RegExpExecArray): { from: number; end: number; written: string } {
	QUOTE.lastIndex = at;
	const quote = QUOTE.exec(text);
	if (quote) {
		const from = QUOTE.lastIndex;
		return { from, end: quotedEnd(text, from, quote[1]!.length, quote[2]!), written: REDACTED };
	}
	const key = /\\*["']/.exec(label[0])?.[0];
	const inLink = IN_LINK.test(text.slice(Math.max(0, label.index - 64), label.index));
	const value = key ? PLAIN : inLink ? LINK_WORD : WORD;
	value.lastIndex = at;
	const end = value.test(text) ? value.lastIndex : at;
	return { from: at, end, written: key ? `${key}${REDACTED}${key}` : REDACTED };
}

export function withoutLonger(text: string): string {
	let kept = "";
	let from = 0;
	NAME.lastIndex = 0;
	for (let label = NAME.exec(text); label; label = NAME.exec(text)) {
		const named = /^_(?:key|token)/i.test(label[0]) && text.slice(Math.max(0, label.index - 16), label.index);
		if (named && HARMLESS.test(named)) continue;
		const value = valueAt(text, NAME.lastIndex, label);
		const secret = text.slice(value.from, value.end);
		if (VARIABLE.test(secret)) NAME.lastIndex = value.end;
		if (NO_SECRET.test(secret) || VARIABLE.test(secret)) continue;
		kept += text.slice(from, value.from) + value.written;
		from = value.end;
		NAME.lastIndex = value.end;
	}
	return kept + text.slice(from);
}
