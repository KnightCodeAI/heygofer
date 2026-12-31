import { type AssistantMessage, createAssistantMessageEventStream, type MutableModels } from "@knightcode/ai";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FIRST_OUTPUT_MS, quickToAnswer, silenced } from "../src/bots/quick-to-answer.ts";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const model = { provider: "fake", id: "slow", name: "Slow model", api: "openai-completions" };
const provider = (answerAfterMs: number | undefined, aborted: { value: boolean }) =>
	({
		streamSimple: (_model: unknown, _context: unknown, options: { signal: AbortSignal }) => {
			const stream = createAssistantMessageEventStream();
			stream.push({ type: "start", partial: {} as never });
			options.signal.addEventListener("abort", () => {
				aborted.value = true;
				stream.end();
			});
			if (answerAfterMs !== undefined)
				setTimeout(() => {
					stream.push({ type: "text_delta", contentIndex: 0, delta: "Hi", partial: {} as never });
					stream.end();
				}, answerAfterMs);
			return stream;
		},
	}) as unknown as MutableModels;
const read = async (stream: AsyncIterable<{ type: string }>) => {
	const types: string[] = [];
	for await (const event of stream) types.push(event.type);
	return types;
};

it("ends a silent request as an error when the run switches to a backup", async () => {
	const aborted = { value: false };
	const asked: number[] = [];
	const models = quickToAnswer(provider(undefined, aborted), {
		onSilent: async (_model, waited) => {
			asked.push(waited);
			return "switch";
		},
	});
	const stream = models.streamSimple(model as never, {} as never, {});
	const done = read(stream as never);
	await vi.advanceTimersByTimeAsync(FIRST_OUTPUT_MS + 10);
	expect(await done).toEqual(["start", "error"]);
	expect(asked).toEqual([FIRST_OUTPUT_MS]);
	expect(aborted.value).toBe(true);
	expect(silenced.has(await stream.result())).toBe(true);
});

it("keeps waiting when there is no backup, and leaves a model that answered in time alone", async () => {
	const waits = quickToAnswer(provider(FIRST_OUTPUT_MS + 5_000, { value: false }), { onSilent: async () => "wait" });
	const waited = read(waits.streamSimple(model as never, {} as never, {}) as never);
	await vi.advanceTimersByTimeAsync(FIRST_OUTPUT_MS + 6_000);
	expect(await waited).toEqual(["start", "text_delta"]);

	const asked: number[] = [];
	const quick = quickToAnswer(provider(1_000, { value: false }), {
		onSilent: async (_model, waited) => {
			asked.push(waited);
			return "switch";
		},
	});
	const answered = read(quick.streamSimple(model as never, {} as never, {}) as never);
	await vi.advanceTimersByTimeAsync(FIRST_OUTPUT_MS + 10);
	expect(await answered).toEqual(["start", "text_delta"]);
	expect(asked).toEqual([]);
});

it("gives a model asked to think hard a minute", async () => {
	const asked: number[] = [];
	const models = quickToAnswer(provider(undefined, { value: false }), {
		onSilent: async (_model, waited) => {
			asked.push(waited);
			return "switch";
		},
	});
	const done = read(models.streamSimple(model as never, {} as never, { reasoning: "high" } as never) as never);
	await vi.advanceTimersByTimeAsync(FIRST_OUTPUT_MS + 10);
	expect(asked).toEqual([]);
	await vi.advanceTimersByTimeAsync(60_000);
	expect(await done).toEqual(["start", "error"]);
});

it("dates a reply from its first output, when the chat starts showing it, not from when the request began", async () => {
	const reply = { timestamp: Date.now() } as AssistantMessage;
	const begun = reply.timestamp;
	const slow = {
		streamSimple: () => {
			const stream = createAssistantMessageEventStream();
			stream.push({ type: "start", partial: reply });
			setTimeout(() => {
				stream.push({ type: "text_delta", contentIndex: 0, delta: "Hi", partial: reply });
				stream.push({ type: "done", reason: "stop", message: reply });
				stream.end();
			}, 7_000);
			return stream;
		},
	} as unknown as MutableModels;
	const stamps: number[] = [];
	const done = (async () => {
		for await (const event of quickToAnswer(slow, { onSilent: async () => "wait" }).streamSimple(
			model as never,
			{} as never,
			{},
		) as AsyncIterable<{ partial?: AssistantMessage; message?: AssistantMessage }>)
			stamps.push((event.partial ?? event.message)!.timestamp);
	})();
	await vi.advanceTimersByTimeAsync(7_010);
	await done;
	expect(stamps.slice(1)).toEqual([begun + 7_000, begun + 7_000]);
});
