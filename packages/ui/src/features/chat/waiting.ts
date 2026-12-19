import type { ConversationView, Entry } from "@heygofer/protocol";
import type { WaitingRow } from "../../client/drafts.ts";

const since = (entries: readonly Entry[], { seen }: WaitingRow) =>
	entries.slice(entries.findIndex((entry) => entry.id === seen) + 1);

const arrived = (entries: readonly Entry[], row: WaitingRow) =>
	since(entries, row).some(
		(entry) =>
			entry.kind === "message" &&
			entry.role === "user" &&
			!entry.from &&
			(entry.sentAs === undefined ? entry.text === row.text : entry.sentAs === row.id),
	);

export const lastSeen = (entries: readonly Entry[] = []): string | undefined =>
	entries.findLast((entry) => !(entry.kind === "message" && entry.streaming))?.id;

export const notArrived = (entries: readonly Entry[], rows: readonly WaitingRow[]): readonly WaitingRow[] =>
	rows.slice(rows.findLastIndex((row) => arrived(entries, row)) + 1);

export function waitingRows(view: ConversationView | undefined, rows: readonly WaitingRow[]): readonly WaitingRow[] {
	if (!view) return rows.filter((row) => !row.stored);
	const movedOn = (row: WaitingRow) =>
		(row.seen !== undefined && !view.entries.some((entry) => entry.id === row.seen)) ||
		since(view.entries, row).some((entry) => entry.kind === "message" && entry.role === "assistant");
	return notArrived(view.entries, rows).filter((row) => !row.stored || view.running || !movedOn(row));
}
