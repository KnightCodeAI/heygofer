import type { SiteRules } from "@heygofer/protocol";
import type { Refused } from "../web/own-words.ts";

const within = (host: string, site: string) => host === site || host.endsWith(`.${site}`);

export function siteRuleRefusal(url: string, rules: SiteRules | undefined): Refused | undefined {
	if (!rules || (!rules.only && !rules.never?.length)) return undefined;
	let host: string;
	try {
		host = new URL(url).hostname.toLowerCase().replace(/\.$/, "");
	} catch {
		return undefined;
	}
	const tail =
		"Tell the owner which site you need and why, or find what you need on a site the rules allow; do not try another way to reach it.";
	const about = `The site: ${host}`;
	if (rules.never?.some((site) => within(host, site)))
		return { said: `The owner never lets you open this site. ${tail}`, about };
	if (rules.only && !rules.only.some((site) => within(host, site)))
		return rules.only.length
			? { said: `The owner lets you open only ${rules.only.join(", ")}; this site is not one of them. ${tail}`, about }
			: { said: `The owner does not let you open any site. ${tail}` };
	return undefined;
}
