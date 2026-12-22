import { toUtterances } from "@heygofer/core/voice";
import { WebSocket } from "undici";
import {
	APPEND_MAX_CHARS,
	createLiveSession,
	LIVE_NEEDS_KEY,
	type LiveBot,
	type LiveHistoryMessage,
	liveAttachUrl,
	LiveSessionError,
	spokenHangUp,
} from "./live-call.ts";

export const DELEGATION_FALLBACK_MS = 700;
export const GOODBYE_MS = 4_000;
export const IDLE_END_MS = 10 * 60_000;
export const CALL_MAX_MS = 30 * 60_000;
const IDLE_CHECK_MS = 15_000;
const SOCKET_OPEN = 1;

export const LIVE_COPY = {
	working: "Tell the user briefly that you are on it, then wait for the result.",
	notHeard: "You did not catch that. Ask the user to say it again.",
	goodbye: "Say a short, warm goodbye. The call ends in a moment.",
	waiting:
		"The work needs the user's answer in the chat (an approval or a question). Tell them it is waiting for them there.",
	failed: (detail: string) => `The request could not be sent${detail ? `: ${detail}` : ""}. Tell the user, briefly.`,
};

export interface LiveSocket {
	readonly readyState: number;
	addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
	addEventListener(type: "close" | "error", listener: () => void): void;
	send(data: string): void;
	close(code?: number, reason?: string): void;
}

export interface LiveCallsDeps {
	key(accountId: string): Promise<string | undefined>;
	bot(accountId: string, botId: string): Promise<{ bot: LiveBot; history: LiveHistoryMessage[] } | undefined>;
	ask(accountId: string, botId: string, text: string): Promise<string | undefined>;
	apiBase: string;
	openSocket?(url: string, key: string): LiveSocket;
	fetchImpl?: typeof fetch;
	now?(): number;
}

export type LiveCallState = { callId: string; botId: string; status: "connecting" | "live" | "ended" };

interface Heard {
	text: string;
	startMs?: number;
	endMs?: number;
}

interface StartCall {
	accountId: string;
	sessionId?: string;
	botId: string;
	sdp: string;
	voice?: string;
}

export interface OpenedBySignIn {
	sessionId(): string | undefined;
	end(): void;
}

interface Call {
	state: LiveCallState;
	accountId: string;
	sessionId?: string;
	socket: LiveSocket | null;
	heard: Heard[];
	spoke: number[];
	turnOver: boolean;
	waiting: { id: string; offsetMs?: number } | null;
	activeDelegation: string | null;
	goodbye: boolean;
	startedAt: number;
	lastActivityAt: number;
	timers: Set<ReturnType<typeof setTimeout>>;
	counter: number;
}

const heardPast = (piece: Heard, offsetMs: number | undefined) =>
	offsetMs !== undefined && piece.endMs !== undefined && piece.endMs > offsetMs;

export class LiveCallBusy extends Error {
	constructor() {
		super("A live call is already going. Hang up there first.");
	}
}

const openWithKey = (url: string, key: string): LiveSocket =>
	new WebSocket(url, { headers: { authorization: `Bearer ${key}` } });

export class LiveCalls {
	readonly #deps: LiveCallsDeps;
	readonly #calls = new Map<string, Call>();
	readonly #starting = new Set<string>();

	constructor(deps: LiveCallsDeps) {
		this.#deps = deps;
	}

