import type { AnsweringChat, ChannelSenders } from "@heygofer/core/channels";

const TICK_MS = 2_000;
const STARTING_TICK_MS = 250;
const STARTING_TICKS = 20;
const SHOW_MAX_MS = 5_000;

export interface TypingSign {
	again(): void;
	stop(): void;
}

export function showTyping(chats: () => Promise<AnsweringChat[]>, senders: ChannelSenders): TypingSign {
	const stopped = new AbortController();
	const open = new Map<string, { show?: (signal: AbortSignal) => Promise<unknown>; at: number }>();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let starting = 0;
	const show = async (chat: AnsweringChat) => {
		const { typing } = senders[chat.link.channel];
		if (!typing) return;
		const key = [chat.link.channel, chat.link.externalChat, chat.messageId].join(":");
		const last = open.get(key);
		if (last && Date.now() - last.at < typing.everyMs - TICK_MS / 2) return;
		const state = { show: last?.show, at: Date.now() };
		open.set(key, state);
		state.show ??= await typing.open(chat);
		if (!stopped.signal.aborted) await state.show(AbortSignal.any([stopped.signal, AbortSignal.timeout(SHOW_MAX_MS)]));
	};
	const tick = async () => {
		const answering = await chats().catch(() => []);
		if (stopped.signal.aborted) return;
		if (answering.length > 0) starting = STARTING_TICKS;
		clearTimeout(timer);
		timer = setTimeout(() => void tick(), starting++ < STARTING_TICKS ? STARTING_TICK_MS : TICK_MS);
		timer.unref();
		for (const chat of answering) void show(chat).catch(() => undefined);
	};
	void tick();
	return {
		again: () => {
			for (const state of open.values()) state.at = 0;
			void tick();
		},
		stop: () => {
			stopped.abort();
			clearTimeout(timer);
		},
	};
}
