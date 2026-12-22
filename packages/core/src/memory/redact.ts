const PATTERNS: RegExp[] = [
	/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
	/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/g,
	/\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{20,}/g,
	/\bgithub_pat_[A-Za-z0-9_]{20,}/g,
	/\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
	/\bAKIA[0-9A-Z]{16}/g,
	/\bAIza[0-9A-Za-z_-]{35}/g,
	/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/g,
	/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
	/\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/g,
];

const LABELLED =
	/\b(password|passwd|passcode|pwd|secret|token|api[_ -]?key|access[_ -]?key|client[_ -]?secret)(\s*[:=]\s*)("[^"]*"|'[^']*'|\S+)/gi;

/** `?key=x`, `&access_token=x`: a credential in a URL's query (Gemini puts the API key there). */
const QUERY =
	/([?&](?:key|api[_-]?key|apikey|token|access[_-]?token|auth|sig|signature|password|secret)=)[^&\s"'<>]+/gi;
const URL_LOGIN = /\b([a-z][a-z0-9+.-]{0,31}:\/\/[^\s:/@"']+:)[^\s@/"']+@/gi;
const CARD =
	/(?<![0-9a-z+]|\d\.)(?:\d{14,19}|\d{4}(?:[ \t\u00a0\u2013.-]\d{4}){3}(?:[ \t\u00a0\u2013.-]\d{3})?|\d{4}[ \t\u00a0\u2013.-]\d{6}[ \t\u00a0\u2013.-]\d{4,5}|\d{8}[ \t\u00a0\u2013.-]\d{8})(?![0-9a-z])/gi;
const ISSUED = /^(?:4\d{15}(?:\d{3})?|5\d{15}|2[2-7]\d{14}|3[47]\d{13}|35\d{14}|3[0689]\d{12}|6\d{15}(?:\d{3})?)$/;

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

export function redactSecrets(text: string): string {
	let out = text;
	for (const pattern of PATTERNS) out = out.replace(pattern, REDACTED);
	out = out
		.replace(QUERY, (_match, name: string) => `${name}${REDACTED}`)
		.replace(URL_LOGIN, (_match, user: string) => `${user}${REDACTED}@`);
	out = out.replace(CARD, (match) => {
		const digits = match.replace(/\D/g, "");
		const withoutCode = digits === match ? [] : [digits.slice(0, 16)];
		return [digits, ...withoutCode].some((number) => ISSUED.test(number) && luhn(number)) ? REDACTED : match;
	});
	return out.replace(LABELLED, (_match, label: string, separator: string) => `${label}${separator}${REDACTED}`);
}
