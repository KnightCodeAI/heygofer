import type { Entry, RoutineRunEntry } from "@heygofer/protocol";
import { dateFormat } from "../../framework/time.ts";

export type Place = "single" | "first" | "middle" | "last";

export type BotMessageEntry = Extract<Entry, { kind: "bot-message" }>;

export type Row =
	| { kind: "day"; key: string; at: number }
	| { kind: "entry"; key: string; entry: Entry; place: Place; run?: BotMessageEntry[]; runs?: RoutineRunEntry[] };

export const STAMP_GAP_MS = 30 * 60_000;

const answersOf = new WeakMap<RoutineRunEntry, Entry[]>();

function runAnswers(run: RoutineRunEntry): Entry[] {
	const known = answersOf.get(run);
	if (known) return known;
	const answers = run.messages.map((message): Entry => ({
		kind: "message",
		id: message.streaming || run.id.startsWith("alongside-") ? `${run.id}:${message.id}` : message.id,
		role: "assistant",
		text: message.text,
		createdAt: message.createdAt || run.createdAt,
		...(message.streaming ? { streaming: true } : {}),
	}));
	answersOf.set(run, answers);
	return answers;
}

export function withRunAnswers(entries: readonly Entry[]): Entry[] {
	return entries.flatMap((entry): Entry[] =>
		entry.kind !== "routine-run" || entry.status === "quiet" ? [entry] : [entry, ...runAnswers(entry)],
	);
}

export function layoutEntries(all: readonly Entry[], timeZone?: string): Row[] {
	const entries = withRunAnswers(all);
	const dayOf = dateFormat("date", timeZone);
	const rows: Row[] = [];
	const stampBefore = (index: number) =>
		index === 0 ||
		entries[index]!.createdAt - entries[index - 1]!.createdAt > STAMP_GAP_MS ||
		dayOf.format(entries[index]!.createdAt) !== dayOf.format(entries[index - 1]!.createdAt);
	for (const [index, entry] of entries.entries()) {
		if (stampBefore(index)) rows.push({ kind: "day", key: `day-${entry.id}`, at: entry.createdAt });
		const last = rows.at(-1);
		if (entry.kind === "bot-message") {
			if (last?.kind === "entry" && last.run) last.run.push(entry);
			else rows.push({ kind: "entry", key: entry.id, entry, place: "single", run: [entry] });
			continue;
		}
		if (entry.kind === "routine-run") {
			const quiet = entry.status === "quiet";
			const same =
				last?.kind === "entry" && entry.routineId !== undefined && last.runs?.[0]?.routineId === entry.routineId;
			if (quiet && same) last.runs!.push(entry);
			else rows.push({ kind: "entry", key: entry.id, entry, place: "single", ...(quiet ? { runs: [entry] } : {}) });
			continue;
		}
		const joinsPrevious = index > 0 && sameSpeaker(entries[index - 1]!, entry) && !stampBefore(index);
		const joinsNext = index < entries.length - 1 && sameSpeaker(entry, entries[index + 1]!) && !stampBefore(index + 1);
		const place: Place = joinsPrevious ? (joinsNext ? "middle" : "last") : joinsNext ? "first" : "single";
		rows.push({ kind: "entry", key: entry.id, entry, place });
	}
	return rows;
}

function sameSpeaker(a: Entry, b: Entry): boolean {
	return a.kind === "message" && b.kind === "message" && a.role === b.role && a.botId === b.botId && a.from === b.from;
}

export function bubblePlaces(place: Place, bubbles: readonly boolean[]): Place[] {
	const joinedAbove = place === "middle" || place === "last";
	const joinedBelow = place === "first" || place === "middle";
	return bubbles.map((bubble, index) => {
		if (!bubble) return "single";
		const above = index === 0 ? joinedAbove : bubbles[index - 1]!;
		const below = index === bubbles.length - 1 ? joinedBelow : bubbles[index + 1]!;
		return above ? (below ? "middle" : "last") : below ? "first" : "single";
	});
}
