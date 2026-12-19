import type { Models } from "@knightcode/ai";
import type { ModelRef } from "@heygofer/protocol";
import type { ContextView } from "@knightcode/durable";
import type { StoredNote } from "./notes.ts";
import type { NoteHit } from "./search.ts";

export type Helper = (system: string, user: string, signal?: AbortSignal) => Promise<string>;

export function modelHelper(models: Models, ref: ModelRef): Helper {
	return async (system, user, signal) => {
		const model = models.getModel(ref.provider, ref.modelId);
		if (!model) throw new Error("the memory model is unavailable");
		const reply = await models.completeSimple(
			model,
			{ systemPrompt: system, messages: [{ role: "user", content: user, timestamp: Date.now() }] },
			signal ? { signal } : {},
		);
		if (reply.stopReason === "error" || reply.stopReason === "aborted")
			throw new Error(reply.errorMessage ?? "the memory model failed");
		return reply.content
			.filter((block) => block.type === "text")
			.map((block) => block.text)
			.join("");
	};
}

export const RECALL_LIMIT = 5;
export const RECALL_ENTRY = "bots.recall";
export type RecallData = { notes: { name: string; version: number }[] };

const key = (name: string, version: number) => `${name}@${version}`;

export function notesInPrompt(view: ContextView): Set<string> {
	const held = new Set<string>();
	for (const entry of view.entries) {
		if (entry.kind !== RECALL_ENTRY) continue;
		for (const note of (entry.data as RecallData | undefined)?.notes ?? []) held.add(key(note.name, note.version));
	}
	return held;
}

export async function selectRecall(input: {
	message: string;
	candidates: NoteHit[];
	inPrompt: Set<string>;
	helper?: Helper;
}): Promise<string[]> {
	const candidates = input.candidates.filter((hit) => !input.inPrompt.has(key(hit.name, hit.version)));
	if (candidates.length === 0) return [];
	if (candidates.length <= RECALL_LIMIT || !input.helper)
		return candidates.slice(0, RECALL_LIMIT).map((hit) => hit.name);
	try {
		const reply = await input.helper(
			"Pick the notes that would help answer the user's new message. Reply with their names, one per line, at most " +
				`${RECALL_LIMIT}, best first, or NONE.`,
			`Message:\n${input.message}\n\nNotes:\n${candidates.map((hit) => `- ${hit.name}: ${hit.description}`).join("\n")}`,
		);
		const names = new Set(candidates.map((hit) => hit.name));
		return [
			...new Set(
				reply
					.split("\n")
					.map((line) => line.replace(/^[-*\d.\s]+/, "").trim())
					.filter((name) => names.has(name)),
			),
		].slice(0, RECALL_LIMIT);
	} catch {
		return candidates.slice(0, RECALL_LIMIT).map((hit) => hit.name);
	}
}

const DAY = 86_400_000;

export function ageLabel(updatedAt: number, now = Date.now()): string | undefined {
	const age = now - updatedAt;
	if (age <= DAY) return undefined;
	const days = Math.floor(age / DAY);
	return `${days} ${days === 1 ? "day" : "days"} ago; verify before relying on it`;
}

const inBlock = (text: string) => text.replace(/<(\/?)recalled-notes/gi, "<$1recalled_notes");

export const STANDING_RULES_MAX = 8;
const STANDING_RULE_CHARS = 200;

export function standingRules(notes: readonly StoredNote[]): StoredNote[] {
	return notes
		.filter((note) => note.type === "preference" && note.quote && !note.outside && !note.pending)
		.slice(0, STANDING_RULES_MAX);
}

export function renderStandingRules(rules: readonly StoredNote[]): string {
	if (!rules.length) return "";
	const lines = rules.map((rule) => `- ${inBlock(rule.body.replace(/\s+/g, " ").slice(0, STANDING_RULE_CHARS))}`);
	return `<recalled-notes>\nThe owner's standing preferences, in force for this message too:\n${lines.join("\n")}\n</recalled-notes>`;
}

export function renderRecalled(notes: StoredNote[], now = Date.now()): string {
	const blocks = notes.map((note) => {
		const age = ageLabel(note.updatedAt, now);
		const outside = note.outside ? "; written while reading outside text" : "";
		return inBlock(`## ${note.name} (${note.type}${age ? `, ${age}` : ""}${outside})\n${note.body}`);
	});
	return `<recalled-notes>\n${blocks.join("\n\n")}\n</recalled-notes>`;
}
