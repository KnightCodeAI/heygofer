import type { Entry } from "@heygofer/protocol";
import type { WaitingRow } from "../../client/drafts.ts";

type Said = Extract<Entry, { kind: "message" }>;

const ownWords = (entry: Entry): entry is Said => entry.kind === "message" && entry.role === "user" && !entry.from;

const since = (entries: readonly Entry[], { seen }: WaitingRow) =>
	entries.slice(entries.findIndex((entry) => entry.id === seen) + 1);

const arrived = (entries: readonly Entry[], row: WaitingRow) =>
	entries.some((entry) => ownWords(entry) && entry.sentAs === row.id) ||
	since(entries, row).some((entry) => ownWords(entry) && entry.sentAs === undefined && entry.text === row.text);

const startedOver = (entries: readonly Entry[], { seenAt }: WaitingRow) =>
	seenAt !== undefined && !entries.some((entry) => entry.createdAt <= seenAt);

const answeredSince = (entries: readonly Entry[], row: WaitingRow) =>
	since(entries, row).some((entry) => entry.kind === "message" && entry.role === "assistant");

export function lastSeen(entries: readonly Entry[] = []): Pick<WaitingRow, "seen" | "seenAt"> {
	const last = entries.findLast((entry) => !(entry.kind === "message" && entry.streaming));
	return last ? { seen: last.id, seenAt: last.createdAt } : {};
}

export const droppedByStop = (entries: readonly Entry[], busy: boolean, rows: readonly WaitingRow[]) =>
	busy ? [] : rows.filter((row) => row.stopped && row.stored && !arrived(entries, row));

export function stillWaiting(
	entries: readonly Entry[],
	busy: boolean,
	rows: readonly WaitingRow[],
): readonly WaitingRow[] {
	const newest = lastSeen(entries);
	const done = (row: WaitingRow) =>
		arrived(entries, row) ||
		(row.stored && (startedOver(entries, row) || (!busy && (row.stopped || answeredSince(entries, row)))));
	const kept = rows
		.map((row) => (row.seen === undefined && newest.seen !== undefined ? { ...row, ...newest } : row))
		.filter((row) => !done(row));
	return kept.length === rows.length && kept.every((row, index) => row === rows[index]) ? rows : kept;
}
