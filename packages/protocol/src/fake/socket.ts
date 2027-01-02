import { passesUnderEveryone } from "./group-turns.ts";
import { applyImmutable, type Op } from "@knightcode/chord/delta";
import { copyJson } from "@knightcode/chord/json";
import type { ConversationView, Entry } from "../entities.ts";
import {
	type ClientFrame,
	decodeFrame,
	encodeFrame,
	requestIdIn,
	type ServerEvent,
	type ServerFrame,
	type WebSocketLike,
} from "../frames.ts";
import { type FakeClock, type ReplyStream, streamWords } from "./stream.ts";

export type ThreadKey = `bot:${string}` | `group:${string}`;
type Target = { botId: string } | { groupId: string };

export interface HubContext {
	clock: FakeClock;
	accountId: string;
	replyFor(botId: string, prompt: string): string;
	group(groupId: string): { memberIds: string[]; leadId: string; names: Record<string, string> } | undefined;
	onRunState(botId: string, running: boolean, prompt: string): void;
	computerTime?(botId: string, prompt: string): number;
	onAnswered(entryId: string): void;
}

interface Thread {
	key: ThreadKey;
	target: Target;
	version: number;
	view: ConversationView;
	log: { version: number; ops: Op[] }[];
	run?: ReplyStream;
	routineId?: string;
}

const OPEN = 1;
const CLOSED = 3;

export class FakeHub {
	private readonly ctx: HubContext;
	private readonly threads = new Map<ThreadKey, Thread>();
	private readonly sockets = new Set<FakeSocket>();
	private nextEntry = 1;

	constructor(views: Record<string, ConversationView>, ctx: HubContext) {
		this.ctx = ctx;
		for (const [key, view] of Object.entries(views)) this.thread(key as ThreadKey, view);
	}

	connect(): WebSocketLike {
		const socket = new FakeSocket(
			this.ctx.clock,
			(frame) => this.receive(socket, frame),
			() => this.sockets.delete(socket),
		);
		this.sockets.add(socket);
		return socket;
	}

	view(key: ThreadKey): ConversationView {
		return this.thread(key).view;
	}

	commit(key: ThreadKey, ops: Op[]): void {
		const thread = this.thread(key);
		thread.view = applyImmutable(thread.view, ops);
		thread.version += 1;
		thread.log.push({ version: thread.version, ops });
		for (const socket of this.sockets)
			if (socket.subscribed.has(key)) socket.deliver({ type: "ops", ...thread.target, version: thread.version, ops });
	}

	patchCards(match: (entry: Entry) => boolean, patch: (index: number) => Op[]): void {
		for (const thread of this.threads.values()) {
			const ops = thread.view.entries.flatMap((entry, index) => (match(entry) ? patch(index) : []));
			if (ops.length > 0) this.commit(thread.key, ops);
		}
	}

	emit(event: ServerEvent): void {
		for (const socket of this.sockets) if (socket.authed) socket.deliver({ type: "event", event });
	}

	private thread(key: ThreadKey, view?: ConversationView): Thread {
		let thread = this.threads.get(key);
		if (!thread) {
			const id = key.slice(key.indexOf(":") + 1);
			const target: Target = key.startsWith("bot:") ? { botId: id } : { groupId: id };
			thread = { key, target, version: 0, view: view ?? { entries: [], running: false, hasEarlier: false }, log: [] };
			this.threads.set(key, thread);
		}
		return thread;
	}

	private receive(socket: FakeSocket, text: string): void {
		let frame: ClientFrame;
		try {
			const decoded = decodeFrame(text);
			if (!isClientFrame(decoded)) throw new Error(`a client cannot send "${decoded.type}"`);
			frame = decoded;
		} catch (error) {
			socket.deliver({
				type: "error",
				code: "bad_frame",
				message: error instanceof Error ? error.message : "bad frame",
				requestId: requestIdIn(text),
			});
			return;
		}
		if (frame.type === "auth") {
			socket.authed = frame.ticket.length > 0;
			socket.deliver(
				socket.authed
					? { type: "ready", accountId: this.ctx.accountId }
					: { type: "error", code: "unauthorized", message: "bad ticket" },
			);
			return;
		}
		if (!socket.authed) {
			socket.deliver({ type: "error", code: "unauthorized", message: "send auth first" });
			socket.close(4401, "unauthorized");
			return;
		}
		const key = keyOf(frame);
		if (frame.type === "subscribe") this.subscribe(socket, key, frame.since);
		else if (frame.type === "unsubscribe") socket.subscribed.delete(key);
		else if (frame.type === "submit")
			this.submit(key, frame.text, frame.requestId, frame.replyTo, frame.quote, frame.routineId);
		else if (frame.type === "stop") this.thread(key).run?.stop();
		else if (frame.type === "answer") this.answer(key, frame.entryId, frame.value);
		if (frame.type === "submit" || frame.type === "answer") socket.deliver({ type: "ack", requestId: frame.requestId });
	}

