import { expect, it } from "vitest";
import { isTextFile, READ_FILE_SHOWN, readPart } from "../src/files/index.ts";

const log = Array.from(
	{ length: 15_000 },
	(_, index) => `line ${index + 1} ${index === 14_800 ? "ERROR code=E-4173" : "INFO ok"}`,
).join("\n");
const file = { name: "server.log", mime: "text/plain", bytes: new TextEncoder().encode(`${log}\n`) };

it("gives the last lines, numbered by how many there are", () => {
	const tail = readPart(file, { tail: 3 });
	expect(tail).toBe(
		"The last 3 of 15000 lines of server.log:\nline 14998 INFO ok\nline 14999 INFO ok\nline 15000 INFO ok",
	);
});

it("gives the lines holding a word with their line numbers, or says none does", () => {
	expect(readPart(file, { grep: "error" })).toBe(
		"1 matching lines of server.log (line: text):\n14801: line 14801 ERROR code=E-4173",
	);
	expect(readPart(file, { grep: "panic" })).toBe('No line of server.log (15000 lines) contains "panic".');
});

it("pages from an offset and says where to read on", () => {
	const line = { ...file, bytes: new TextEncoder().encode("x".repeat(READ_FILE_SHOWN * 2)) };
	expect(readPart(line, { offset: 0 })).toContain(`read on from offset ${READ_FILE_SHOWN}`);
	const script = { ...file, bytes: new TextEncoder().encode("\u0939\u093f\u0928 ".repeat(30_000)) };
	for (const long of [file, script]) {
		const text = new TextDecoder().decode(long.bytes);
		let read = "";
		for (let next: string | undefined = "0"; next;) {
			const part = readPart(long, { offset: Number(next) });
			expect(Buffer.byteLength(part)).toBeLessThan(47_000);
			expect(part.split("\n").length).toBeLessThan(1_950);
			next = /read on from offset (\d+)\)$/.exec(part)?.[1];
			read += next ? part.slice(0, part.lastIndexOf("\n\u2026(")) : part;
		}
		expect(read).toBe(text);
	}
	expect(readPart(file, { offset: 10_000_000 })).toContain("past its end");
});

it("reads logs, CSV and JSON as text, and not a PDF", () => {
	for (const mime of ["text/plain", "text/csv", "application/json", "text/x-log"]) expect(isTextFile(mime)).toBe(true);
	const office = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
	for (const mime of ["application/pdf", office]) expect(isTextFile(mime)).toBe(false);
	for (const mime of ["application/atom+xml", "application/xml"]) expect(isTextFile(mime)).toBe(true);
});
