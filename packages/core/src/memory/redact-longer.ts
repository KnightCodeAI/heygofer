import { type EndOfTaken, OpenStrings, REDACTED } from "./redact-labelled.ts";

const LABEL = String.raw`(?:_(?:password|passwd|passcode|pwd|secret|token)|(?<=[a-z0-9]_?)_key|pgpassword|secret_key_base)(?:_?\d{1,2})?(?:\\*["']|\*{1,3}(?=[ \t]*[:=]))?[ \t]*(?::=?(?!:)|=>?(?!=))(?:\*{1,2}(?=\s|\\[nrt]|$))?`;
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
const PLAIN = /os\.environ(?:\.get)?[[(]|[\w.+-]+/y;
const NO_SECRET =
	/^(?:\[redacted\]|(?:true|false|null|none|undefined|string|number|boolean|str|int|bool|\$\d+)?[-.)}\]]*|(?:your[-_ ][a-z_ -]*|<[a-z_ -]*>)[.)}\]]*)$/i;
const VARIABLE =
	/^(?:\$?\{\{(?:[\w .]*\}\})?|(?:\${1,2}\{?|process\.env\.)[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+(?::-|:\?\w*)?\}?[.)}\]]*|os\.environ(?:\.get)?[[(](?:'\w+)?|[\w.]*\.\w*(?<=[._](?:key|token|secret|password))[.)}\]]*)$/;
const IN_VARIABLE = /\$\{\w*$/;
const QUOTE = /(\\*)(["'])/y;
const STRING_OVER =
	/(?:\s|\\+[nrt])*(?:$|[\]}](?=[\s,\]}\\"']|$)|[,:](?:\s|\\+[nrt])*(?:\\*["']|[[{]|(?:-?\d[\d.eE+-]*|true|false|null)(?:\s|\\+[nrt])*[,\]}]))/y;
const LABEL_GAP = 32;
const QUOTE_OR_BREAK = /(?<!\\)(\\*)(["'])|[\r\n]/g;
type Value = { from: number; end: number; after: number; written: string; plain?: boolean };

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

function valueAt(
	text: string,
	at: number,
	label: RegExpExecArray,
	linkFrom: number,
	readings: readonly OpenStrings[],
): Value {
	QUOTE.lastIndex = at;
	const quote = QUOTE.exec(text);
	const key = /\\*["']/.exec(label[0])?.[0];
	if (quote) {
		const from = QUOTE.lastIndex;
		const mark = quote[2] as '"' | "'";
		const escapes = quote[1]!.length;
		STRING_OVER.lastIndex = from;
		const closing = { at: from - 1, escapes, mark };
		if (key !== quote[0] && readings.every((strings) => strings.closedBy(closing)) && STRING_OVER.test(text))
			return { from: at, end: at, after: at, written: "" };
		const end = quotedEnd(text, from, escapes, mark);
		return { from, end, after: text.startsWith(quote[0], end) ? end + quote[0].length : end, written: REDACTED };
	}
	const inLink = IN_LINK.test(text.slice(Math.max(linkFrom, label.index - 64), label.index));
	const value = key ? PLAIN : inLink ? LINK_WORD : WORD;
	value.lastIndex = at;
	const last = value.test(text) ? value.lastIndex : at;
	const end = last > at && /[,;]/.test(text[last - 1]!) ? last - 1 : last;
	const shown = key && key.length % 2 > 0 ? key.slice(-1) : (key ?? "");
	return { from: at, end, after: end, written: `${shown}${REDACTED}${shown}`, plain: value === WORD };
}

const harmless = (text: string, label: RegExpExecArray): boolean =>
	/^_(?:key|token)/i.test(label[0]) && HARMLESS.test(text.slice(Math.max(0, label.index - 16), label.index));

export function withLongerValues(text: string): EndOfTaken {
	const readings = [new OpenStrings(text), new OpenStrings(text, true)];
	return (from, taken, limit = text.length) => {
		const within = text.slice(0, limit);
		let end = taken;
		NAME.lastIndex = from;
		for (;;) {
			const near = within.slice(0, end + LABEL_GAP);
			let last: { label: RegExpExecArray; at: number } | undefined;
			for (let label = NAME.exec(near); label && label.index < end; label = NAME.exec(near))
				if (!harmless(text, label)) last = { label, at: NAME.lastIndex };
			if (!last) return end;
			for (const strings of readings) strings.readTo(last.at);
			const value = valueAt(within, last.at, last.label, from, readings);
			const secret = within.slice(value.from, value.end);
			if (value.after <= end || NO_SECRET.test(secret) || VARIABLE.test(secret)) return end;
			end = value.after;
			NAME.lastIndex = last.at;
		}
	};
}

export function withoutLonger(text: string): string {
	let kept = "";
	let from = 0;
	let linkFrom = 0;
	const readings = [new OpenStrings(text), new OpenStrings(text, true)];
	const endOfTaken = withLongerValues(text);
	NAME.lastIndex = 0;
	for (let label = NAME.exec(text); label; label = NAME.exec(text)) {
		if (harmless(text, label)) continue;
		if (
			text.startsWith(":?", NAME.lastIndex - 1) &&
			IN_VARIABLE.test(text.slice(Math.max(0, label.index - 64), label.index))
		)
			continue;
		for (const strings of readings) strings.readTo(NAME.lastIndex);
		const value = valueAt(text, NAME.lastIndex, label, linkFrom, readings);
		if (value.plain) linkFrom = value.end + 2;
		const secret = text.slice(value.from, value.end);
		if (VARIABLE.test(secret)) NAME.lastIndex = value.end;
		if (NO_SECRET.test(secret) || VARIABLE.test(secret)) continue;
		kept += text.slice(from, value.from) + value.written;
		from = value.plain ? endOfTaken(value.from, value.end) : value.end;
		NAME.lastIndex = from;
		for (const strings of readings) strings.skipTo(Math.max(from, value.after));
	}
	return kept + text.slice(from);
}
