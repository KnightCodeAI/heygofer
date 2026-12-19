import { type ThreadTarget, threadKey } from "./socket.ts";

export interface ChatDraft {
	text: string;
	files: File[];
	replyTo?: { id: string; text: string };
	quote?: string;
	paste?: { text: string; start: number; end: number };
	setup?: boolean;
}

export type WaitingRow = {
	id: string;
	text: string;
	at: number;
	seen?: string;
	seenAt?: number;
	stored?: boolean;
	stopped?: boolean;
};

export interface ChatDesk {
	draft: ChatDraft;
	pending?: readonly WaitingRow[];
	uploading?: readonly (readonly string[])[];
}

const NONE: readonly WaitingRow[] = [];
const CLEAR: ChatDesk = { draft: { text: "", files: [] } };

export const deskKey = (target: ThreadTarget, routineId?: string) =>
	routineId ? `${threadKey(target)}:routine:${routineId}` : threadKey(target);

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

	pending(key: string, change: (rows: readonly WaitingRow[]) => readonly WaitingRow[]): void {
		const desk = this.read(key);
		this.write(key, { ...desk, pending: change(desk.pending ?? NONE) });
	}

	forgetPending(chat: string): void {
		for (const key of this.keysOf(chat)) this.pending(key, () => NONE);
	}

	stopPending(chat: string): void {
		for (const key of this.keysOf(chat))
			this.pending(key, (rows) => rows.map((row) => ({ ...row, stopped: true as const })));
	}

	giveBack(key: string, dropped: readonly WaitingRow[]): void {
		const ids = new Set(dropped.map((row) => row.id));
		const rows = (this.read(key).pending ?? NONE).filter((row) => ids.has(row.id));
		if (rows.length === 0) return;
		this.pending(key, (now) => now.filter((row) => !ids.has(row.id)));
		this.putBack(key, { text: rows.map((row) => row.text).join("\n"), files: [] });
	}

	async whileUploading<T>(key: string, names: readonly string[], work: () => Promise<T>): Promise<T> {
		const change = (how: (now: readonly (readonly string[])[]) => readonly (readonly string[])[]) => {
			const desk = this.read(key);
			this.write(key, { ...desk, uploading: how(desk.uploading ?? []) });
		};
		change((now) => [...now, names]);
		try {
			return await work();
		} finally {
			change((now) => now.filter((one) => one !== names));
		}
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

	private keysOf(chat: string): string[] {
		return [...this.desks.keys()].filter((key) => key === chat || key.startsWith(`${chat}:`));
	}

	private write(key: string, desk: ChatDesk): void {
		this.desks.set(key, desk);
		for (const listener of this.listeners) listener();
	}
}