	private subscribe(socket: FakeSocket, key: ThreadKey, since: number | undefined): void {
		const thread = this.thread(key);
		socket.subscribed.add(key);
		if (since === thread.version)
			return socket.deliver({ type: "ops", ...thread.target, version: thread.version, ops: [] });
		const missed = since === undefined ? [] : thread.log.filter((entry) => entry.version > since);
		if (since !== undefined && missed.length === thread.version - since)
			for (const entry of missed)
				socket.deliver({ type: "ops", ...thread.target, version: entry.version, ops: entry.ops });
		else socket.deliver({ type: "view", ...thread.target, version: thread.version, view: thread.view });
	}

	private submit(
		key: ThreadKey,
		text: string,
		sentAs: string,
		replyTo?: string,
		quote?: string,
		routineId?: string,
	): void {
		const thread = this.thread(key);
		this.append(key, {
			kind: "message",
			id: this.entryId(),
			role: "user",
			sentAs,
			text,
			createdAt: this.ctx.clock.now(),
			...(replyTo ? { replyTo } : {}),
			...(quote ? { quote } : {}),
			...(routineId ? { routineId } : {}),
		});
		thread.routineId = routineId;
		if (thread.run) return;
		const turns =
			"botId" in thread.target
				? [{ botId: thread.target.botId, pass: false }]
				: this.groupTurns(thread.target.groupId, text);
		this.startRun(thread, turns, text);
	}

	private groupTurns(groupId: string, text: string): { botId: string; pass: boolean }[] {
		const group = this.ctx.group(groupId);
		if (!group) return [];
		const lower = text.toLowerCase();
		const everyone = lower.includes("@everyone");
		const mentioned = group.memberIds.filter((id) => lower.includes(`@${(group.names[id] ?? id).toLowerCase()}`));
		const speakers = everyone ? group.memberIds : mentioned.length > 0 ? mentioned : [group.leadId];
		const passing = new Set(everyone ? passesUnderEveryone(group.memberIds) : []);
		return speakers.map((botId) => ({ botId, pass: passing.has(botId) }));
	}

	private startRun(thread: Thread, turns: { botId: string; pass: boolean }[], prompt: string): void {
		const botId = "botId" in thread.target ? thread.target.botId : undefined;
		const group = !botId;
		this.commit(thread.key, [["s", ["running"], true]]);
		if (botId) this.ctx.onRunState(botId, true, prompt);
		let current: ReplyStream | undefined;
		let stopped = false;
		let working: number | undefined;
		const finish = () => {
			thread.run = undefined;
			this.commit(thread.key, [["s", ["running"], false]]);
			if (botId) this.ctx.onRunState(botId, false, stopped ? "" : prompt);
		};
		const next = (index: number) => {
			const turn = turns[index];
			if (stopped || !turn) return finish();
			if (turn.pass) {
				this.append(thread.key, {
					kind: "turn",
					id: this.entryId(),
					botId: turn.botId,
					outcome: "pass",
					createdAt: this.ctx.clock.now(),
				});
				return next(index + 1);
			}
			const at = thread.view.entries.length;
			const id = this.entryId();
			this.append(thread.key, {
				kind: "message",
				id,
				requestId: `resp_${id}`,
				role: "assistant",
				...(group ? { botId: turn.botId } : {}),
				...(thread.routineId ? { routineId: thread.routineId } : {}),
				text: "",
				streaming: true,
				createdAt: this.ctx.clock.now(),
			});
			current = streamWords(
				this.ctx.clock,
				this.ctx.replyFor(turn.botId, prompt),
				(chunk) => this.commit(thread.key, [["a", ["entries", at, "text"], chunk]]),
				() => {
					this.commit(thread.key, [["d", ["entries", at, "streaming"]]]);
					next(index + 1);
				},
			);
		};
		thread.run = {
			stop: () => {
				stopped = true;
				current?.stop();
				if (working !== undefined) {
					this.ctx.clock.clearTimeout(working);
					working = undefined;
					finish();
				}
			},
		};
		const computerTime = botId ? (this.ctx.computerTime?.(botId, prompt) ?? 0) : 0;
		if (computerTime > 0)
			working = this.ctx.clock.setTimeout(() => {
				working = undefined;
				next(0);
			}, computerTime);
		else next(0);
	}

