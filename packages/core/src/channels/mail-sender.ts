import { mailHeaders } from "./mail.ts";

const RECEIVER = "mx.cloudflare.net";

interface Check {
	method: string;
	result: string;
	of: Map<string, string>;
}

const ASIDE = /"(?:\\[^]|[^"\\])*(?:"|(\\?$))|\([^()]*\)/g;
const READ_MAX = 8_192;

const withoutAsides = (value: string): string | undefined => {
	if (value.length > READ_MAX) return undefined;
	const bare = value.replace(ASIDE, (aside: string, unclosed?: string) =>
		unclosed !== undefined ? aside : aside.startsWith("(") ? " " : "",
	);
	return /["()\\]/.test(bare) ? undefined : bare;
};

const oddLineEnd = (raw: string): boolean => {
	const [head] = raw.split("\r\n\r\n", 1) as [string];
	return /\r(?!\n)/.test(head) || (head.includes("\r\n") && /(?<!\r)\n/.test(head));
};

const standsAlone = ({ 0: aside, index, input }: RegExpExecArray): boolean => {
	const [before = "", after = ";"] = [input[index - 1], input[index + aside.length]];
	const placed = aside.startsWith('"') ? before === "=" : /\s/.test(before);
	return placed && /[\s;]/.test(after) && !/;|\s(?:header|policy|smtp)\.[a-z0-9_-]+=/i.test(aside);
};

function receiverChecks(field: string): Check[] {
	const bare = withoutAsides(field);
	if (bare === undefined || ![...field.matchAll(ASIDE)].every(standsAlone)) return [];
	const [server, ...results] = bare.toLowerCase().split(";");
	if (server?.trim().split(/\s/)[0] !== RECEIVER) return [];
	const checks: Check[] = [];
	for (const result of results) {
		const [first, ...properties] = result.split(/[ \t]+/).filter(Boolean);
		if (!first) continue;
		const outcome = /^([a-z0-9-]+)=([a-z]+)$/.exec(first);
		const named = properties.map((property) => /^([a-z]+\.[a-z0-9_-]+)=(\S*)$/.exec(property));
		const of = new Map(named.map((property) => [property?.[1] ?? "", property?.[2] ?? ""]));
		if (!outcome || named.includes(null) || of.size < named.length) return [];
		checks.push({ method: outcome[1]!, result: outcome[2]!, of });
	}
	return checks;
}

const SIGNATURE_WORD = /^header\.(?:[dis]=.*|a=[a-z0-9-]+|b=[a-z0-9+/=]*)$/;

const signedBy = (domain: string, of: Map<string, string>): boolean =>
	of.get("header.d") === domain &&
	`.${(of.get("header.i") ?? domain).split("@").at(-1)}`.endsWith(`.${domain}`) &&
	!/@.*@/.test(of.get("header.i") ?? "") &&
	[...of].every((property) => SIGNATURE_WORD.test(property.join("=")));

const ADDRESS = String.raw`([^\s<>,:;@]+@[a-z0-9.-]+)`;
const NAMED_FROM = new RegExp(`^[^<>,:;]*<\\s*${ADDRESS}\\s*>$`, "i");
const BARE_FROM = new RegExp(`^${ADDRESS}$`, "i");

export function writtenSender(headers: Map<string, string>): string | undefined {
	const from = withoutAsides(headers.get("from") ?? "")?.trim() ?? "";
	return (NAMED_FROM.exec(from) ?? BARE_FROM.exec(from))?.[1]?.toLowerCase();
}

export function provenSender(raw: string, envelope: string): string | undefined {
	const headers = mailHeaders(raw);
	const from = writtenSender(headers);
	if (!from || oddLineEnd(raw)) return undefined;
	const domain = from.slice(from.indexOf("@") + 1);
	const checks = receiverChecks(headers.get("authentication-results") ?? "");
	const spfAt = checks.findIndex((check) => check.method === "spf");
	const beforeSpf = checks.slice(0, Math.max(spfAt, 0));
	const [signature, second] = beforeSpf.filter((check) => check.method === "dkim");
	const signed =
		!second &&
		signature?.result === "pass" &&
		signedBy(domain, signature.of) &&
		beforeSpf.every(({ method, of }) => ["dkim", "dmarc"].includes(method) || (method === "arc" && of.size === 0));
	const dmarc = checks.filter((check) => check.method === "dmarc");
	const byDomain =
		dmarc.length === 1 &&
		beforeSpf.includes(dmarc[0]!) &&
		dmarc[0]!.of.get("header.from") === domain &&
		(dmarc[0]!.result === "pass" ||
			(dmarc[0]!.result === "none" && signed && beforeSpf.indexOf(dmarc[0]!) > beforeSpf.indexOf(signature!)));
	const spf = checks.filter((check) => check.method === "spf" && check.of.has("smtp.mailfrom"));
	const byAddress =
		spf.length === 1 && spf[0]!.result === "pass" && spf[0]!.of.get("smtp.mailfrom") === from && envelope === from;
	return byDomain || byAddress ? from : undefined;
}
