const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]{0,16384}?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const SECRET_MAX = 17_000;

const ESCAPED_BREAK = "(?<=\\\\[bfnrt]|\\\\u[0-9a-fA-F]{4}|(?:\\x1b|\\\\u001[bB])\\[[0-?]{0,64}[ -/]{0,4}[@-~])";
const TOKENS = [
	/sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/,
	/(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{20,}/,
	/github_pat_[A-Za-z0-9_]{20,}/,
	/xox[abposr]-[A-Za-z0-9-]{10,}/,
	/AKIA[0-9A-Z]{16}/,
	/AIza[0-9A-Za-z_-]{35}/,
	/(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/,
	/eyJ[A-Za-z0-9_-]{8,2048}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
	/Bearer\s+[A-Za-z0-9._~+/-]{16,}=*/,
].map(({ source }) => new RegExp(`(?:\\b|${ESCAPED_BREAK})${source}`, "g"));

const LABEL =
	/(password|passwd|passcode|pwd|secret|token|api[_ -]?key|access[_ -]?key|client[_ -]?secret)/.source.replace(
		/[a-z]/g,
		(letter) => `[${letter}${letter.toUpperCase()}]`,
	);
const VALUE_END = `(?<!\\\\)"\\s*(?:[,:\\]}]|$)|(?:\\\\[bfnrt]|\\\\u[0-9a-fA-F]{4}|["'])${LABEL}\\\\*["']?\\s*[:=]`;
const LABELLED = new RegExp(
	`(?:\\b|${ESCAPED_BREAK})${LABEL}(\\s*[:=]\\s*)("[^"]*"|\\\\"[^"]*"|'[^']*'|(?:(?!${VALUE_END})\\S)+)`,
	"g",
);
const LABELLED_KEY = new RegExp(
	`(?:\\b|${ESCAPED_BREAK})${LABEL}(\\\\*["'])(\\s*:\\s*)(?:\\2(?!\\2)[\\s\\S]*?(?<!\\\\)(?:\\2|$)|\\d[^\\s,}\\]]*)`,
	"g",
);

/** `?key=x`, `&access_token=x`: a credential in a URL's query (Gemini puts the API key there). */
const QUERY =
	/([?&](?:key|api[_-]?key|apikey|token|access[_-]?token|auth|sig|signature|password|secret)=)(?:[^&\s"'<>\\]|\\\/|\\u00(?!2[0267]|3[ce]|5c)[2-7][0-9a-f])+/gi;
const URL_LOGIN = new RegExp(`(?:\\b|${ESCAPED_BREAK})([a-zA-Z][a-zA-Z0-9+.-]{0,31}://[^\\s:/@"']+:)[^\\s@/"']+@`, "g");
const GAP = "[ \\t\\u00a0\\u2007\\u2009\\u202f\\u3000\\u2010-\\u2014\\u2212\\uff0d.-]";
const CARD = new RegExp(
	[
		`(?:(?<![0-9a-z])|${ESCAPED_BREAK})(?:`,
		[
			"(?<!\\d\\.)\\d{14,19}",
			`\\d{4}(?:${GAP}\\d{4}){2}(?:${GAP}\\d{5,7}|(?:${GAP}\\d{4})?(?:${GAP}\\d{1,3}(?![/\\d]))?)`,
			`\\d{4}${GAP}\\d{6}${GAP}\\d{4,9}`,
			`\\d{8}${GAP}\\d{8}`,
			`\\d{6}${GAP}\\d{13}`,
		].join("|"),
		")(?!\\d)(?![0-9a-f]+(?![0-9a-z]))",
	].join(""),
	"gi",
);
const ISSUED =
	/^(?:4\d{15}(?:\d{2,3})?|493698(?:\d{8,9}|\d{11})|5\d{15,18}|2[2-7]\d{14}|2131\d{12,15}|220[0-4]\d{13,15}|3[47]\d{13}|35\d{14,17}|3[0689]\d{12}(?:\d{2}|\d{5})?|6\d{15,18})$/;

export const REDACTED = "[redacted]";

function luhn(digits: string): boolean {
	let sum = 0;
	for (let index = 0; index < digits.length; index++) {
		let digit = Number(digits[digits.length - 1 - index]);
		if (index % 2 === 1) {
			digit *= 2;
			if (digit > 9) digit -= 9;
		}
		sum += digit;
	}
	return sum % 10 === 0;
}

function withoutCards(text: string): string {
	const plain = text.replace(/[\uff10-\uff19]/g, (digit) => String.fromCharCode(digit.charCodeAt(0) - 0xfee0));
	let kept = "";
	let from = 0;
	CARD.lastIndex = 0;
	for (let match = CARD.exec(plain); match; match = CARD.exec(plain)) {
		const digits = match[0].replace(/\D/g, "");
		const withoutCode = digits === match[0] ? [] : [digits.slice(0, 16)];
		if ([digits, ...withoutCode].some((number) => ISSUED.test(number) && luhn(number))) {
			kept += `${text.slice(from, match.index)}${REDACTED}`;
			from = CARD.lastIndex;
		} else CARD.lastIndex = match.index + 1;
	}
	return kept + text.slice(from);
}

export function redactSecrets(text: string): string {
	const pass = (from: string) =>
		withoutCards(
			TOKENS.reduce((out, token) => out.replace(token, REDACTED), from)
				.replace(QUERY, (_match, name: string) => `${name}${REDACTED}`)
				.replace(URL_LOGIN, (_match, user: string) => `${user}${REDACTED}@`),
		);
	const once = pass(text.replace(PRIVATE_KEY, REDACTED));
	const out = once === text ? once : pass(once);
	return out
		.replace(
			LABELLED_KEY,
			(_match, label: string, quote: string, separator: string) =>
				`${label}${quote}${separator}${quote}${REDACTED}${quote}`,
		)
		.replace(LABELLED, (_match, label: string, separator: string) => `${label}${separator}${REDACTED}`);
}

export function redactedStart(text: string, max: number, read = max + 2 * SECRET_MAX): string {
	const start = text.length > read ? redactSecrets(text.slice(0, read)).slice(0, -SECRET_MAX) : redactSecrets(text);
	return start.slice(0, max);
}
