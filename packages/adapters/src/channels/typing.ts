import type { AnsweringChat, ChannelSenders } from "@heygofer/core/channels";

const TICK_MS = 2_000;
const SHOW_MAX_MS = 5_000;

export function showTyping(
	chats: () => Promise<AnsweringChat[]>,
	senders: ChannelSenders,
	{ tickMs = TICK_MS, now = Date.now }: { tickMs?: number; now?: () => number } = {},
): () => void {
	const stopped = new AbortController();
	const shownAt = new Map<string, number>();
	let reading = false;
	const show = async (chat: AnsweringChat) => {
		const { typing } = senders[chat.link.channel];
		const key = `${chat.link.channel}:${chat.link.externalChat}`;
		const last = shownAt.get(key);
		if (!typing || (last !== undefined && now() - last < typing.everyMs)) return;
		shownAt.set(key, now());
		await typing.show(chat, AbortSignal.any([stopped.signal, AbortSignal.timeout(SHOW_MAX_MS)])).catch(() => undefined);
	};
	const tick = async () => {
		if (reading) return;
		reading = true;
		const answering = await chats().catch(() => []);
		reading = false;
		if (!stopped.signal.aborted) await Promise.all(answering.map(show));
	};
	void tick();
	const timer = setInterval(() => void tick(), tickMs);
	timer.unref();
	return () => {
		stopped.abort();
		clearInterval(timer);
	};
}
