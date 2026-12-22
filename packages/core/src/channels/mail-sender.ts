import { mailHeaders } from "./mail.ts";

const RECEIVER = "mx.cloudflare.net";

interface Check {
	method: string;
	passed: boolean;
	of: Map<string, string>;
}

const withoutQuotes = (value: string): string | undefined => {
	const bare = value.replace(/"(?:\\.|[^"\\])*"/g, "").replace(/\([^()]*\)/g, " ");
	return /["()\\]/.test(bare) ? undefined : bare;
};

function receiverChecks(field: string): Check[] {
	const [server, ...results] = (withoutQuotes(field) ?? "").toLowerCase().split(";");
	if (server?.trim().split(/\s/)[0] !== RECEIVER) return [];
	const checks: Check[] = [];
	for (const result of results) {
		const [first, ...properties] = result.trim().split(/\s+/);
		if (!first) continue;
		const outcome = /^([a-z0-9-]+)=([a-z]+)$/.exec(first);
		const named = properties.map((property) => /^([a-z]+\.[a-z0-9_-]+)=(\S*)$/.exec(property));
		if (!outcome || named.includes(null)) return [];
		checks.push({
			method: outcome[1]!,
			passed: outcome[2] === "pass",
			of: new Map(named.map((property) => [property![1]!, property![2]!])),
		});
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

export function provenSender(raw: string): string | undefined {
	const headers = mailHeaders(raw);
	const from = writtenSender(headers);
	if (!from) return undefined;
	const checks = receiverChecks(headers.get("authentication-results") ?? "");
	const dmarc = checks.filter((check) => check.method === "dmarc");
	const spf = checks.filter((check) => check.method === "spf" && check.of.has("smtp.mailfrom"));
	const spfAt = checks.findIndex((check) => check.method === "spf");
	const byDomain =
		dmarc.length === 1 &&
		(spfAt < 0 || checks.indexOf(dmarc[0]!) < spfAt) &&
		dmarc[0]!.passed &&
		dmarc[0]!.of.get("header.from") === from.slice(from.indexOf("@") + 1);
	const byAddress = spf.length === 1 && spf[0]!.passed && spf[0]!.of.get("smtp.mailfrom") === from;
	return byDomain || byAddress ? from : undefined;
}
