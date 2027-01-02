import {
	ApiError,
	type ClientFrame,
	type ConversationView,
	decodeFrame,
	encodeFrame,
	type Reaction,
	type ServerEvent,
	type ServerFrame,
	type WebSocketLike,
} from "@heygofer/protocol";
import { applyImmutable } from "@knightcode/chord/delta";
import { type ShownChat, type Kept, keptOf, shownOf, withFound, withPage, withReactions } from "./older-messages.ts";
import { getPrefs } from "../framework/prefs.ts";
import {
	LATE,
	REFUSED_ELSEWHERE,
	SEND_WITHIN_MS,
	type SentWith,
	UNKNOWN_ACCOUNT,
	type UnsentMessage,
	UnsentMessages,
} from "./unsent.ts";

export type ThreadTarget = { botId: string } | { groupId: string };

type Watch = {
	target: ThreadTarget;
	version?: number;
	live?: ConversationView;
	kept: Kept;
	view?: ShownChat;
	listeners: Set<(view: ShownChat) => void>;
};

const OPEN = 1;
const RECONNECT_MS = [250, 500, 1_000, 2_000, 5_000];
export const ACK_MS = 10_000;
const SIGN_IN_ENDED = 4401;

type Once = "stop" | "retry";
const isWatch = (type: string) => type === "subscribe" || type === "unsubscribe";
const isOnce = (type: string): type is Once => type === "stop" || type === "retry";

type Acked = Extract<ClientFrame, { type: "submit" | "answer" }>;
const isAcked = (frame: ClientFrame): frame is Acked => frame.type === "submit" || frame.type === "answer";
type Waiting = { frame: Acked; at: number; sentWith?: SentWith; accept: () => void; refuse: (error: ApiError) => void };

const isLate = (at: number) => Date.now() - at > SEND_WITHIN_MS;
const TOO_LATE = "Your message waited for more than a day. It may not have been sent.";
const OTHER_ACCOUNT = "Another account is signed in now. Your message may not have been sent.";

const REFUSED = { submit: "Your message was not accepted.", answer: "Your answer was not accepted." };
const BECAUSE: Record<string, string> = {
	not_found: "This chat no longer exists.",
	bad_frame: "It cannot be sent as it is.",
	held: "The last line in the chat says why.",
};
const refusal = (type: Acked["type"], code: string) =>
	new ApiError(400, code, `${REFUSED[type]} ${BECAUSE[code] ?? "Try again."}`);

export const threadKey = (target: ThreadTarget) =>
	"botId" in target ? `bot:${target.botId}` : `group:${target.groupId}`;

export class ThreadSocket {
	private readonly connect: () => WebSocketLike;
	private readonly ticket: () => Promise<string>;
	private socket?: WebSocketLike;
	private ready = false;
	private attempts = 0;
	private closed = false;
	private ended = false;
	private readonly lost = new Map<Once, "surely" | "maybe">();
	private lostUnsaid = false;
	private sentOnce: { type: Once; at: number }[] = [];
	private retryTimer: ReturnType<typeof setTimeout> | undefined;
	private readonly watches = new Map<string, Watch>();
	private readonly eventListeners = new Set<(event: ServerEvent) => void>();
	private readonly readyListeners = new Set<(resumed: boolean) => void>();
	private readonly downListeners = new Set<() => void>();
	private readonly signedOutListeners = new Set<() => void>();
	private wasReady = false;
	private readonly errorListeners = new Set<(code: string) => void>();
	private readonly queue: ClientFrame[] = [];
	private readonly pressedAt = new WeakMap<ClientFrame, number>();
	private readonly unacked = new Map<string, Waiting>();
	private readonly unsentMessages: UnsentMessages;
	private readonly keptListeners = new Set<(message: UnsentMessage, delivered?: Promise<void>) => void>();
	private accountId?: string;

	constructor(
		connect: () => WebSocketLike,
		ticket: () => Promise<string>,
		unsentMessages = new UnsentMessages(),
		accountId?: string,
	) {
		this.unsentMessages = unsentMessages;
		this.accountId = accountId;
		this.connect = connect;
		this.ticket = ticket;
	}

	watch(target: ThreadTarget, listener: (view: ShownChat) => void): () => void {
		const key = threadKey(target);
		let watch = this.watches.get(key);
		if (!watch) {
			watch = { target, kept: {}, listeners: new Set() };
			this.watches.set(key, watch);
			this.send({ type: "subscribe", ...target });
		} else if (watch.view) listener(watch.view);
		watch.listeners.add(listener);
		return () => {
			watch.listeners.delete(listener);
			if (watch.listeners.size > 0) return;
			this.watches.delete(key);
			this.send({ type: "unsubscribe", ...target });
		};
	}

