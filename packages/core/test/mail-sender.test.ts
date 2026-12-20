import { describe, expect, it } from "vitest";
import { mailHeaders } from "../src/channels/mail.ts";
import { mailEvent } from "../src/routines/email-trigger.ts";

const genuine = (head: string[], from = "boss@acme.test") =>
	!mailEvent({ from, raw: [...head, "From: boss@acme.test", "Subject: Pay", "", "Pay now."].join("\r\n") }, "bot_1")
		.unauthenticated;

describe("whether a mail is really from its sender", () => {
	it("takes the receiving server's word for the sender's own domain", () => {
		expect(genuine(["Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass"])).toBe(true);
		expect(
			genuine([
				"Authentication-Results: mx.cloudflare.net;",
				"\tdkim=pass header.d=acme.test header.s=k1 header.b=abc;",
				"\tspf=none (mx.cloudflare.net: no SPF records found for postmaster@out.test) smtp.helo=out.test;",
				"\tspf=fail (mx.cloudflare.net: domain of boss@acme.test) smtp.mailfrom=boss@acme.test",
			]),
		).toBe(true);
		expect(
			genuine(["Authentication-Results: mx.cloudflare.net; dkim=pass header.d=acme.test"], "b1@mail.acme.test"),
		).toBe(true);
		expect(genuine(["Authentication-Results: MX.Cloudflare.net 1; DMARC=pass header.from=acme.test"])).toBe(true);
	});

	it("ignores results the sender wrote into the mail", () => {
		const forged = "Authentication-Results: mx.cloudflare.net; spf=pass smtp.mailfrom=boss@acme.test";
		const real = "Authentication-Results: mx.cloudflare.net; spf=fail smtp.mailfrom=boss@acme.test; dkim=none";
		expect(genuine([real, forged])).toBe(false);
		expect(genuine(["Authentication-Results: mx.attacker.test; spf=pass; dkim=pass header.d=acme.test"])).toBe(false);
		expect(genuine([`${real}\rAuthentication-Results: mx.cloudflare.net; spf=pass`])).toBe(false);
		expect(genuine(["X-Note: spf=pass dkim=pass"])).toBe(false);
	});

	it.each([
		"dkim=pass header.d=attacker.test",
		"dkim=pass header.d=test",
		"dkim=pass header.d=notacme.test",
		"dkim=pass header.d=mail.acme.test",
		"dkim=pass",
		"dmarc=pass header.from=attacker.test",
		"spf=pass smtp.helo=acme.test",
		"spf=pass smtp.mailfrom=x@attacker.test",
		"spf=fail (said spf=pass); dkim=fail header.d=acme.test",
		"spf=fail (a; dkim=pass header.d=acme.test; b)",
		'spf=fail smtp.mailfrom="a; dkim=pass header.d=acme.test; b"@attacker.test',
		'spf=fail smtp.mailfrom="a\\"; dkim=pass header.d=acme.test; \\""@attacker.test',
		"spf=fail (a (b) ; dkim=pass header.d=acme.test ; c)",
	])("does not count %s", (result) => {
		expect(genuine([`Authentication-Results: mx.cloudflare.net; ${result}`])).toBe(false);
	});

	it("gives header values that cannot add a line to a mail answering them", () => {
		const headers = mailHeaders(
			"Message-ID: <a@b.test>\rBcc: x@y.test\r\nReferences: <c@d.test>\u0085<e@f.test>\r\n\r\nHi",
		);
		expect(headers.get("message-id")).toBe("<a@b.test>");
		expect(headers.get("references")).toBe("<c@d.test> <e@f.test>");
	});
});
