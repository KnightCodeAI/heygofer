import { answerCardsAsText } from "./answer-card.ts";

export const BUBBLE_BREAK = /^ {0,3}---\s*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

export function bubbles(text: string): string[] {
	const out: string[][] = [[]];
	let fence: string | undefined;
	for (const line of text.split(/\r?\n/)) {
		const marker = FENCE.exec(line)?.[1];
		if (fence) {
			if (marker && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker)
				fence = undefined;
		} else if (marker) fence = marker;
		else if (BUBBLE_BREAK.test(line)) {
			out.push([]);
			continue;
		}
		out.at(-1)!.push(line);
	}
	return out
		.map((lines) => lines.join("\n").trim())
		.filter(Boolean)
		.flatMap(paragraphBubbles);
}

const STRUCTURED = /^ {0,3}(?:[-*+] |\d{1,3}[.)] |#{1,6} |\||>|`{3,}|~{3,})/m;
const MAX_PARAGRAPHS = 4;
const MAX_PARAGRAPH_CHARS = 320;

function paragraphBubbles(bubble: string): string[] {
	if (STRUCTURED.test(bubble)) return [bubble];
	const paragraphs = bubble
		.split(/\n[ \t]*\n/)
		.map((paragraph) => paragraph.trim())
		.filter(Boolean)
		.reduce<string[]>(
			(kept, paragraph) =>
				kept.at(-1)?.endsWith(":") ? [...kept.slice(0, -1), `${kept.at(-1)}\n\n${paragraph}`] : [...kept, paragraph],
			[],
		);
	const chatty =
		paragraphs.length <= MAX_PARAGRAPHS && paragraphs.every((paragraph) => paragraph.length <= MAX_PARAGRAPH_CHARS);
	return chatty ? paragraphs : [bubble];
}

export const storedText = (text: string): string =>
	text
		.replaceAll("\0", "")
		.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g, (found) => (found.length === 2 ? found : "\ufffd"));

const UNSTORABLE = /[\0\uD800-\uDFFF]/;

export const jsonbText = (value: unknown): string =>
	JSON.stringify(value, (_key, part: unknown) => {
		if (typeof part === "string") return storedText(part);
		if (!part || typeof part !== "object" || Array.isArray(part)) return part;
		const names = Object.keys(part);
		if (!names.some((name) => UNSTORABLE.test(name))) return part;
		if (new Set(names.map(storedText)).size < names.length)
			throw new Error("Two fields have the same name once zero characters and broken emoji are taken out.");
		return Object.fromEntries(Object.entries(part).map(([name, held]) => [storedText(name), held]));
	});

export const asStored = <Value>(value: Value): Value =>
	value === undefined ? value : (JSON.parse(jsonbText(value)) as Value);

export function previewLine(text: string, max = 200): string {
	const line = answerCardsAsText(bubbles(text).join("\n"))
		.replace(
			/```chart[^\n]*\n([\s\S]*?)```/g,
			(_, spec: string) => `Chart: ${/"title"\s*:\s*"([^"]*)"/.exec(spec)?.[1] ?? "untitled"} `,
		)
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/^[ \t]*\|?(?:[ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*:?-*:?[ \t]*$/gm, "")
		.replace(/^[ \t]*\|(.*)\|[ \t]*$/gm, (_, row: string) =>
			row
				.split("|")
				.map((cell) => cell.trim())
				.filter(Boolean)
				.join(" · "),
		)
		.replace(/^\s{0,3}(?:#{1,6}|>|[-*+]|\d+[.)])\s+/gm, "")
		.replace(/\*\*|__|~~|`/g, "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, max)
		.replace(/[\uD800-\uDBFF]$/, "");
	return storedText(line);
}