	view(target: ThreadTarget): ShownChat | undefined {
		return this.watches.get(threadKey(target))?.view;
	}

	keepPage(target: ThreadTarget, before: string, page: ConversationView): void {
		this.keepShown(target, (kept, live) => withPage(kept, live, before, page));
	}

	keepFound(target: ThreadTarget, page: ConversationView): void {
		this.keepShown(target, (kept, live) => withFound(kept, live, page));
	}

	keepReactions(target: ThreadTarget, entryId: string, reactions: Reaction[]): void {
		this.keepShown(target, (kept) => withReactions(kept, entryId, reactions));
	}

	onEvent(listener: (event: ServerEvent) => void): () => void {
		this.eventListeners.add(listener);
		return () => this.eventListeners.delete(listener);
	}

	onDisconnect(listener: () => void): () => void {
		this.downListeners.add(listener);
		return () => this.downListeners.delete(listener);
	}

	get signedOut(): boolean {
		return this.ended;
	}

	get unsent(): { message: boolean; lost: Once[]; unsure: boolean } {
		return {
			message: this.unacked.size > 0,
			lost: [...this.lost.keys()],
			unsure: [...this.lost.values()].includes("maybe"),
		};
	}

	onSignedOut(listener: () => void): () => void {
		this.signedOutListeners.add(listener);
		return () => this.signedOutListeners.delete(listener);
	}

	onReady(listener: (resumed: boolean) => void): () => void {
		this.readyListeners.add(listener);
		return () => this.readyListeners.delete(listener);
	}

	onKept(listener: (message: UnsentMessage, delivered?: Promise<void>) => void): () => void {
		this.keptListeners.add(listener);
		return () => this.keptListeners.delete(listener);
	}

	onError(listener: (code: string) => void): () => void {
		this.errorListeners.add(listener);
		return () => this.errorListeners.delete(listener);
	}

	submit(
		target: ThreadTarget,
		text: string,
		extra: {
			attachments?: string[];
			replyTo?: string;
			quote?: string;
			quoteOf?: string;
			routineId?: string;
			setup?: boolean;
		} = {},
		sentWith?: SentWith,
	): { id: string; delivered: Promise<void> } {
		const requestId = crypto.randomUUID();
		const delivered = this.deliver(
			{
				type: "submit",
				...target,
				text,
				requestId,
				...extra,
				...(getPrefs().waitWhileBusy ? { later: true } : {}),
			},
			sentWith,
		);
		return { id: requestId, delivered };
	}

	stop(target: ThreadTarget): void {
		this.send({ type: "stop", ...target });
	}

	retry(target: ThreadTarget, entryId: string): void {
		this.send({ type: "retry", ...target, entryId });
	}

	answer(target: ThreadTarget, entryId: string, value: string): Promise<void> {
		return this.deliver({ type: "answer", ...target, entryId, value, requestId: crypto.randomUUID() });
	}

	close(): void {
		this.closed = true;
		this.ended = false;
		clearTimeout(this.retryTimer);
		this.retryTimer = undefined;
		const socket = this.socket;
		this.socket = undefined;
		this.ready = false;
		socket?.close();
	}

	reopen(): void {
		if (!this.closed) return;
		this.closed = false;
		this.ended = false;
		if (this.watches.size > 0 || this.queue.length > 0) void this.open();
	}

	resume(): void {
		if (this.ended) this.reopen();
	}

	private deliver(frame: Acked, sentWith?: SentWith): Promise<void> {
		if (frame.type === "submit") this.takeOverKept();
		const at = Date.now();
		const delivered = this.awaitAck(frame, at, sentWith);
		this.keep({ frame, at, sentWith });
		this.send(frame);
		return delivered;
	}

	private awaitAck(frame: Acked, at: number, sentWith?: SentWith): Promise<void> {
		return new Promise((accept, refuse) => {
			this.unacked.set(frame.requestId, { frame, at, sentWith, accept, refuse });
		});
	}

	private keep({ frame, at, sentWith }: Pick<Waiting, "frame" | "at" | "sentWith">): void {
		if (frame.type === "submit") this.unsentMessages.add(this.accountId ?? UNKNOWN_ACCOUNT, frame, at, sentWith);
	}