	#now() {
		return this.#deps.now?.() ?? Date.now();
	}

	current(accountId: string): LiveCallState | undefined {
		const call = this.#calls.get(accountId);
		return call ? { ...call.state } : undefined;
	}

	async start(input: StartCall): Promise<{
		call: LiveCallState;
		sdp: string;
	}> {
		const held = this.#calls.get(input.accountId);
		if ((held && held.state.status !== "ended") || this.#starting.has(input.accountId)) throw new LiveCallBusy();
		this.#starting.add(input.accountId);
		try {
			return await this.#open(input);
		} finally {
			this.#starting.delete(input.accountId);
		}
	}

	async #open(input: StartCall): Promise<{
		call: LiveCallState;
		sdp: string;
	}> {
		const key = await this.#deps.key(input.accountId);
		if (!key) throw new LiveSessionError(LIVE_NEEDS_KEY, 409);
		const about = await this.#deps.bot(input.accountId, input.botId);
		if (!about) throw new LiveSessionError("There is no such bot.", 404);
		const session = await createLiveSession({
			key,
			sdp: input.sdp,
			bot: about.bot,
			history: about.history,
			apiBase: this.#deps.apiBase,
			...(input.voice ? { voice: input.voice } : {}),
			...(this.#deps.fetchImpl ? { fetchImpl: this.#deps.fetchImpl } : {}),
		});
		const call: Call = {
			state: { callId: `call_${crypto.randomUUID()}`, botId: input.botId, status: "connecting" },
			accountId: input.accountId,
			...(input.sessionId ? { sessionId: input.sessionId } : {}),
			socket: null,
			heard: [],
			spoke: [],
			turnOver: false,
			waiting: null,
			activeDelegation: null,
			goodbye: false,
			startedAt: this.#now(),
			lastActivityAt: this.#now(),
			timers: new Set(),
			counter: 0,
		};
		this.#calls.set(input.accountId, call);
		const socket = (this.#deps.openSocket ?? openWithKey)(liveAttachUrl(this.#deps.apiBase, session.sessionId), key);
		call.socket = socket;
		socket.addEventListener("message", (event) => this.#onSideband(call, event.data));
		socket.addEventListener("close", () => this.#finish(call));
		socket.addEventListener("error", () => undefined);
		this.#every(call, () => this.#checkIdle(call), IDLE_CHECK_MS);
		return { call: { ...call.state }, sdp: session.sdp };
	}

	end(accountId: string, callId: string): LiveCallState | undefined {
		const call = this.#calls.get(accountId);
		if (!call || call.state.callId !== callId) return undefined;
		this.#hangUp(call);
		return { ...call.state };
	}

	opened(): OpenedBySignIn[] {
		return [...this.#calls.values()]
			.filter((call) => !this.#ended(call))
			.map((call) => ({
				sessionId: () => call.sessionId,
				end: () => {
					call.goodbye = true;
					this.#hangUp(call);
				},
			}));
	}

	#onSideband(call: Call, raw: unknown): void {
		const text =
			typeof raw === "string"
				? raw
				: raw instanceof ArrayBuffer
					? new TextDecoder().decode(raw)
					: raw instanceof Uint8Array
						? new TextDecoder().decode(raw)
						: "";
		if (!text || text.includes('"session.input_audio.append"') || text.includes('"session.output_audio.delta"')) return;
		let event: Record<string, unknown>;
		try {
			event = JSON.parse(text) as Record<string, unknown>;
		} catch {
			return;
		}
		if (call.state.status === "ended") return;
		switch (event.type) {
			case "session.started":
				call.state.status = "live";
				return;
			case "session.input_transcript.delta": {
				const piece: Heard = {
					text: String(event.delta ?? ""),
					...(typeof event.start_ms === "number" ? { startMs: event.start_ms } : {}),
					...(typeof event.end_ms === "number" ? { endMs: event.end_ms } : {}),
				};
				call.lastActivityAt = this.#now();
				if (call.turnOver && piece.startMs === undefined) call.heard = [];
				call.turnOver = false;
				call.heard.push(piece);
				if (call.waiting && heardPast(piece, call.waiting.offsetMs)) this.#settle(call);
				return;
			}
			case "session.output_transcript.delta":
				if (call.heard.length) call.turnOver = true;
				if (typeof event.start_ms === "number") call.spoke.push(event.start_ms);
				call.lastActivityAt = this.#now();
				return;
			case "session.delegation.created": {
				const delegation = event.delegation as { id?: unknown; target?: unknown } | undefined;
				if (delegation?.target !== "client" || typeof delegation.id !== "string") return;
				const id = delegation.id;
				call.lastActivityAt = this.#now();
				if (call.waiting) this.#settle(call);
				call.waiting = { id, ...(typeof event.offset_ms === "number" ? { offsetMs: event.offset_ms } : {}) };
				if (call.heard.some((piece) => heardPast(piece, call.waiting?.offsetMs))) this.#settle(call);
				else this.#later(call, () => call.waiting?.id === id && this.#settle(call), DELEGATION_FALLBACK_MS);
				return;
			}
			case "session.closed":
				this.#finish(call);
				return;
			default:
				return;
		}
	}

	#settle(call: Call): void {
		const waiting = call.waiting;
		if (!waiting) return;
		call.waiting = null;
		const offset = waiting.offsetMs ?? Infinity;
		const later = (piece: Heard) => piece.startMs !== undefined && piece.startMs >= offset;
		const turn = call.heard.filter((piece) => !later(piece));
		const replies = call.spoke.filter(
			(at) =>
				at < offset &&
				turn.some((piece) => piece.endMs !== undefined && piece.endMs <= at) &&
				turn.some((piece) => piece.startMs !== undefined && piece.startMs >= at) &&
				!turn.some(
					(piece) =>
						piece.startMs !== undefined && piece.endMs !== undefined && piece.startMs <= at && at < piece.endMs,
				),
		);
		const from = Math.max(-Infinity, ...replies);
		const said = turn.filter((piece) => piece.startMs === undefined || piece.startMs >= from);
		call.heard = call.heard.filter(later);
		call.spoke = call.spoke.filter((at) => at >= offset);
		call.turnOver = false;
		void this.#delegate(
			call,
			waiting.id,
			said
				.map((piece) => piece.text)
				.join("")
				.replace(/\s+/g, " ")
				.trim(),
		);
	}

	async #delegate(call: Call, id: string, said: string): Promise<void> {
		if (call.state.status === "ended" || call.goodbye) return;
		if (said && spokenHangUp(said)) {
			call.goodbye = true;
			this.#append(call, "instructions", LIVE_COPY.goodbye, id);
			this.#later(call, () => this.#hangUp(call), GOODBYE_MS);
			return;
		}
		if (!said) {
			this.#append(call, "instructions", LIVE_COPY.notHeard, id);
			return;
		}
		call.activeDelegation = id;
		this.#append(call, "thinking", LIVE_COPY.working, id);
		let answer: string | undefined;
		try {
			answer = await this.#deps.ask(call.accountId, call.state.botId, said);
		} catch (error) {
			if (!this.#ended(call))
				this.#append(
					call,
					"commentary",
					LIVE_COPY.failed(error instanceof Error ? error.message.trim().slice(0, 200) : ""),
					id,
				);
			return;
		}
		if (this.#ended(call) || call.goodbye) return;
		call.lastActivityAt = this.#now();
		if (answer === undefined) {
			this.#append(call, "instructions", LIVE_COPY.waiting, id);
			return;
		}
		const chunks = toUtterances(answer);
		for (const chunk of chunks.length ? chunks : [answer]) this.#append(call, "commentary", chunk, id);
	}

	#ended(call: Call): boolean {
		return call.state.status === "ended";
	}

	#append(call: Call, kind: "instructions" | "thinking" | "commentary", content: string, delegationId: string | null) {
		return this.#command(call, {
			type: `session.${kind}.append`,
			delegation_id: delegationId,
			content: content.slice(0, APPEND_MAX_CHARS),
		});
	}

	#command(call: Call, event: Record<string, unknown>): boolean {
		const socket = call.socket;
		if (!socket || socket.readyState !== SOCKET_OPEN || call.state.status === "ended") return false;
		try {
			socket.send(JSON.stringify({ ...event, event_id: `kc_${++call.counter}` }));
			return true;
		} catch {
			return false;
		}
	}

	#checkIdle(call: Call): void {
		const now = this.#now();
		if (now - call.lastActivityAt > IDLE_END_MS || now - call.startedAt > CALL_MAX_MS) this.#hangUp(call);
	}

	#hangUp(call: Call): void {
		if (call.state.status === "ended") return;
		this.#command(call, { type: "session.close" });
		this.#later(call, () => this.#finish(call), 5_000);
	}

	#finish(call: Call): void {
		if (call.state.status === "ended") return;
		call.state.status = "ended";
		for (const timer of call.timers) clearTimeout(timer);
		call.timers.clear();
		try {
			call.socket?.close();
		} catch {}
		if (this.#calls.get(call.accountId) === call) this.#calls.delete(call.accountId);
	}

	#later(call: Call, run: () => void, ms: number) {
		const timer = setTimeout(() => {
			call.timers.delete(timer);
			run();
		}, ms);
		(timer as { unref?: () => void }).unref?.();
		call.timers.add(timer);
	}

	#every(call: Call, run: () => void, ms: number) {
		const tick = () =>
			this.#later(
				call,
				() => {
					run();
					if (call.state.status !== "ended") tick();
				},
				ms,
			);
		tick();
	}
}