	postCard(botId: string, card: Extract<Entry, { kind: "card" }>["card"]): string {
		const id = this.entryId();
		this.append(`bot:${botId}`, { kind: "card", id, card, createdAt: this.ctx.clock.now() });
		return id;
	}

	private answer(key: ThreadKey, entryId: string, value: string): void {
		const entries = this.thread(key).view.entries;
		const index = entries.findIndex((entry) => entry.id === entryId && entry.kind === "card");
		const card = entries[index]?.kind === "card" ? entries[index].card : undefined;
		if (card?.type === "takeover") {
			this.commit(key, [["s", ["entries", index, "card", "state"], value === "skip" ? "skipped" : "released"]]);
			this.ctx.onAnswered(entryId);
			return;
		}
		if (card?.type !== "question") return;
		this.commit(key, [["s", ["entries", index, "card", "answer"], value]]);
		this.ctx.onAnswered(entryId);
	}

	private append(key: ThreadKey, entry: Entry): void {
		this.commit(key, [
			["p", ["entries"], this.thread(key).view.entries.length, 0, [copyJson(entry, { omitUndefinedProperties: true })]],
		]);
	}

	private entryId(): string {
		return `e${this.nextEntry++}`;
	}
}

function keyOf(frame: Exclude<ClientFrame, { type: "auth" }>): ThreadKey {
	return "botId" in frame ? `bot:${frame.botId}` : `group:${frame.groupId}`;
}

const CLIENT_TYPES = new Set(["auth", "subscribe", "unsubscribe", "submit", "stop", "retry", "answer"]);
const isClientFrame = (frame: ClientFrame | ServerFrame): frame is ClientFrame => CLIENT_TYPES.has(frame.type);

type MessageListener = (event: { data: unknown }) => void;
type CloseListener = (event: { code?: number }) => void;

class FakeSocket implements WebSocketLike {
	readyState = OPEN;
	authed = false;
	readonly subscribed = new Set<ThreadKey>();
	private readonly clock: FakeClock;
	private readonly onSend: (text: string) => void;
	private readonly onClose: () => void;
	private readonly listeners = {
		open: new Set<() => void>(),
		close: new Set<CloseListener>(),
		error: new Set<() => void>(),
		message: new Set<MessageListener>(),
	};

	constructor(clock: FakeClock, onSend: (text: string) => void, onClose: () => void) {
		this.clock = clock;
		this.onSend = onSend;
		this.onClose = onClose;
		clock.setTimeout(() => {
			for (const listener of this.listeners.open) listener();
		}, 0);
	}

	send(data: string): void {
		if (this.readyState !== OPEN) throw new Error("socket is closed");
		this.onSend(data);
	}

	close(code?: number, _reason?: string): void {
		if (this.readyState === CLOSED) return;
		this.readyState = CLOSED;
		this.onClose();
		this.clock.setTimeout(() => {
			for (const listener of this.listeners.close) listener({ code });
		}, 0);
	}

	deliver(frame: ServerFrame): void {
		const data = encodeFrame(frame);
		this.clock.setTimeout(() => {
			if (this.readyState !== OPEN) return;
			for (const listener of this.listeners.message) listener({ data });
		}, 0);
	}

	addEventListener(type: "open" | "error", listener: () => void): void;
	addEventListener(type: "close", listener: CloseListener): void;
	addEventListener(type: "message", listener: MessageListener): void;
	addEventListener(type: keyof FakeSocket["listeners"], listener: CloseListener | MessageListener): void {
		(this.listeners[type] as Set<typeof listener>).add(listener);
	}

	removeEventListener(type: "open" | "error", listener: () => void): void;
	removeEventListener(type: "close", listener: CloseListener): void;
	removeEventListener(type: "message", listener: MessageListener): void;
	removeEventListener(type: keyof FakeSocket["listeners"], listener: CloseListener | MessageListener): void {
		(this.listeners[type] as Set<typeof listener>).delete(listener);
	}
}
