import { ApiError, type ClientFrame } from "@heygofer/protocol";

export type SubmitFrame = Extract<ClientFrame, { type: "submit" }>;
export type SentWith = { files?: string[]; replyTo?: { id: string; text: string } };
export type UnsentMessage = { frame: SubmitFrame; at: number; sentWith?: SentWith };
type Refused = { refused: string; at: number };

const PREFIX = "kb.unsent:";
export const UNKNOWN_ACCOUNT = "";
export const SEND_WITHIN_MS = 24 * 60 * 60_000;
export const LATE = "late";
export const wasTooLate = (error: unknown) => error instanceof ApiError && error.code === LATE;
export const REFUSED_ELSEWHERE = "refused_elsewhere";
export const wasRefusedElsewhere = (error: unknown) => error instanceof ApiError && error.code === REFUSED_ELSEWHERE;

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
		return this.read(accountId).filter((one) => "frame" in one);
	}

	add(accountId: string, frame: SubmitFrame, at: number, sentWith?: SentWith): void {
		const kept = this.read(accountId);
		if (kept.some((one) => "frame" in one && one.frame.requestId === frame.requestId)) return;
		this.write(accountId, [...kept, { frame, at, ...(sentWith ? { sentWith } : {}) }]);
	}

	claim(accountId: string): void {
		for (const { frame, at, sentWith } of this.list(UNKNOWN_ACCOUNT)) this.add(accountId, frame, at, sentWith);
		this.write(UNKNOWN_ACCOUNT, []);
	}

	remove(accountId: string, requestId: string): void {
		const kept = this.read(accountId);
		const left = kept.filter((one) => !("frame" in one) || one.frame.requestId !== requestId);
		if (left.length < kept.length) this.write(accountId, left);
	}

	refuse(accountId: string, requestId: string): void {
		const now = Date.now();
		const left = this.read(accountId).filter((one) =>
			"frame" in one ? one.frame.requestId !== requestId : now - one.at < SEND_WITHIN_MS,
		);
		this.write(accountId, [...left, { refused: requestId, at: now }]);
	}

	refused(accountId: string): Set<string> {
		return new Set(this.read(accountId).flatMap((one) => ("refused" in one ? [one.refused] : [])));
	}

	forget(): void {
		if (!this.storage) return;
		for (const key of Object.keys(this.storage)) if (key.startsWith(PREFIX)) this.storage.removeItem(key);
	}

	private read(accountId: string): (UnsentMessage | Refused)[] {
		try {
			const kept: unknown = JSON.parse(this.storage?.getItem(PREFIX + accountId) ?? "[]");
			return Array.isArray(kept)
				? kept.filter((one) => one?.frame?.type === "submit" || typeof one?.refused === "string")
				: [];
		} catch {
			return [];
		}
	}

	private write(accountId: string, messages: readonly (UnsentMessage | Refused)[]): void {
		try {
			if (messages.length > 0) this.storage?.setItem(PREFIX + accountId, JSON.stringify(messages));
			else this.storage?.removeItem(PREFIX + accountId);
		} catch {}
	}
}
