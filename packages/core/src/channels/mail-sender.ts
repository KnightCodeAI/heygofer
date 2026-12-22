import { mailHeaders } from "./mail.ts";

const RECEIVER = "mx.cloudflare.net";

interface Check {
	method: string;
	result: string;
	of: Map<string, string>;
}

const withoutQuotes = (value: string): string | undefined => {
	const bare = value.replace(/"(?:\\.|[^"\\])*"/g, "").replace(/\([^()]*\)/g, " ");
	return /["()\\]/.test(bare) ? undefined : bare;
};

const oddLineEnd = (raw: string): boolean => {
	const [head] = raw.split("\r\n\r\n", 1) as [string];
	return /\r(?!\n)/.test(head) || (head.includes("\r\n") && /(?<!\r)\n/.test(head));
};

function receiverChecks(field: string): Check[] {
	const asides = field.match(/"(?:\\.|[^"\\])*"|\([^()]*\)/g) ?? [];
	if (asides.some((aside) => aside.includes(";"))) return [];
	const [server, ...results] = (withoutQuotes(field) ?? "").toLowerCase().split(";");
	if (server?.trim().split(/\s/)[0] !== RECEIVER) return [];
	const checks: Check[] = [];
	for (const result of results) {
		const [first, ...properties] = result.trim().split(/\s+/);
		if (!first) continue;
		const outcome = /^([a-z0-9-]+)=([a-z]+)$/.exec(first);
		const named = properties.map((property) => /^([a-z]+\.[a-z0-9_-]+)=(\S*)$/.exec(property));
		const of = new Map(named.map((property) => [property?.[1] ?? "", property?.[2] ?? ""]));
		if (!outcome || named.includes(null) || of.size < named.length) return [];
		checks.push({ method: outcome[1]!, result: outcome[2]!, of });
	}
	return checks;
}

const ADDRESS = String.raw`([^\s<>,:;@]+@[a-z0-9.-]+)`;
const NAMED_FROM = new RegExp(`^[^<>,:;]*<\\s*${ADDRESS}\\s*>$`, "i");
const BARE_FROM = new RegExp(`^${ADDRESS}$`, "i");

export function writtenSender(headers: Map<string, string>): string | undefined {
	const from = withoutQuotes(headers.get("from") ?? "")?.trim() ?? "";
	return (NAMED_FROM.exec(from) ?? BARE_FROM.exec(from))?.[1]?.toLowerCase();
}

export function provenSender(raw: string, envelope: string): string | undefined {
	const headers = mailHeaders(raw);
	const from = writtenSender(headers);
	if (!from || oddLineEnd(raw)) return undefined;
	const domain = from.slice(from.indexOf("@") + 1);
	const checks = receiverChecks(headers.get("authentication-results") ?? "");
	const spfAt = checks.findIndex((check) => check.method === "spf");
	const beforeSpf = spfAt < 0 ? checks : checks.slice(0, spfAt);
	const signed = beforeSpf.some(
		({ method, result, of }) => method === "dkim" && result === "pass" && of.get("header.d") === domain,
	);
	const dmarc = checks.filter((check) => check.method === "dmarc");
	const byDomain =
		dmarc.length === 1 &&
		beforeSpf.includes(dmarc[0]!) &&
		dmarc[0]!.of.get("header.from") === domain &&
		(dmarc[0]!.result === "pass" || (dmarc[0]!.result === "none" && signed));
	const spf = checks.filter((check) => check.method === "spf" && check.of.has("smtp.mailfrom"));
	const byAddress =
		spf.length === 1 && spf[0]!.result === "pass" && spf[0]!.of.get("smtp.mailfrom") === from && envelope === from;
	return byDomain || byAddress ? from : undefined;
}
