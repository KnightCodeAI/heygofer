import { GITHUB_EVENTS, type RoutineRunEntry, type RoutineRunSource } from "@heygofer/protocol";
import type { EntryRecord } from "@knightcode/durable";

export const ROUTINE_RUN_ENTRY = "bots.routine-run";

export type RoutineRunData = {
	routineId: string;
	requestId: string;
	name: string;
	source: RoutineRunSource;
	appId?: string;
	title: string;
	prompt: string;
	event?: string;
};

export const shownRuns = (entries: readonly EntryRecord[]): string[] =>
	entries.flatMap((entry) => {
		const id = entry.kind === ROUTINE_RUN_ENTRY && (entry.data as Partial<RoutineRunData> | undefined)?.requestId;
		return id ? [id] : [];
	});

export type RoutineRunShown = Pick<RoutineRunEntry, "routineId" | "name" | "source" | "title" | "prompt"> &
	Partial<Pick<RoutineRunEntry, "appId" | "event">>;

export function routineRunShown(data: RoutineRunData): RoutineRunShown {
	const event = typeof data.event === "string" ? data.event.trim() : "";
	return {
		routineId: data.routineId,
		name: data.name,
		source: data.source,
		title: data.title,
		prompt: data.prompt.trim(),
		...(data.appId ? { appId: data.appId } : {}),
		...(event ? { event } : {}),
	};
}

export function githubTitle(event: string, repo: string, number?: number): string {
	const label = GITHUB_EVENTS.find(([name]) => name === event)?.[1] ?? event;
	const [what, ...verb] = label.split(" ");
	const where = repo ? ` in ${repo}` : "";
	if (number !== undefined && what === "PR") return `PR #${number} ${verb.join(" ")}${where}`;
	return `${label}${number !== undefined ? ` #${number}` : ""}${where}`;
}

export function slackTitle(line: string): string {
	const said = /^(\w+) by (.+?) in (\S*)$/.exec(line);
	if (!said) return "Received a message on Slack";
	const [, kind, who, where] = said;
	const place = where ? ` in ${where}` : "";
	if (kind === "mention") return `${who} mentioned it${place}`;
	if (kind === "reaction") return `${who} reacted${place}`;
	return `${who} posted${place}`;
}
