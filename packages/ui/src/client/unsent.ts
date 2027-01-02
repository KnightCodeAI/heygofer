import { ApiError, type ClientFrame } from "@heygofer/protocol";

export type SubmitFrame = Extract<ClientFrame, { type: "submit" }>;
export type SentWith = { files?: string[]; replyTo?: { id: string; text: string } };
export type UnsentMessage = { frame: SubmitFrame; at: number; sentWith?: SentWith };

const PREFIX = "kb.unsent:";
export const SEND_WITHIN_MS = 24 * 60 * 60_000;
export const LATE = "late";
export const wasTooLate = (error: unknown) => error instanceof ApiError && error.code === LATE;

function deviceStorage(): Storage | undefined {
	try {
		return localStorage;
	} catch {
		return undefined;
	}
}

export class UnsentMessages {
	private readonly storage: Storage | undefined;

	constructor(storage = deviceStorage()) {
		this.storage = storage;
	}

	list(accountId: string): UnsentMessage[] {
		try {
			const kept: unknown = JSON.parse(this.storage?.getItem(PREFIX + accountId) ?? "[]");
			return Array.isArray(kept) ? kept.filter((one: UnsentMessage) => one?.frame?.type === "submit") : [];
		} catch {
			return [];
		}
	}

	add(accountId: string, frame: SubmitFrame, at: number, sentWith?: SentWith): void {
		const kept = this.list(accountId);
		if (kept.some((one) => one.frame.requestId === frame.requestId)) return;
		this.write(accountId, [...kept, { frame, at, ...(sentWith ? { sentWith } : {}) }]);
	}

	remove(accountId: string, requestId: string): void {
		const kept = this.list(accountId);
		const left = kept.filter((one) => one.frame.requestId !== requestId);
		if (left.length < kept.length) this.write(accountId, left);
	}

	forget(): void {
		if (!this.storage) return;
		for (const key of Object.keys(this.storage)) if (key.startsWith(PREFIX)) this.storage.removeItem(key);
	}

	private write(accountId: string, messages: readonly UnsentMessage[]): void {
		try {
			if (messages.length > 0) this.storage?.setItem(PREFIX + accountId, JSON.stringify(messages));
			else this.storage?.removeItem(PREFIX + accountId);
		} catch {}
	}
}
