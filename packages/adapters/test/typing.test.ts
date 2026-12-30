import type { AnsweringChat, ChannelSenders } from "@heygofer/core/channels";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { showTyping } from "../src/channels/typing.ts";

const chat = (messageId?: string): AnsweringChat => ({
	link: { channel: "telegram", externalChat: "701", accountId: "a", mode: "direct" } as AnsweringChat["link"],
	...(messageId ? { messageId } : {}),
});

describe("the typing sign", () => {
	beforeEach(() => void vi.useFakeTimers());
	afterEach(() => void vi.useRealTimers());

	const start = (read: () => Promise<AnsweringChat[] | "starting">, everyMs = 4_000) => {
		const began = Date.now();
		const shown: number[] = [];
		const signals: AbortSignal[] = [];
		const open = vi.fn(async () => async (signal: AbortSignal) => {
			shown.push(Date.now() - began);
			signals.push(signal);
		});
		const stop = showTyping(read, { telegram: { typing: { everyMs, open } } } as unknown as ChannelSenders);
		return { shown, signals, open, stop };
	};
	const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

	it("is renewed every slot when the first read was the slowest, and looks the chat up once", async () => {
		let reads = 0;
		const { shown, open, stop } = start(async () => {
			await wait(reads++ === 0 ? 40 : 5);
			return [chat("m1")];
		});
		await vi.advanceTimersByTimeAsync(13_000);
		expect(shown).toEqual([40, 4_050, 8_060, 12_070]);
		expect(open).toHaveBeenCalledTimes(1);
		stop();
	});

	it("starts as soon as the run knows its messages, and looks less often when it never does", async () => {
		let reads = 0;
		const { shown, stop } = start(async () => (reads++ < 3 ? "starting" : [chat()]));
		await vi.advanceTimersByTimeAsync(1_000);
		expect(shown).toEqual([750]);
		stop();
		let never = 0;
		const other = start(async () => (never++, "starting"));
		await vi.advanceTimersByTimeAsync(60_000);
		expect(never).toBeLessThan(50);
		other.stop();
	});

	it("shows at once for a newer message, and looks a chat up again when that failed", async () => {
		let message = "m1";
		const { shown, open, stop } = start(async () => [chat(message)]);
		open.mockRejectedValueOnce(new Error("no address yet"));
		await vi.advanceTimersByTimeAsync(5_000);
		expect(shown).toEqual([4_000]);
		message = "m2";
		await vi.advanceTimersByTimeAsync(1_000);
		expect(shown).toEqual([4_000, 6_000]);
		stop();
	});

	it("ends with the run, also when a read comes back after it", async () => {
		const { shown, signals, stop } = start(async () => {
			await wait(500);
			return [chat()];
		});
		await vi.advanceTimersByTimeAsync(4_100);
		expect(shown).toEqual([500]);
		stop();
		expect(signals[0]!.aborted).toBe(true);
		await vi.advanceTimersByTimeAsync(20_000);
		expect(shown).toEqual([500]);
	});
});
