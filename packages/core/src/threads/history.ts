import { applyImmutable, type Op } from "@knightcode/chord/delta";
import type { ConversationView } from "@heygofer/protocol";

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
	return entries.length === view.entries.length ? view : { ...view, entries, hasEarlier: false };
}

export function historyPage(view: ConversationView, before?: string, limit = 50): ConversationView {
	const end = before ? view.entries.findIndex((entry) => entry.id === before) : view.entries.length;
	const stop = end < 0 ? view.entries.length : end;
	const start = Math.max(0, stop - limit);
	return { entries: view.entries.slice(start, stop), running: view.running, hasEarlier: view.hasEarlier || start > 0 };
}

export function routineConversation(view: ConversationView, routine: { id: string }): ConversationView {
	return {
		...view,
		entries: view.entries.filter(
			(entry) =>
				(entry.kind === "routine-run" && entry.routineId === routine.id) ||
				(entry.kind === "message" && (entry.routineId ?? entry.aboutRoutineId) === routine.id),
		),
	};
}