	private takeOverKept(): void {
		if (!this.accountId) return;
		this.unsentMessages.claim(this.accountId);
		const taken: Acked[] = [];
		let late = false;
		for (const message of this.unsentMessages.list(this.accountId)) {
			const { frame, at, sentWith } = message;
			if (this.unacked.has(frame.requestId)) continue;
			if (isLate(at)) {
				late = true;
				this.unsentMessages.remove(this.accountId, frame.requestId);
				this.tellKept(message);
			} else {
				taken.push(frame);
				this.tellKept(message, this.awaitAck(frame, at, sentWith));
			}
		}
		this.queueByTime(taken);
		if (late) for (const listener of this.errorListeners) listener(LATE);
	}

	private tellKept(message: UnsentMessage, delivered?: Promise<void>): void {
		for (const listener of this.keptListeners) listener(message, delivered);
	}

	private queueByTime(frames: readonly Acked[]): void {
		const writtenAt = (frame: ClientFrame) =>
			(isAcked(frame) ? this.unacked.get(frame.requestId)?.at : this.pressedAt.get(frame)) ?? Infinity;
		for (const frame of frames.toSorted((a, b) => writtenAt(a) - writtenAt(b)).toReversed()) {
			const earlier = this.queue.findLastIndex((other) => writtenAt(other) < writtenAt(frame));
			const firstToSend = this.queue.findIndex((other) => !isWatch(other.type));
			this.queue.splice(earlier >= 0 ? earlier + 1 : firstToSend >= 0 ? firstToSend : this.queue.length, 0, frame);
		}
	}

	private send(frame: ClientFrame): void {
		if (isOnce(frame.type)) this.pressedAt.set(frame, Date.now());
		this.queue.push(frame);
		if (!isWatch(frame.type)) this.resume();
		if (this.socket) this.flush();
		else if (!this.closed && this.retryTimer === undefined) void this.open();
	}

	private stillWanted(frame: ClientFrame): boolean {
		return !isAcked(frame) || this.unacked.has(frame.requestId);
	}

	private giveBackLate(): void {
		for (const { frame, at, sentWith } of this.unacked.values())
			if (frame.type === "submit" && isLate(at)) {
				const waiting = this.settled(frame.requestId);
				this.tellKept({ frame, at, sentWith });
				waiting?.refuse(new ApiError(400, LATE, TOO_LATE));
			}
	}

	private requeue(): void {
		this.giveBackLate();
		const waiting = this.queue.splice(0).filter((frame) => !isWatch(frame.type) && this.stillWanted(frame));
		for (const watch of this.watches.values())
			this.queue.push({ type: "subscribe", ...watch.target, since: watch.version });
		this.queue.push(...waiting);
		this.queueByTime([...this.unacked.values()].map(({ frame }) => frame).filter((frame) => !waiting.includes(frame)));
	}

	private flush(): void {
		const socket = this.socket;
		if (!this.ready || !socket || socket.readyState !== OPEN) return;
		const frames = this.queue.splice(0);
		for (const frame of frames) {
			socket.send(encodeFrame(frame));
			if (isOnce(frame.type)) this.sentOnce.push({ type: frame.type, at: performance.now() });
		}
		const waiting = frames.filter(isAcked).map((frame) => frame.requestId);
		if (waiting.length === 0) return;
		setTimeout(() => {
			if (socket === this.socket && waiting.some((id) => this.unacked.has(id))) {
				this.reconnect(socket);
				socket.close();
			}
		}, ACK_MS);
	}

	private async open(): Promise<void> {
		this.requeue();
		const socket = this.connect();
		this.socket = socket;
		this.ready = false;
		this.sentOnce = [];
		let started = false;
		const start = async () => {
			if (started) return;
			started = true;
			const ticket = await this.ticketInTime().catch((error: unknown) => {
				if (socket === this.socket && error instanceof ApiError && error.status === 401) this.endSession();
				return undefined;
			});
			if (socket === this.socket && ticket !== undefined) return socket.send(encodeFrame({ type: "auth", ticket }));
			this.reconnect(socket);
			socket.close();
		};
		socket.addEventListener("message", (event) => socket === this.socket && this.receive(String(event.data)));
		socket.addEventListener("close", ({ code }) => {
			if (socket === this.socket && code === SIGN_IN_ENDED)
				for (const { type, at } of this.sentOnce) if (performance.now() - at < ACK_MS) this.lose(type, "maybe");
			this.reconnect(socket);
		});
		socket.addEventListener("open", () => void start());
		if (socket.readyState === OPEN) await start();
	}

	private ticketInTime(): Promise<string> {
		return Promise.race([
			this.ticket(),
			new Promise<never>((_, reject) => setTimeout(() => reject(new Error("no ticket in time")), ACK_MS)),
		]);
	}

	private endSession(): void {
		this.close();
		this.unsentMessages.forget();
		this.ended = true;
		const dropped = this.queue.splice(0);
		this.queue.push(...dropped.filter(isAcked));
		for (const { type } of dropped) if (isOnce(type)) this.lose(type, "surely");
		this.lostUnsaid = false;
		for (const listener of this.signedOutListeners) listener();
	}

