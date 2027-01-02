import { ApiError, type Entry } from "@heygofer/protocol";
import { type ThreadTarget, threadKey } from "./socket.ts";
import { REFUSED_ELSEWHERE, type UnsentMessage, wasTooLate } from "./unsent.ts";

export interface ChatDraft {
	text: string;
	files: File[];
	missing?: readonly string[];
	replyTo?: { id: string; text: string };
	quote?: { id: string; text: string };
	paste?: { text: string; start: number; end: number };
	setup?: boolean;
}

export type WaitingRow = { id: string; text: string; at: number; seen?: string; seenAt?: number; stored?: boolean };

export interface ChatDesk {
	draft: ChatDraft;
	pending?: readonly WaitingRow[];
	uploading?: readonly (readonly string[])[];
}

const NONE: readonly WaitingRow[] = [];
const CLEAR: ChatDesk = { draft: { text: "", files: [] } };

export const deskKey = (target: ThreadTarget, routineId?: string) =>
	routineId ? `${threadKey(target)}:routine:${routineId}` : threadKey(target);

const toldOf = (entry: Entry): readonly string[] =>
	entry.kind === "event" ? (entry.unread ?? []) : entry.kind === "message" && entry.sentAs ? [entry.sentAs] : [];

export class ChatDesks {
	private readonly desks = new Map<string, ChatDesk>();
	private readonly listeners = new Set<() => void>();
	private readonly unheard = new Map<string, { key: string; draft: ChatDraft; inBox?: boolean }>();
	private readonly heard = new Set<string>();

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
		const ofChat = (key: string) => key === chat || key.startsWith(`${chat}:`);
		for (const key of this.desks.keys()) if (ofChat(key)) this.pending(key, () => NONE);
		for (const [id, { key }] of this.unheard) if (ofChat(key)) this.unheard.delete(id);
	}

	sent(id: string, key: string, draft: ChatDraft): void {
		this.unheard.set(id, { key, draft });
	}

	refused(id: string, error: unknown): "arrived" | "not sent" {
		if (wasTooLate(error)) return this.heard.has(id) ? "arrived" : "not sent";
		this.unheard.delete(id);
		return "not sent";
	}

	hears(entries: readonly Entry[]): boolean {
		return this.unheard.size > 0 && entries.some((entry) => toldOf(entry).some((id) => this.unheard.has(id)));
	}

	hear(entries: readonly Entry[]): void {
		for (const entry of entries.toReversed())
			for (const id of toldOf(entry).toReversed()) {
				const own = this.unheard.get(id);
				if (!own) continue;
				this.unheard.delete(id);
				this.heard.add(id);
				this.pending(own.key, (rows) => rows.filter((row) => row.id !== id));
				if (own.inBox) this.takeBack(own.key, own.draft, entry);
				else if (entry.kind === "event") this.putBack(own.key, own.draft);
			}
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

	async restore({ frame, at, sentWith }: UnsentMessage, delivered: Promise<void> | undefined): Promise<void> {
		const key = deskKey(frame as ThreadTarget, frame.routineId);
		const { requestId: id, text } = frame;
		const missing = sentWith?.files ?? frame.attachments?.map((_, index) => `file ${index + 1}`);
		const draft: ChatDraft = this.unheard.get(id)?.draft ?? {
			text,
			files: [],
			...(missing?.length ? { missing } : {}),
			...(sentWith?.replyTo ? { replyTo: sentWith.replyTo } : {}),
			...(frame.quote ? { quote: { id: frame.quoteOf ?? "", text: frame.quote } } : {}),
			...(frame.setup ? { setup: true } : {}),
		};
		if (!delivered) {
			if (this.heard.has(id)) return;
			this.unheard.set(id, { key, draft, inBox: true });
			return this.putBack(key, draft);
		}
		this.sent(id, key, draft);
		if (text) this.pending(key, (rows) => [...rows, { id, text, at }]);
		try {
			await delivered;
			this.pending(key, (rows) => rows.map((row) => (row.id === id ? { ...row, stored: true } : row)));
		} catch (error) {
			this.pending(key, (rows) => rows.filter((row) => row.id !== id));
			if (this.refused(id, error) === "arrived") return;
			if (error instanceof ApiError && error.code === REFUSED_ELSEWHERE) return;
			if (!wasTooLate(error)) this.putBack(key, draft);
			throw error;
		}
	}

	putBack(key: string, unsent: ChatDraft): void {
		this.draft(key, (now) => ({
			text: [unsent.text, now.text].filter((part) => part.trim()).join("\n"),
			files: [...unsent.files, ...now.files],
			...(unsent.missing ? { missing: [...unsent.missing, ...(now.missing ?? [])] } : {}),
			replyTo: now.replyTo ?? unsent.replyTo,
			quote: now.quote ?? unsent.quote,
			...(unsent.setup ? { setup: true } : {}),
		}));
	}

	private takeBack(key: string, { text, files, missing, replyTo, quote, setup }: ChatDraft, heard: Entry): void {
		if (heard.kind !== "message" || this.read(key).draft.text !== text) return;
		this.draft(key, (now) => ({
			text: "",
			files: now.files.filter((file) => !files.includes(file)),
			missing: now.missing?.filter((name) => !missing?.includes(name)),
			...(now.replyTo?.id === replyTo?.id ? { replyTo: undefined } : {}),
			...(now.quote?.text === quote?.text && now.quote?.id === quote?.id ? { quote: undefined } : {}),
			...(setup ? { setup: false } : {}),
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
