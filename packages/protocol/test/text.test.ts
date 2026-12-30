import { expect, it } from "vitest";
import { asStored, bubbles, previewLine, storedText } from "../src/index.ts";

it("reads a chart block as its title, and the rest as plain words", () => {
	const reply =
		'Here you go:\n\n```chart\n{"kind":"bar","title":"Fruit sales","labels":["a"],"series":[{"name":"n","values":[1]}]}\n```\n\nApples **lead**.';
	expect(previewLine(reply)).toBe("Here you go: Chart: Fruit sales Apples lead.");
	expect(previewLine('```chart\n{"kind":"pie","labels":[],"series":[]}\n```')).toBe("Chart: untitled");
	expect(previewLine("See [the docs](https://x.test) and `code`.")).toBe("See the docs and code.");
});

it("reads a table as its cells, without the pipes and the divider row", () => {
	const table = "| URL | Title |\n|---|:---:|\n| https://example.com | Example Domain |";
	expect(previewLine(table)).toBe("URL · Title https://example.com · Example Domain");
});

it("splits a reply into bubbles at a line holding only ---, never inside a code block", () => {
	expect(bubbles("Done, it's booked\n---\nThe 9am was full so I took 10\n\n---\n")).toEqual([
		"Done, it's booked",
		"The 9am was full so I took 10",
	]);
	expect(bubbles("```yaml\n---\nkey: 1\n```")).toEqual(["```yaml\n---\nkey: 1\n```"]);
	expect(previewLine("Booked\n---\nfor 10am")).toBe("Booked for 10am");
});

it("texts a reply of a few short paragraphs as one bubble each, and keeps structured or long replies whole", () => {
	expect(bubbles("Yes, 10 to 11 is free.\n\nAfter that you're booked till 2.")).toEqual([
		"Yes, 10 to 11 is free.",
		"After that you're booked till 2.",
	]);
	expect(bubbles("Sales so far:\n\nFebruary was better.")).toEqual(["Sales so far:\n\nFebruary was better."]);
	const list = "Tomorrow:\n\n- 9am standup\n- 2pm review";
	expect(bubbles(list)).toEqual([list]);
	const code = "Run this:\n\n```sh\nbun test\n```";
	expect(bubbles(code)).toEqual([code]);
	const essay = Array.from({ length: 5 }, (_, index) => `Paragraph ${index}.`).join("\n\n");
	expect(bubbles(essay)).toEqual([essay]);
	const long = `${"word ".repeat(80).trim()}\n\nShort one.`;
	expect(bubbles(long)).toEqual([long]);
});

it("takes a NUL and half an emoji out of text, and leaves whole ones", () => {
	const halves = "a\ud83d b\udc4d";
	expect(storedText(`${halves} \0👍🏽 é`)).toBe("a\ufffd b\ufffd 👍🏽 é");
	const pieces = ["a", "\ud83d", "\udc4d", "\udffd", "👍🏽", "💚", "é"];
	for (const one of pieces)
		for (const two of pieces)
			for (const three of pieces) expect(storedText(one + two + three)).toBe((one + two + three).toWellFormed());
});

it("cleans the names of fields as it cleans their text", () => {
	const at = new Date(0);
	expect(asStored({ "to\0": "a\0", list: [{ "\ud83c": 1 }], at, gone: undefined })).toEqual({
		to: "a",
		list: [{ "\ufffd": 1 }],
		at: at.toISOString(),
	});
	expect(asStored(undefined)).toBeUndefined();
	expect(() => asStored({ args: { account: "Personal", "account\0": "Work" } })).toThrow(/same name/);
});
