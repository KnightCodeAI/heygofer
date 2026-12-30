import { afterEach, expect, it, vi } from "vitest";
import { DELEGATION_FALLBACK_MS, LiveCallBusy, LiveCalls, type LiveSocket } from "../src/voice/live-calls.ts";

afterEach(() => {
	vi.useRealTimers();
});

const session = () =>
	new Response(JSON.stringify({ session: { id: "sess_1" }, transport: { sdp: "v=0 answer" } }), {
		status: 200,
		headers: { "content-type": "application/json" },
	});

function fakeSocket(): LiveSocket & { sent: string[]; say(event: Record<string, unknown>): void } {
	const heard: ((event: { data: unknown }) => void)[] = [];
	const socket = {
		readyState: 1,
		sent: [] as string[],
		addEventListener(type: string, listener: (event: { data: unknown }) => void) {
			if (type === "message") heard.push(listener);
		},
		send(data: string) {
			socket.sent.push(data);
		},
		close() {},
		say(event: Record<string, unknown>) {
			for (const listener of heard) listener({ data: JSON.stringify(event) });
		},
	};
	return socket;
}

it("refuses a second call for the account while the first is still being set up", async () => {
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const calls = new LiveCalls({
		key: async () => {
			await gate;
			return "sk-test";
		},
		bot: async () => ({ bot: { name: "Ada", purpose: "" }, history: [] }),
		ask: async () => "ok",
		apiBase: "https://voice.example/v1",
		fetchImpl: async () => session(),
		openSocket: () => fakeSocket(),
	});
	const first = calls.start({ accountId: "acct", sessionId: "s1", botId: "bot", sdp: "v=0 offer" });
	await expect(
		calls.start({ accountId: "acct", sessionId: "s1", botId: "bot", sdp: "v=0 offer" }),
	).rejects.toBeInstanceOf(LiveCallBusy);
	release();
	const started = await first;
	expect(calls.current("acct")?.callId).toBe(started.call.callId);
	expect(calls.end("acct", started.call.callId)).toBeDefined();
});

it("hands the bot only the words of the turn being delegated, not an earlier one the voice answered itself", async () => {
	vi.useFakeTimers();
	const asked: string[] = [];
	const socket = fakeSocket();
	const calls = new LiveCalls({
		key: async () => "sk-test",
		bot: async () => ({ bot: { name: "Ada", purpose: "" }, history: [] }),
		ask: async (_account, _bot, text) => {
			asked.push(text);
			return "Done.";
		},
		apiBase: "https://voice.example/v1",
		fetchImpl: async () => session(),
		openSocket: () => socket,
	});
	await calls.start({ accountId: "acct", sessionId: "s1", botId: "bot", sdp: "v=0 offer" });
	socket.say({ type: "session.started" });
	socket.say({ type: "session.input_transcript.delta", delta: "how are you" });
	socket.say({ type: "session.output_transcript.delta", delta: "Great, thanks!" });
	socket.say({ type: "session.input_transcript.delta", delta: "add milk to my list" });
	socket.say({ type: "session.delegation.created", delegation: { id: "del_1", target: "client" } });
	await vi.advanceTimersByTimeAsync(DELEGATION_FALLBACK_MS + 10);
	expect(asked).toEqual(["add milk to my list"]);
});

async function recordedCall() {
	vi.useFakeTimers();
	const asked: string[] = [];
	const socket = fakeSocket();
	const calls = new LiveCalls({
		key: async () => "sk-test",
		bot: async () => ({ bot: { name: "Ada", purpose: "" }, history: [] }),
		ask: async (_account, _bot, text) => {
			asked.push(text);
			return "Done.";
		},
		apiBase: "https://voice.example/v1",
		fetchImpl: async () => session(),
		openSocket: () => socket,
	});
	await calls.start({ accountId: "acct", sessionId: "s1", botId: "bot", sdp: "v=0 offer" });
	let n = 0;
	const replay = (events: Record<string, unknown>[]) => {
		for (const event of events) socket.say({ event_id: `event_${++n}`, ...event });
	};
	replay([{ type: "session.started" }]);
	return { asked, calls, replay };
}

const words = (delta: string, start_ms: number, end_ms: number) => ({
	type: "session.input_transcript.delta",
	delta,
	start_ms,
	end_ms,
});
const delegation = (id: string, offset_ms: number) => ({
	type: "session.delegation.created",
	offset_ms,
	delegation: { id, type: "delegation", target: "client" },
});

it("delegates as soon as the transcript passes the delegation, and keeps later words for the next turn", async () => {
	const { asked, replay } = await recordedCall();
	replay([
		words("Add milk", 1000, 1400),
		words(" to my list.", 1400, 1900),
		delegation("item_1", 2100),
		words(" Oh, and eggs.", 2300, 2800),
	]);
	expect(asked).toEqual(["Add milk to my list."]);
	replay([delegation("item_2", 3000)]);
	await vi.advanceTimersByTimeAsync(DELEGATION_FALLBACK_MS + 10);
	expect(asked).toEqual(["Add milk to my list.", "Oh, and eggs."]);
});

