const FENCE_LIKE = /[~～∼˜〜〰⁓῀˷∽](?:[\p{DI}\p{M}]*[~～∼˜〜〰⁓῀˷∽]){2,}/gu;
const END_LIKE = /end[\s\p{DI}]+of[\s\p{DI}]+outside[\s\p{DI}]+text[\s\p{DI}]+from/giu;

export function fenceSafe(text: string): string {
	return text
		.replace(FENCE_LIKE, (run) =>
			run
				.replace(/[\p{DI}\p{M}]/gu, "")
				.split("")
				.join(" "),
		)
		.replace(END_LIKE, "end-of-outside-text from");
}

export function fenceSource(source: string): string {
	return fenceSafe(source).replace(/\s+/g, " ").slice(0, 2_048);
}

export function readOnLine(id: string, end: number, length: number): string {
	return `\n…(cut at character ${end} of ${length}. To read on, call read_result with id "${id}" and offset ${end}; load it with tool_search first.)`;
}

export const READ_ON =
	/\n…\(cut at character \d+ of \d+\. To read on, call read_result with id "[\w-]+" and offset \d+; load it with tool_search first\.\)$/;
