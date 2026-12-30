import { fenceSafe } from "./outside-fence.ts";

export interface Room {
	chars: number;
	bytes: number;
	lines: number;
}

export const RESULT_ROOM: Room = { chars: 40_000, bytes: 46_000, lines: 1_900 };
export const FENCED_ROOM: Room = { chars: 60_000, bytes: 49_000, lines: 1_950 };

const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;

function fitting(length: number, codeAt: (index: number) => number, room: Room): number {
	let bytes = 0;
	let lines = 1;
	let index = 0;
	for (; index < length && index < room.chars; index++) {
		const code = codeAt(index);
		if (code === 10 && ++lines > room.lines) break;
		bytes += code < 0x80 ? 1 : code < 0x800 || (code >= 0xd800 && code <= 0xdfff) ? 2 : 3;
		if (bytes > room.bytes) break;
	}
	return index;
}

export function endOfHead(text: string, room: Room): number {
	const end = fitting(text.length, (index) => text.charCodeAt(index), room);
	return end > 0 && end < text.length && isLow(text.charCodeAt(end)) ? end - 1 : end;
}

export function startOfTail(text: string, room: Room): number {
	const start = text.length - fitting(text.length, (index) => text.charCodeAt(text.length - 1 - index), room);
	return start > 0 && start < text.length && isLow(text.charCodeAt(start)) ? start + 1 : start;
}

export function fitsFenced(text: string, room: Room = RESULT_ROOM): boolean {
	const safe = fenceSafe(text);
	return endOfHead(safe, { ...room, chars: safe.length }) === safe.length;
}

export function endOfPart(text: string, room: Room = RESULT_ROOM, shown = (part: string) => part): number {
	const fits = (end: number) => fitsFenced(shown(text.slice(0, end)), room);
	let past = endOfHead(text, room);
	if (fits(past)) return past;
	let end = 0;
	while (past - end > 1) {
		const middle = (end + past) >> 1;
		if (fits(middle)) end = middle;
		else past = middle;
	}
	return end > 1 && isLow(text.charCodeAt(end)) ? end - 1 : end;
}