it("waits for the turn's last words when they arrive after the delegation", async () => {
	const { asked, replay } = await recordedCall();
	replay([words("What's on", 1000, 1300), delegation("item_1", 2100), words(" my plate today?", 1300, 1900)]);
	expect(asked).toEqual([]);
	replay([words(" Thanks.", 2400, 2700)]);
	expect(asked).toEqual(["What's on my plate today?"]);
});

it("delegates at once when the transcript is already past the delegation", async () => {
	const { asked, replay } = await recordedCall();
	replay([words("Call mum", 1000, 1500), words(" tonight", 1500, 2300), delegation("item_1", 2000)]);
	expect(asked).toEqual(["Call mum tonight"]);
});

it("falls back to a timeout when nothing past the delegation arrives", async () => {
	const { asked, replay } = await recordedCall();
	replay([words("Add milk", 1000, 1400), delegation("item_1", 2100)]);
	await vi.advanceTimersByTimeAsync(DELEGATION_FALLBACK_MS - 10);
	expect(asked).toEqual([]);
	await vi.advanceTimersByTimeAsync(20);
	expect(asked).toEqual(["Add milk"]);
});

it("hands a waiting delegation its words when the next delegation arrives first", async () => {
	const { asked, replay } = await recordedCall();
	replay([words("Add milk.", 1000, 1400), delegation("item_1", 1600)]);
	replay([words(" Hang on,", 1400, 1500), delegation("item_2", 1800)]);
	expect(asked).toEqual(["Add milk. Hang on,"]);
	await vi.advanceTimersByTimeAsync(DELEGATION_FALLBACK_MS + 10);
	expect(asked).toEqual(["Add milk. Hang on,"]);
});

const voice = (delta: string, start_ms: number, end_ms: number) => ({
	type: "session.output_transcript.delta",
	delta,
	start_ms,
	end_ms,
});

it("leaves out words the voice already answered, even when the delegated words arrive after the delegation", async () => {
	const { asked, replay } = await recordedCall();
	replay([
		words("How are you?", 500, 900),
		voice("Great, thanks!", 1000, 1400),
		delegation("item_1", 2100),
		words(" Add milk.", 1500, 1900),
	]);
	await vi.advanceTimersByTimeAsync(DELEGATION_FALLBACK_MS + 10);
	expect(asked).toEqual(["Add milk."]);
});

it("does the same without timing fields, by the order the events arrive in", async () => {
	const { asked, replay } = await recordedCall();
	replay([
		{ type: "session.input_transcript.delta", delta: "How are you?" },
		{ type: "session.output_transcript.delta", delta: "Great, thanks!" },
		{ type: "session.delegation.created", delegation: { id: "item_1", target: "client" } },
		{ type: "session.input_transcript.delta", delta: "Add milk." },
	]);
	await vi.advanceTimersByTimeAsync(DELEGATION_FALLBACK_MS + 10);
	expect(asked).toEqual(["Add milk."]);
});

it("keeps the words said after a delegation for the next one while the voice talks about the first", async () => {
	const { asked, replay } = await recordedCall();
	replay([words("Add milk.", 1000, 1900), delegation("item_1", 2100), words(" Oh, and eggs.", 2300, 2800)]);
	replay([voice("On it.", 2200, 2700), words(" And bread.", 2900, 3300), delegation("item_2", 3400)]);
	await vi.advanceTimersByTimeAsync(DELEGATION_FALLBACK_MS + 10);
	expect(asked).toEqual(["Add milk.", "Oh, and eggs. And bread."]);
});

it("keeps the delegated words when the voice acknowledges them before or after it delegates", async () => {
	const { asked, replay } = await recordedCall();
	replay([words("Add milk", 1000, 1400), voice("Sure.", 1500, 1800), delegation("item_1", 2100)]);
	replay([voice(" On it.", 2150, 2400), words(" to my list.", 1400, 1900)]);
	await vi.advanceTimersByTimeAsync(DELEGATION_FALLBACK_MS + 10);
	expect(asked).toEqual(["Add milk to my list."]);
});

it("does not split a turn at a backchannel the voice says while the owner is still talking", async () => {
	const { asked, replay } = await recordedCall();
	replay([
		words("Add", 1000, 1200),
		voice("Mm-hm.", 1400, 1500),
		words(" milk", 1200, 1600),
		words(" to my list.", 1600, 1900),
		delegation("item_1", 2100),
	]);
	await vi.advanceTimersByTimeAsync(DELEGATION_FALLBACK_MS + 10);
	expect(asked).toEqual(["Add milk to my list."]);
});

it("starts no work for what is said after the sign-in that opened the call ended", async () => {
	const { asked, calls, replay } = await recordedCall();
	replay([words("Add milk to my list.", 1000, 1900)]);
	const [opened] = calls.opened();
	expect(opened!.sessionId()).toBe("s1");
	opened!.end();
	replay([delegation("item_1", 2100), words(" And eggs.", 2300, 2800)]);
	await vi.advanceTimersByTimeAsync(DELEGATION_FALLBACK_MS + 10);
	expect(asked).toEqual([]);
});
