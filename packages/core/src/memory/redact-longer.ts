import { REDACTED } from "./redact-labelled.ts";

const LABEL = String.raw`(?:_(?:password|passwd|passcode|pwd|secret|token)|(?<=[a-z0-9]_?)_key|pgpassword|secret_key_base)(?:_?\d{1,2})?(?:\\*["'])?[ \t]*(?::=?(?!:)|=>?(?!=))`;
const NAME = new RegExp(`${LABEL}[ \\t]*`, "gi");
const BEFORE_NEXT = String.raw`(?!(?:&amp;|[,;&|]{1,2})[\w.-]{0,64}?${LABEL})`;
const HARMLESS =
	/(?:^|[^a-z0-9])(?:public|publishable|primary|foreign|unique|composite|partition|sort|cache|idempotency|translation|flag|shift|next|prev|previous|sync|cursor|continuation|pagination|max|min|total|input|output|bos|eos|pad|mask|(?:next|prev|previous)_?page)$|(?:^|[^a-z0-9_])(?:sep|cls|unk|hash|range|page)$/i;
const IN_LINK = /(?:[?&]|(?<=[\w/?=&.%-])(?<!\\(?:[nrt]|u[\da-f]{4}))#|&amp;|\\u0026)[\w.-]*$/i;
const WORD = new RegExp(
	String.raw`(?:(?:Bearer|Basic)[ \t]+)?(?![\x60,]|#[ \t])(?:(?!\[redacted\])${BEFORE_NEXT}[^\s"'\\]|'(?=[\p{L}\p{N}])|\\+(?![nrtbf"'\\]))+`,
	"iuy",
);
const LINK_WORD =
	/(?![`,])(?:<(?!\/)(?:(?!\[redacted\])[^\s"'\\&<>#])*>?)?(?:(?!\[redacted\])[^\s"'\\&<>#]|\\+(?![nrtbfu"'\\]))*/iuy;
const PLAIN = /[\w.+-]+/y;
const NO_SECRET =
	/^(?:\[redacted\]|(?:true|false|null|none|undefined|string|number|boolean|str|int|bool|\$\d+)?[-.)}\]]*|(?:your[-_ ][a-z_ -]*|<[a-z_ -]*>)[.)}\]]*)$/i;
const VARIABLE =
	/^(?:\$?\{\{(?:[\w .]*\}{1,2})?|(?:\${1,2}\{?|process\.env\.)[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+(?::-|:\?\w*)?\}?[.)}\]]*|os\.environ(?:\.get)?[[(](?:'\w+)?|[\w.]*\.\w*(?<=[._](?:key|token|secret|password))[.)}\]]*)$/;
const IN_VARIABLE = /\$\{\w*$/;
const QUOTE = /(\\*)(["'])/y;
const STRING_OVER =
	/(?:\s|\\+[nrt])*(?:$|[\]}](?=[\s,\]}\\"']|$)|[,:](?:\s|\\+[nrt])*(?:\\*["']|[[{]|(?:-?\d[\d.eE+-]*|true|false|null)(?:\s|\\+[nrt])*[,\]}]))/y;
const LOOK_BACK = 4_096;
const QUOTE_OR_BREAK = /(?<!\\)(\\*)(["'])|[\r\n]/g;

type Value = { from: number; end: number; written: string; plain?: boolean };

function quotedEnd(text: string, from: number, escapes: number, mark: string): number {
	QUOTE_OR_BREAK.lastIndex = from;
	for (let next = QUOTE_OR_BREAK.exec(text); next; next = QUOTE_OR_BREAK.exec(text)) {
		const run = next[1]?.length ?? 0;
		const ofOuterString = next[2] === '"' && run % (escapes + 1) !== escapes;
		if (next[2] === undefined || ofOuterString || (mark === "'" && next[2] === '"')) return next.index;
		if (next[2] === mark && (run - escapes) % (2 * escapes + 2) === 0) return next.index + run - escapes;
	}
	return text.length;
}

function insideString(text: string, at: number, mark: string): boolean {
	const before = text.slice(Math.max(0, at - LOOK_BACK), at);
	const line = before.slice(Math.max(before.lastIndexOf("\n"), before.lastIndexOf("\r")) + 1);
	return line.includes(mark) || line.length === LOOK_BACK;
}

function valueAt(text: string, at: number, label: RegExpExecArray, linkFrom: number): Value {
	QUOTE.lastIndex = at;
	const quote = QUOTE.exec(text);
	const key = /\\*["']/.exec(label[0])?.[0];
	if (quote) {
		const from = QUOTE.lastIndex;
		STRING_OVER.lastIndex = from;
		if (!key && STRING_OVER.test(text) && insideString(text, label.index, quote[2]!))
			return { from: at, end: at, written: "" };
		return { from, end: quotedEnd(text, from, quote[1]!.length, quote[2]!), written: REDACTED };
	}
	const inLink = IN_LINK.test(text.slice(Math.max(linkFrom, label.index - 64), label.index));
	const value = key ? PLAIN : inLink ? LINK_WORD : WORD;
	value.lastIndex = at;
	const last = value.test(text) ? value.lastIndex : at;
	const end = last > at && /[,;]/.test(text[last - 1]!) ? last - 1 : last;
	return { from: at, end, written: key ? `${key}${REDACTED}${key}` : REDACTED, plain: value === WORD };
}

export function withoutLonger(text: string): string {
	let kept = "";
	let from = 0;
	let linkFrom = 0;
	NAME.lastIndex = 0;
	for (let label = NAME.exec(text); label; label = NAME.exec(text)) {
		const named = /^_(?:key|token)/i.test(label[0]) && text.slice(Math.max(0, label.index - 16), label.index);
		if (named && HARMLESS.test(named)) continue;
		if (
			text.startsWith(":?", NAME.lastIndex - 1) &&
			IN_VARIABLE.test(text.slice(Math.max(0, label.index - 64), label.index))
		)
			continue;
		const value = valueAt(text, NAME.lastIndex, label, linkFrom);
		if (value.plain) linkFrom = value.end + 2;
		const secret = text.slice(value.from, value.end);
		if (VARIABLE.test(secret)) NAME.lastIndex = value.end;
		if (NO_SECRET.test(secret) || VARIABLE.test(secret)) continue;
		kept += text.slice(from, value.from) + value.written;
		from = value.end;
		NAME.lastIndex = value.end;
	}
	return kept + text.slice(from);
}
