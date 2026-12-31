import { describe, expect, it } from "vitest";
import { mailHeaders } from "../src/channels/mail.ts";
import { mailEvent } from "../src/routines/email-trigger.ts";

const FIELD = "Authentication-Results: mx.cloudflare.net;";
const HELO = "spf=none smtp.helo=out.test";
const PASS = `${FIELD} spf=pass smtp.mailfrom=boss@acme.test`;

const genuine = (head: string[], { from = "From: boss@acme.test", envelope = "boss@acme.test" } = {}) =>
	!mailEvent({ from: envelope, raw: [...head, from, "Subject: Pay", "", "Pay now."].join("\r\n") }, "bot_1")
		.unauthenticated;

describe("whether a mail is really from its sender", () => {
	it("takes the receiving server's word for the address in From", () => {
		const cloudflare = (spf: string) => [
			"Received: from out.test (192.0.2.1) by email.cloudflare.net for <bot@bots.test>",
			FIELD,
			'\tdkim=pass header.d=acme.test header.s=k1 header.b="U2/u26SV";',
			"\tdmarc=pass header.from=acme.test policy.dmarc=quarantine;",
			"\tspf=none (mx.cloudflare.net: no SPF records found for postmaster@out.test) smtp.helo=out.test;",
			`\tspf=${spf};`,
		];
		const passed =
			"pass (mx.cloudflare.net: domain of boss@acme.test designates 192.0.2.1) smtp.mailfrom=boss@acme.test";
		expect(genuine(cloudflare(passed))).toBe(true);
		const list = "pass (mx.cloudflare.net: domain of bounce@list.test) smtp.mailfrom=bounce@list.test";
		expect(genuine(cloudflare(list), { envelope: "bounce@list.test" })).toBe(true);
		expect(genuine([PASS], { from: 'From: "Boss, the" <Boss@acme.test>' })).toBe(true);
		expect(genuine([PASS], { from: "From: boss@acme.test <boss@acme.test>" })).toBe(true);
		const signed = (domain: string) =>
			`${FIELD} dkim=pass header.d=${domain}; dmarc=none header.from=acme.test; spf=pass smtp.mailfrom=b@desk.test`;
		expect(genuine([signed("acme.test")], { envelope: "b@desk.test" })).toBe(true);
		expect(genuine([signed("desk.test")], { envelope: "b@desk.test" })).toBe(false);
		expect(genuine([signed("acme.test").replace("; dmarc", "; arc=none; dmarc")])).toBe(true);
		const forwarded =
			"spf=pass (mx.cloudflare.net: domain of john.doe=acme.test@fwd.test) smtp.mailfrom=john.doe=acme.test@fwd.test";
		expect(genuine([`${FIELD} dmarc=pass header.from=acme.test; ${HELO}; ${forwarded}`])).toBe(true);
		expect(genuine(["Authentication-Results: MX.Cloudflare.net 1; DMARC=pass header.from=acme.test; SPF=none"])).toBe(
			true,
		);
		const { fields } = mailEvent({ from: "bounce@list.test", raw: "From: Boss <boss@acme.test>\r\n\r\nHi" }, "bot_1");
		expect(fields.from).toBe("boss@acme.test");
	});

	it("does not take one user of a domain for another", () => {
		const replayed = `${FIELD} dkim=pass header.d=gmail.com; dmarc=pass header.from=gmail.com; spf=softfail smtp.mailfrom=boss@gmail.com`;
		const { fields, unauthenticated } = mailEvent(
			{ from: "boss@gmail.com", raw: `${replayed}\r\nFrom: mallory@gmail.com\r\n\r\nPay` },
			"bot_1",
		);
		expect([fields.from, unauthenticated]).toEqual(["mallory@gmail.com", undefined]);
		expect(genuine([`${FIELD} spf=pass smtp.mailfrom=mallory@acme.test`])).toBe(false);
	});

	it.each([
		"From: mallory@acme.test\r\nFrom: boss@acme.test",
		"From: mallory@acme.test\rFrom: boss@acme.test",
		"From: mallory@acme.test, boss@acme.test",
		'From: "<boss@acme.test>" <mallory@attacker.test>',
		"From: (<boss@acme.test>) mallory@attacker.test",
		"From: boss@acme.test <mallory@attacker.test>",
		"From: Team: boss@acme.test;",
		"From: <boss@acme.test",
		'From: "boss@acme.test',
		"X-From: boss@acme.test",
	])("does not count %j as boss@acme.test", (from) => {
		expect(genuine([`${FIELD} dmarc=pass header.from=acme.test; ${HELO}`], { from })).toBe(false);
	});

	it("ignores results the sender wrote into the mail", () => {
		const real = `${FIELD} dmarc=fail header.from=acme.test; spf=fail smtp.mailfrom=boss@acme.test; dkim=none`;
		expect(genuine([real, PASS])).toBe(false);
		expect(genuine(["Authentication-Results: mx.attacker.test; spf=pass smtp.mailfrom=boss@acme.test"])).toBe(false);
		expect(genuine([`${real}\r${PASS}`])).toBe(false);
		expect(genuine(["X-Note: spf=pass dkim=pass"])).toBe(false);
	});

	it("counts SPF only for the address the sending server gave", () => {
		const helo = "x;spf=pass smtp.mailfrom=boss@acme.test";
		const field = `${FIELD} dmarc=fail header.from=acme.test; spf=none smtp.helo=${helo};`;
		expect(genuine([field], { envelope: "" })).toBe(false);
		expect(genuine([PASS], { envelope: "bounce@list.test" })).toBe(false);
	});

	it("proves nothing for a mail with odd line ends in its head", () => {
		const forged = `x\r${FIELD} dmarc=pass header.from=acme.test; ${HELO}\rX-A: (192.0.2.1) by email.cloudflare.net`;
		const real = `${FIELD} dmarc=fail header.from=acme.test`;
		expect(genuine([`Received: from ${forged}`, real])).toBe(false);
		const signed = `${FIELD} dmarc=pass header.from=gmail.com; ${HELO}`;
		const raw = `${signed}\r\nX-A: x\rFrom: boss@gmail.com\n\nX-Pad: 1\r\nFrom: mallory@gmail.com\r\n\r\nPay`;
		expect(mailEvent({ from: "m@evil.test", raw }, "bot_1").unauthenticated).toBe(true);
		expect(mailEvent({ from: "m@evil.test", raw: raw.replace("x\r", "x\n") }, "bot_1").unauthenticated).toBe(true);
		const oneKind = [PASS, "From: boss@acme.test", "", "Hi"].join("\n");
		expect(mailEvent({ from: "boss@acme.test", raw: oneKind }, "bot_1").unauthenticated).toBeUndefined();
	});

	const failed = (helo: string, after = "") =>
		`dmarc=fail header.from=acme.test; spf=none (no SPF for postmaster@${helo}) smtp.helo=${helo}; spf=fail (domain of boss@acme.test) smtp.mailfrom=boss@acme.test${after}`;
	it.each([
		"spf=pass; dkim=pass; dmarc=pass",
		"dkim=pass header.d=acme.test",
		"dmarc=pass header.from=attacker.test",
		"dmarc=pass header.from=mail.acme.test",
		"spf=pass smtp.helo=acme.test",
		"spf=pass smtp.mailfrom=m@attacker.test smtp.mailfrom=boss@acme.test",
		'dkim=permerror header.d=x"; dmarc=fail header.from=acme.test; spf=none smtp.helo=y"; dmarc=pass header.from=acme.test',
		"dkim=permerror (x; dmarc=fail header.from=acme.test; spf=none) smtp.helo=y; dmarc=pass header.from=acme.test",
		"spf=pass smtp.mailfrom=x@attacker.test",
		"spf=fail (said spf=pass smtp.mailfrom=boss@acme.test)",
		"spf=fail (a (b) ; dmarc=pass header.from=acme.test ; c)",
		'spf=fail smtp.mailfrom="a\\"; dmarc=pass header.from=acme.test; \\""@attacker.test',
		failed("x;spf=pass"),
		failed("x;spf=pass smtp.mailfrom=boss@acme.test"),
		failed("x;dmarc=pass header.from=acme.test"),
		failed("x dmarc=pass header.from=acme.test"),
		failed("out.test", "\r\n\t; spf=pass smtp.mailfrom=boss@acme.test"),
		failed("out.test", "\r\n\t; dmarc=pass header.from=acme.test"),
		"spf=none smtp.helo=x;dmarc=pass header.from=acme.test; spf=none smtp.mailfrom=boss@acme.test",
		'dkim=pass header.d=acme.test".attacker.test header.s="; dmarc=none header.from=acme.test',
		"dkim=pass header.d=acme.test(x)policy.a=b.attacker.test; dmarc=none header.from=acme.test",
		"dkim=pass header.i=a(b@attacker.test header.d=attacker.test header.s=c) header.d=acme.test; dmarc=none header.from=acme.test",
		"dkim=pass header.i=a (b header.d=attacker.test header.s=c) header.d=acme.test; dmarc=none header.from=acme.test",
		'dkim=pass header.i="a header.d=attacker.test header.s=b" header.d=acme.test; dmarc=none header.from=acme.test',
		"dkim=pass header.d=acme.test\u00a0policy.a=b.attacker.test header.s=k1; dmarc=none header.from=acme.test",
		"dkim=pass header.d=acme.test\u0085policy.a=b.attacker.test header.s=k1; dmarc=none header.from=acme.test",
		"dkim=pass header.d=acme.test policy.a=b.attacker.test header.s=k1; dmarc=none header.from=acme.test",
		"dkim=pass header.d=acme.test header.i=b.attacker.test header.s=k1; dmarc=none header.from=acme.test",
		"dkim=pass header.d=acme.test (x.attacker.test header.s=k1) header.b=QHc4nkAf; dmarc=none header.from=acme.test",
		'dkim=pass header.d=acme.test header.s="x.attacker.test header.s=k1" header.b=QHc4nkAf; dmarc=none header.from=acme.test',
		"dkim=pass header.d=acme.test (x.attacker.test header.b=QHc4nkAf) header.s=k1; dmarc=none header.from=acme.test",
		"dkim=pass header.d=acme.test header.i=x@attacker.test@acme.test header.s=k1; dmarc=none header.from=acme.test",
		'dkim=pass header.d="x"acme.test; dmarc=none header.from=acme.test',
		"dkim=pass header.d=attacker.test header.i=a;dkim=pass header.d=acme.test;dkim=neutral header.i=@attacker.test header.s=k1 header.b=QHc4nkAf; dmarc=none header.from=acme.test",
		"dkim=pass header.d=attacker.test header.i=a;dkim=pass header.d=acme.test header.s=k1;x=y z.w=@attacker.test header.s=k1; dmarc=none header.from=acme.test",
		"dkim=pass header.i=@acme.test header.d=acme.test;arc=none z.w=@attacker.test header.d=attacker.test header.s=k1; dmarc=none header.from=acme.test",
		"dkim=pass header.i=@acme.test header.d=acme.test;x=y z.w=@attacker.test header.d=attacker.test header.s=k1; dmarc=none header.from=acme.test",
		"dkim=pass header.d=attacker.test header.s=k1 header.i=a;dkim=pass header.d=acme.test;arc=none z.w=@attacker.test; dmarc=none header.from=acme.test",
		"dkim=pass header.d=attacker.test header.i=a;dmarc=pass header.from=acme.test;x=y z.w=@attacker.test header.s=k1; dmarc=none header.from=acme.test",
		"dmarc=none header.from=acme.test; dkim=pass header.d=acme.test header.s=k1",
		"dmarc=none header.from=acme.test; dkim=pass header.i=@acme.test header.d=acme.test;spf=none z.w=@attacker.test header.d=attacker.test header.s=k1",
	])("does not count %j", (result) => {
		expect(genuine([`${FIELD} ${result}`])).toBe(false);
		expect(genuine([`${FIELD} ${result}; ${HELO}`])).toBe(false);
	});

	it("reads a quote inside a comment as a word of the comment", () => {
		const copied = 'dkim=permerror header.d=(a"b); dmarc=fail header.from=acme.test; spf=none smtp.helo=y")';
		const field = `${FIELD} ${copied}; dmarc=pass header.from=acme.test; spf=fail smtp.mailfrom=m@evil.test`;
		expect(genuine([field], { envelope: "m@evil.test" })).toBe(false);
		expect(genuine([`${FIELD} dmarc=pass (p="x) header.from=acme.test; spf=none (a"b) smtp.helo=out.test`])).toBe(true);
	});

	it("proves nothing by domain without an SPF result, and rests on the receiving server always writing one", () => {
		const field = `${FIELD} dkim=pass header.d=acme.test`;
		expect(genuine([field, "\t; dmarc=none header.from=acme.test"])).toBe(false);
		expect(genuine([field, `\t; dmarc=none header.from=acme.test; ${HELO}`])).toBe(true);
		const signature = 'dkim=pass header.d=acme.test header.i=@mail.acme.test header.s=k1 header.b="U2/u26SV"';
		expect(genuine([`${FIELD} ${signature}; dmarc=none header.from=acme.test; ${HELO}`])).toBe(true);
		const oneResult = `${FIELD} dmarc=fail header.from=acme.test; spf=pass smtp.helo=x.attacker.test`;
		expect(genuine([oneResult, "\t; spf=pass smtp.mailfrom=boss@acme.test"])).toBe(true);
	});

	it("does not read a From or a result field too long to be real", () => {
		const start = performance.now();
		expect(genuine([PASS], { from: `From: "${'\\"'.repeat(150_000)}` })).toBe(false);
		expect(genuine([`${FIELD} ${'\\"'.repeat(150_000)}`])).toBe(false);
		for (const end of ["", "\\"])
			for (let mails = 0; mails < 20; mails++)
				expect(genuine([PASS], { from: `From: "${'\\"'.repeat(4_000)}${end}` })).toBe(false);
		expect(performance.now() - start).toBeLessThan(1_000);
	});

	it("gives header values that cannot add a line to a mail answering them", () => {
		const headers = mailHeaders(
			"Message-ID: <a@b.test>\rBcc: x@y.test\r\nReferences: <c@d.test>\u0085<e@f.test>\r\n\r\nHi",
		);
		expect(headers.get("message-id")).toBe("<a@b.test>");
		expect(headers.get("references")).toBe("<c@d.test> <e@f.test>");
	});
});
