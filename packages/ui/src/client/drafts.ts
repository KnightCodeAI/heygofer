import { type ThreadTarget, threadKey } from "./socket.ts";

export interface ChatDraft {
	text: string;
	files: File[];
	replyTo?: { id: string; text: string };
	quote?: string;
	paste?: { text: string; start: number; end: number };
}

export type PendingSends = { after?: string; rows: { id: string; text: string; at: number }[] };

export interface ChatDesk {
	draft: ChatDraft;
	pending?: PendingSends;
}

const CLEAR: ChatDesk = { draft: { text: "", files: [] } };

export const deskKey = (target: ThreadTarget, routineId?: string) =>
	routineId ? `routine:${routineId}` : threadKey(target);

export class ChatDesks {
	private readonly desks = new Map<string, ChatDesk>();
	private readonly listeners = new Set<() => void>();

	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	};

	read(key: string): ChatDesk {
		return this.desks.get(key) ?? CLEAR;
	}

	draft(key: string, change: (draft: ChatDraft) => Partial<ChatDraft>): void {
		const desk = this.read(key);
		this.write(key, { ...desk, draft: { ...desk.draft, ...change(desk.draft) } });
	}

	pending(key: string, change: (pending: PendingSends | undefined) => PendingSends | undefined): void {
		const desk = this.read(key);
		this.write(key, { ...desk, pending: change(desk.pending) });
	}

	putBack(key: string, unsent: ChatDraft): void {
		this.draft(key, (now) => ({
			text: [unsent.text, now.text].filter((part) => part.trim()).join("\n"),
			files: [...unsent.files, ...now.files],
			replyTo: now.replyTo ?? unsent.replyTo,
			quote: now.quote ?? unsent.quote,
		}));
	}

	get anyDraft(): boolean {
		return [...this.desks.values()].some(
			({ draft }) => draft.text.trim() !== "" || draft.files.length > 0 || draft.paste !== undefined,
		);
	}

	private write(key: string, desk: ChatDesk): void {
		this.desks.set(key, desk);
		for (const listener of this.listeners) listener();
	}
}
