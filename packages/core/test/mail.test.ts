import { expect, it } from "vitest";
import {
	accountAddress,
	mailAttachments,
	mailHeaders,
	mailText,
	taggedAddress,
	threadHeaders,
} from "../src/channels/index.ts";

it("reads a mail's own words: no headers, the plain part of multipart mail, transfer encodings undone", () => {
	expect(mailText("From: a@b.c\r\nSubject: Hi\r\n\r\nWhat is 7 times 6?\r\n")).toBe("What is 7 times 6?");
	expect(mailText("From: a@b.c\nSubject: Hi\n\nLF only\n")).toBe("LF only");
	const multipart = [
		'Content-Type: multipart/alternative; boundary="b1"',
		"",
		"--b1",
		"Content-Type: text/plain; charset=utf-8",
		"Content-Transfer-Encoding: quoted-printable",
		"",
		"Caf=C3=A9 at 9? A long line that was =",
		"wrapped.",
		"--b1",
		"Content-Type: text/html; charset=utf-8",
		"",
		"<p>Café at 9?</p>",
		"--b1--",
	].join("\r\n");
	expect(mailText(multipart)).toBe("Café at 9? A long line that was wrapped.");
	const html = [
		"Content-Type: text/html",
		"Content-Transfer-Encoding: base64",
		"",
		btoa("<p>Hello <b>there</b></p>"),
	].join("\n");
	expect(mailText(html)).toBe("Hello there");
});

it("gives the account one address, and each bot that address tagged with its name", () => {
	expect(accountAddress("Raghav", "bots.knightcode.dev")).toBe("raghav@bots.knightcode.dev");
	expect(taggedAddress("Raghav", "PR Reviewer", "mail.example")).toBe("raghav+pr-reviewer@mail.example");
	expect(taggedAddress("raghav", "!!!", "mail.example")).toBeUndefined();
});

it("threads a reply: In-Reply-To the message, References its chain plus it", () => {
	expect(threadHeaders("<m2@x>", ["<m1@x>"])).toEqual({ "In-Reply-To": "<m2@x>", References: "<m1@x> <m2@x>" });
	expect(threadHeaders(undefined)).toEqual({});
});

it("finds a mail's files in nested parts, with their names decoded and their bytes whole", () => {
	const pdf = btoa("%PDF-1.4 hello");
	const raw = [
		'Content-Type: multipart/mixed; boundary="outer"',
		"",
		"--outer",
		'Content-Type: multipart/alternative; boundary="inner"',
		"",
		"--inner",
		"Content-Type: text/plain",
		"",
		"See attached.",
		"--inner--",
		"--outer",
		'Content-Type: application/pdf; name="ignored.pdf"',
		'Content-Disposition: attachment; filename="report.pdf"',
		"Content-Transfer-Encoding: base64",
		"",
		pdf.slice(0, 8),
		pdf.slice(8),
		"--outer",
		"Content-Type: text/csv",
		"Content-Disposition: attachment; filename*=utf-8''r%C3%A9sum%C3%A9.csv",
		"Content-Transfer-Encoding: quoted-printable",
		"",
		"a,b=3D1",
		"--outer",
		'Content-Type: image/png; name="=?utf-8?B?Zm90by5wbmc=?="',
		"Content-Transfer-Encoding: base64",
		"",
		btoa("png"),
		"--outer--",
	].join("\r\n");
	const files = mailAttachments(raw);
	expect(files.map((file) => [file.name, file.mime, new TextDecoder().decode(file.bytes)])).toEqual([
		["report.pdf", "application/pdf", "%PDF-1.4 hello"],
		["résumé.csv", "text/csv", "a,b=1"],
		["foto.png", "image/png", "png"],
	]);
	expect(mailText(raw)).toBe("See attached.");
	expect(mailAttachments("Content-Type: text/plain\r\n\r\nNo files.")).toEqual([]);
});

it("reads an encoded subject as one line, so it cannot add a header to the reply", () => {
	const subject = (value: string) => mailHeaders(`Subject: ${value}\r\n\r\nHi`).get("subject");
	expect(subject("=?UTF-8?Q?R=C3=A9union_?= =?UTF-8?B?8J+OiQ==?= tomorrow")).toBe("Réunion 🎉 tomorrow");
	expect(subject("=?UTF-8?Q?Hi=0D=0ABcc:_eve@example.com=00?=")).toBe("Hi Bcc: eve@example.com");
	expect(subject("=?nonsense?Q?Hi?= there")).toBe("=?nonsense?Q?Hi?= there");
});

it("takes only a plain type from an attachment, whatever its header holds", () => {
	const typeOf = (type: string) =>
		mailAttachments(
			`Content-Type: multipart/mixed; boundary="b"\r\n\r\n--b\r\nContent-Type: ${type}; name="a.txt"\r\n\r\nHi\r\n--b--`,
		)[0]?.mime;
	expect(typeOf("Text/Plain")).toBe("text/plain");
	expect(typeOf("text/plain\0")).toBe("text/plain");
	expect(typeOf("application/vnd.ms-excel.sheet.macroEnabled.12")).toBe(
		"application/vnd.ms-excel.sheet.macroenabled.12",
	);
	expect(typeOf("nonsense")).toBe("application/octet-stream");
});
