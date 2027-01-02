import { applyImmutable, type Op } from "@knightcode/chord/delta";
import type { ConversationView, Entry } from "@heygofer/protocol";

export interface FrameText {
	kind: "view" | "ops";
	frame: string;
}

const EMPTY: ConversationView = { entries: [], running: false, hasEarlier: false };

export function viewOfFrames(frames: readonly FrameText[]): ConversationView {
	let view = EMPTY;
	for (const stored of frames) {
		const frame = JSON.parse(stored.frame) as { view?: ConversationView; ops?: Op[] };
		view = stored.kind === "view" ? frame.view! : applyImmutable(view, frame.ops!);
	}
	return view;
}

export function sinceCleared(view: ConversationView, clearedAt: number | undefined): ConversationView {
	if (clearedAt === undefined) return view;
	const entries = view.entries.filter((entry) => entry.createdAt >= clearedAt);
	if (entries.length === view.entries.length) return view;
	const { from: _earlier, ...kept } = view;
	return { ...kept, entries, hasEarlier: false };
}

export const routineEntries = (entries: readonly Entry[], routine: { id: string }): Entry[] =>
	entries.filter(
		(entry) =>
			(entry.kind === "routine-run" && entry.routineId === routine.id) ||
			(entry.kind === "message" && entry.routineId === routine.id),
	);