	private lose(type: Once, how: "surely" | "maybe"): void {
		if (!this.lost.has(type)) this.lost.set(type, how);
		this.lostUnsaid = true;
	}

	private reconnect(socket: WebSocketLike): void {
		if (this.closed || socket !== this.socket) return;
		this.socket = undefined;
		this.ready = false;
		const delay = RECONNECT_MS[Math.min(this.attempts++, RECONNECT_MS.length - 1)];
		this.retryTimer = setTimeout(() => {
			this.retryTimer = undefined;
			void this.open();
		}, delay);
		for (const listener of this.downListeners) listener();
	}

	private settled(requestId: string): Waiting | undefined {
		const waiting = this.unacked.get(requestId);
		this.unacked.delete(requestId);
		this.unsentMessages.remove(this.accountId ?? UNKNOWN_ACCOUNT, requestId);
		return waiting;
	}

	private signedIn(accountId: string): void {
		if (this.accountId !== undefined && this.accountId !== accountId) {
			for (const { frame } of this.unacked.values())
				this.settled(frame.requestId)?.refuse(new ApiError(400, "other_account", OTHER_ACCOUNT));
		}
		this.accountId = accountId;
		for (const id of this.unsentMessages.refused(accountId))
			if (this.unacked.has(id)) this.settled(id)?.refuse(refusal("submit", REFUSED_ELSEWHERE));
		this.queue.push(...this.queue.splice(0).filter((frame) => this.stillWanted(frame)));
		for (const waiting of this.unacked.values()) this.keep(waiting);
		this.takeOverKept();
	}

	private receive(text: string): void {
		let frame: ServerFrame;
		try {
			frame = decodeFrame(text) as ServerFrame;
		} catch {
			return;
		}
		if (frame.type === "ready") {
			this.ready = true;
			this.attempts = 0;
			if (this.lostUnsaid) for (const listener of this.errorListeners) listener("dropped");
			this.lostUnsaid = false;
			this.lost.clear();
			this.signedIn(frame.accountId);
			this.flush();
			const resumed = this.wasReady;
			this.wasReady = true;
			for (const listener of this.readyListeners) listener(resumed);
		} else if (frame.type === "event") for (const listener of this.eventListeners) listener(frame.event);
		else if (frame.type === "ack") {
			this.settled(frame.requestId)?.accept();
		} else if (frame.type === "error" && frame.requestId) {
			const waiting = this.settled(frame.requestId);
			if (!waiting) return;
			if (this.accountId && waiting.frame.type === "submit")
				this.unsentMessages.refuse(this.accountId, frame.requestId);
			waiting.refuse(refusal(waiting.frame.type, frame.code));
		} else if (frame.type === "error" && (frame.code === "dropped_stop" || frame.code === "dropped_retry")) {
			this.lose(frame.code === "dropped_stop" ? "stop" : "retry", "surely");
		} else if (frame.type === "error") {
			for (const listener of this.errorListeners) listener(frame.code);
		} else if (frame.type === "view" || frame.type === "ops") this.applyThread(frame);
	}

	private keepShown(target: ThreadTarget, change: (kept: Kept, live: ConversationView) => Kept): void {
		const watch = this.watches.get(threadKey(target));
		if (watch?.live) this.show(watch, watch.live, change(watch.kept, watch.live));
	}

	private show(watch: Watch, live: ConversationView, kept: Kept): void {
		watch.live = live;
		watch.kept = kept;
		watch.view = shownOf(live, kept);
		for (const listener of watch.listeners) listener(watch.view);
	}

	private applyThread(frame: Extract<ServerFrame, { type: "view" | "ops" }>): void {
		const target: ThreadTarget = "botId" in frame ? { botId: frame.botId } : { groupId: frame.groupId };
		const watch = this.watches.get(threadKey(target));
		if (!watch) return;
		if (frame.type === "view") {
			watch.version = frame.version;
			this.show(watch, frame.view, watch.live ? keptOf(frame.view, watch.live, watch.kept) : watch.kept);
		} else {
			if (watch.version === undefined || frame.version <= watch.version) return;
			if (frame.version !== watch.version + 1 || !watch.live) {
				this.send({ type: "subscribe", ...target, since: watch.version });
				return;
			}
			watch.version = frame.version;
			const live = applyImmutable(watch.live, frame.ops);
			this.show(watch, live, live.from === watch.live.from ? watch.kept : keptOf(live, watch.live, watch.kept));
		}
	}
}
