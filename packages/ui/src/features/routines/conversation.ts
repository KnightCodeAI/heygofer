import type { ConversationView, Entry } from "@heygofer/protocol";

export interface RoutineRef {
	id: string;
	name: string;
}

export function inRoutine(entry: Entry, routine: RoutineRef): boolean {
	if (entry.kind === "routine-run") return entry.routineId === routine.id;
	return entry.kind === "message" && (entry.routineId ?? entry.aboutRoutineId) === routine.id;
}

export function chatOnly(entries: readonly Entry[]): Entry[] {
	return entries.filter((entry) => !(entry.kind === "message" && entry.routineId));
}

export function routineEntries(live: readonly Entry[], earlier: readonly Entry[], routine: RoutineRef): Entry[] {
	const byId = new Map<string, Entry>();
	for (const entry of earlier) if (inRoutine(entry, routine)) byId.set(entry.id, entry);
	for (const entry of live) if (inRoutine(entry, routine)) byId.set(entry.id, entry);
	return [...byId.values()]
		.map((entry, index) => ({ entry, index }))
		.sort((a, b) => a.entry.createdAt - b.entry.createdAt || a.index - b.index)
		.map(({ entry }) => entry);
}

export function repliesAfter(entries: readonly Entry[], runId: string): number {
	const at = entries.findIndex((entry) => entry.id === runId);
	const run = entries[at];
	if (run?.kind !== "routine-run" || !run.routineId) return 0;
	let count = 0;
	for (const entry of entries.slice(at + 1)) {
		if (entry.kind === "routine-run" && entry.routineId === run.routineId) break;
		if (entry.kind === "message" && entry.routineId === run.routineId && !entry.streaming) count++;
	}
	return count;
}

export function busyInRoutine(view: ConversationView | undefined, routine: RoutineRef): boolean {
	if (!view?.running) return false;
	for (const entry of [...view.entries].reverse()) {
		if (entry.kind === "routine-run") return inRoutine(entry, routine) && entry.status === "running";
		if (entry.kind === "message" && entry.role === "user") return entry.routineId === routine.id;
	}
	return false;
}

export function answeringInRoutine(view: ConversationView): boolean {
	for (const entry of [...view.entries].reverse()) {
		if (entry.kind === "routine-run") return false;
		if (entry.kind === "message" && entry.role === "user") return entry.routineId !== undefined;
	}
	return false;
}

export function runOfLastAnswer(entries: readonly Entry[]): Map<string, string> {
	const runs = new Map<string, string>();
	for (const entry of entries) {
		if (entry.kind !== "routine-run" || entry.status === "quiet") continue;
		const last = entry.messages.at(-1);
		if (!last || last.streaming) continue;
		runs.set(entry.id.startsWith("alongside-") ? `${entry.id}:${last.id}` : last.id, entry.id);
	}
	return runs;
}
