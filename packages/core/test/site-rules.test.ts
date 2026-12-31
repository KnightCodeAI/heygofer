import { siteName } from "@heygofer/protocol";
import { expect, it } from "vitest";
import { siteRuleRefusal } from "../src/approvals/site-rules.ts";

it("writes a site as its host, without www, and refuses text that names no site", () => {
	expect(siteName("https://www.Trainline.com/book?x=1")).toBe("trainline.com");
	expect(siteName("*.example.co.uk")).toBe("example.co.uk");
	expect(siteName("mail.google.com")).toBe("mail.google.com");
	expect(siteName("10.0.0.5:8080")).toBe("10.0.0.5");
	expect(siteName("localhost")).toBeUndefined();
	expect(siteName("not a site")).toBeUndefined();
	expect(siteName("")).toBeUndefined();
});

it("lets any site open without rules, refuses a never site with its subdomains, and keeps to an only list", () => {
	expect(siteRuleRefusal("https://anything.com/", undefined)).toBeUndefined();
	expect(siteRuleRefusal("https://anything.com/", {})).toBeUndefined();
	const never = { never: ["reddit.com"] };
	expect(siteRuleRefusal("https://old.reddit.com/r/x", never)).toEqual({
		said: expect.stringMatching(/^The owner never lets you open this site\. Tell the owner/),
		about: "The site: old.reddit.com",
	});
	expect(siteRuleRefusal("https://notreddit.com/", never)).toBeUndefined();
	const only = { only: ["trainline.com", "nationalrail.co.uk"], never: ["ads.trainline.com"] };
	expect(siteRuleRefusal("https://www.trainline.com/", only)).toBeUndefined();
	expect(siteRuleRefusal("https://ojp.nationalrail.co.uk/x", only)).toBeUndefined();
	expect(siteRuleRefusal("https://google.com/", only)).toEqual({
		said: expect.stringMatching(
			/only trainline\.com, nationalrail\.co\.uk; this site is not one of them\. Tell the owner/,
		),
		about: "The site: google.com",
	});
	expect(siteRuleRefusal("https://ads.trainline.com/", only)?.said).toMatch(/never/);
	expect(siteRuleRefusal("https://x.com/", { only: [] })?.said).toMatch(/does not let you open any site/);
});

it("refuses a web read that a redirect lands on a refused site, before its text reaches the bot", async () => {
	const { webTools } = await import("../src/web/web-tools.ts");
	const transport = (async (input: string | URL | Request) =>
		String(input).startsWith("https://example.com/")
			? new Response(null, { status: 302, headers: { location: "https://www.example.org/page" } })
			: new Response("<title>Secret</title><p>secret text</p>", {
					headers: { "content-type": "text/html" },
				})) as unknown as typeof fetch;
	const checkSite = async (url: string) => siteRuleRefusal(url, { never: ["example.org"] });
	const tool = webTools(async () => {}, false, { transport, checkSite } as never).find(
		(candidate) => candidate.name === "web_fetch",
	)!;
	const result = (await tool.execute(
		{ url: "https://example.com/abc" } as never,
		undefined as never,
		undefined as never,
	)) as { output: { text?: string }[]; isError?: boolean; details?: unknown };
	expect(result.isError).toBe(true);
	expect(result.output.map(({ text }) => text)).toEqual([
		expect.stringMatching(/^The owner never lets you open this site\./),
		"The site: www.example.org",
	]);
	expect(result.details).toMatchObject({ ownWords: { first: 1, last: 0 } });
	expect(JSON.stringify(result)).not.toContain("secret text");
});
