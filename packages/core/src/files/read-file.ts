import { defineTool, type ToolRegistration } from "@knightcode/durable";
import { num, obj, opt, str } from "@knightcode/schema";
import { endOfPart, RESULT_ROOM } from "../web/output-size.ts";
import { ownWords } from "../web/own-words.ts";

export const READ_FILE_SHOWN = RESULT_ROOM.chars;
const TAIL_MAX = 1_800;
const MATCHES_MAX = 400;

export interface ReadableFile {
	name: string;
	mime: string;
	bytes: Uint8Array;
}

export const isTextFile = (mime: string) =>
	/^text\/|json|csv|xml(?!formats)|yaml|markdown|x-log|javascript|typescript/.test(mime);

export function readPart(file: ReadableFile, ask: { tail?: number; grep?: string; offset?: number }): string {
	const text = new TextDecoder().decode(file.bytes);
	const cut = (part: string) => {
		const end = endOfPart(part);
		return end < part.length ? `${part.slice(0, end)}\n…(cut)` : part;
	};
	if (ask.grep?.trim()) {
		const word = ask.grep.trim().toLowerCase();
		const matches: string[] = [];
		const lines = text.replace(/\n$/, "").split("\n");
		for (const [index, line] of lines.entries())
			if (line.toLowerCase().includes(word)) {
				matches.push(`${index + 1}: ${line}`);
				if (matches.length >= MATCHES_MAX) break;
			}
		if (matches.length === 0) return `No line of ${file.name} (${lines.length} lines) contains "${ask.grep.trim()}".`;
		const more = matches.length >= MATCHES_MAX ? `\n…(the first ${MATCHES_MAX} matching lines; narrow the word)` : "";
		return cut(`${matches.length} matching lines of ${file.name} (line: text):\n${matches.join("\n")}${more}`);
	}
	if (ask.tail !== undefined) {
		const lines = text.replace(/\n$/, "").split("\n");
		const count = Math.min(TAIL_MAX, Math.max(1, Math.floor(ask.tail)));
		return cut(
			`The last ${Math.min(count, lines.length)} of ${lines.length} lines of ${file.name}:\n${lines.slice(-count).join("\n")}`,
		);
	}
	const start = Math.max(0, Math.floor(ask.offset ?? 0));
	if (start >= text.length) return `${file.name} has ${text.length} characters; offset ${start} is past its end.`;
	const end = start + endOfPart(text.slice(start));
	const next =
		end < text.length ? `\n…(characters ${start} to ${end} of ${text.length}; read on from offset ${end})` : "";
	return `${text.slice(start, end)}${next}`;
}

export function readFileTool(read: (id: string) => Promise<ReadableFile | undefined>): ToolRegistration {
	return defineTool({
		name: "read_file",
		description:
			"Read a text file the owner attached (or one of yours) by its file id: tail for its last lines, grep for the lines holding a word, or offset to page through it. Read only the part you need.",
		deferred: true,
		parameters: obj({
			file: str({ description: "The file id from the attachment" }),
			tail: opt(num({ description: "The last this many lines" })),
			grep: opt(str({ description: "Only lines containing this text (any case)" })),
			offset: opt(num({ description: "Characters to skip, to read on" })),
		}),
		execute: async ({ file, tail, grep, offset }) => {
			const found = await read(file.trim());
			if (!found) return ownWords("No file with that id that you may read.");
			if (!isTextFile(found.mime)) return ownWords("That file is not text; it cannot be read here.");
			const part = readPart(found, {
				...(tail !== undefined ? { tail } : {}),
				...(grep ? { grep } : {}),
				...(offset !== undefined ? { offset } : {}),
			});
			return { output: [{ type: "text" as const, text: part }] };
		},
	}) as ToolRegistration;
}
