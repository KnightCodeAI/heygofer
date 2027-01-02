import { type BeatKind, beatPrompt, cleanBeat, dueBeat, generalAck, repeats } from "@heygofer/core/threads";
import { AccountState } from "@heygofer/core/account";
import { onOwnersComputer, SettingsStore } from "@heygofer/core/bots";
import type { Sql } from "@heygofer/ports";
import type { ConversationView, ModelRef } from "@heygofer/protocol";

export const BEAT_ID_PREFIX = "beat-";

export interface QuickUpdatesDeps {
	name: string;
	purpose?: string;
	view(): ConversationView;
	write(prompt: string): Promise<string>;
	post(id: string, text: string, createdAt: number): Promise<void>;
	recentAcks: string[];
	now?: () => number;
	tickMs?: number;
}

export async function quickUpdatesModel(sql: Sql, accountId: string, botId: string): Promise<ModelRef | undefined> {
	const { quickUpdates, helperModels } = await new AccountState(sql, accountId).profile();
	if (quickUpdates === false) return undefined;
	const { model: turns } = await new SettingsStore(sql, accountId, botId).read();
	const model = helperModels.updates ?? turns;
	return model && onOwnersComputer(model) && model.provider === turns?.provider ? undefined : model;
}

export function watchQuickUpdates(deps: QuickUpdatesDeps): () => void {
	const now = deps.now ?? Date.now;
	const started = now();
	const first = deps.view();
	const before = new Set(first.entries.map((entry) => entry.id));
	let ask = "";
	let askedAt: number | undefined;
	for (const entry of [...first.entries].reverse()) {
		if (entry.kind !== "message") continue;
		if (entry.role === "assistant" && entry.text.trim() !== "") break;
		if (entry.role === "user") {
			ask = entry.text;
			askedAt = entry.createdAt;
			break;
		}
	}
	const sent: BeatKind[] = [];
	const said: string[] = [];
	const steps: string[] = [];
	let lastSaidAt = started;
	let writing = false;
	let stopped = false;
	let botSpokeCount = 0;
	let ackSaidGoal = false;

	const tick = async () => {
		if (stopped || writing) return;
		const view = deps.view();
		const activity = view.activity?.trim();
		if (activity && steps.at(-1) !== activity) steps.push(activity);
		const spoke = view.entries.filter(
			(entry) =>
				!before.has(entry.id) &&
				!entry.id.startsWith(BEAT_ID_PREFIX) &&
				entry.kind === "message" &&
				entry.role === "assistant" &&
				entry.text.trim() !== "",
		).length;
		if (spoke !== botSpokeCount) {
			botSpokeCount = spoke;
			lastSaidAt = now();
		}
		const kind = dueBeat({
			elapsedMs: now() - started,
			quietMs: now() - lastSaidAt,
			working: steps.length > 0,
			botSpoke: botSpokeCount > 0,
			sent,
			ackSaidGoal,
			ask,
		});
		if (!kind) return;
		sent.push(kind);
		writing = true;
		try {
			const reply = await deps.write(
				beatPrompt(kind, {
					name: deps.name,
					...(deps.purpose ? { purpose: deps.purpose } : {}),
					ask,
					steps,
					said,
					minutes: Math.max(1, Math.round((now() - started) / 60_000)),
				}),
			);
			const cleaned = cleanBeat(kind, reply);
			if (!cleaned || stopped) return;
			const text = cleaned === "GENERAL" ? generalAck(deps.recentAcks) : cleaned;
			if (cleaned === "GENERAL") {
				deps.recentAcks.push(text);
				if (deps.recentAcks.length > 5) deps.recentAcks.shift();
			}
			const latest = deps.view();
			const spokeSince = latest.entries.some(
				(entry) =>
					!before.has(entry.id) &&
					!entry.id.startsWith(BEAT_ID_PREFIX) &&
					entry.kind === "message" &&
					entry.role === "assistant" &&
					entry.text.trim() !== "",
			);
			if ((kind !== "milestone" && spokeSince) || !latest.running) return;
			if (repeats(text, said)) return;
			if (kind === "ack" && cleaned !== "GENERAL") ackSaidGoal = true;
			await deps.post(
				`${BEAT_ID_PREFIX}${crypto.randomUUID()}`,
				text,
				kind === "ack" && askedAt !== undefined ? askedAt + 1 : now(),
			);
			said.push(text);
			lastSaidAt = now();
		} catch {
		} finally {
			writing = false;
		}
	};
	const timer = setInterval(() => void tick(), deps.tickMs ?? 500);
	(timer as { unref?: () => void }).unref?.();
	return () => {
		stopped = true;
		clearInterval(timer);
	};
}
