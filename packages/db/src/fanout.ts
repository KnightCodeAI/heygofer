import pg from "pg";

const CHANNEL = "bots_fanout";
/** NOTIFY payloads are limited to 8000 bytes; a signal stays far below it. */
const MAX_PAYLOAD = 7_000;

export interface Signal {
	topic: string;
	detail?: string;
}

export async function publish(
	db: { query(text: string, params: string[]): Promise<unknown> },
	signal: Signal,
): Promise<void> {
	const payload = JSON.stringify(signal);
	if (payload.length > MAX_PAYLOAD)
		throw new Error(`fanout signal on ${signal.topic} is too large (${payload.length} bytes)`);
	await db.query("SELECT pg_notify($1, $2)", [CHANNEL, payload]);
}

export interface Fanout {
	subscribe(topic: string, listener: (signal: Signal) => void): () => void;
	onReconnect(listener: () => void): () => void;
	close(): Promise<void>;
}

export interface FanoutOptions {
	connectionString: string;
	retryMs?: number;
}

export async function openFanout(options: FanoutOptions): Promise<Fanout> {
	const listeners = new Map<string, Set<(signal: Signal) => void>>();
	const reconnectListeners = new Set<() => void>();
	let client: pg.Client | undefined;
	let closed = false;

	const deliver = (message: pg.Notification) => {
		if (message.channel !== CHANNEL || message.payload === undefined) return;
		let signal: Signal;
		try {
			signal = JSON.parse(message.payload) as Signal;
		} catch {
			return;
		}
		for (const listener of listeners.get(signal.topic) ?? []) {
			try {
				listener(signal);
			} catch (error) {
				console.error(`fanout listener on ${signal.topic} failed`, error);
			}
		}
	};

	const connect = async (): Promise<void> => {
		const next = new pg.Client({
			connectionString: options.connectionString,
			application_name: "bots-fanout",
			keepAlive: true,
		});
		next.on("notification", deliver);
		next.on("error", () => undefined);
		next.on("end", () => {
			if (closed || client !== next) return;
			client = undefined;
			void reconnect();
		});
		await next.connect();
		await next.query(`LISTEN ${CHANNEL}`);
		client = next;
	};

	const reconnect = async (): Promise<void> => {
		while (!closed) {
			await new Promise((resolve) => setTimeout(resolve, options.retryMs ?? 1_000));
			try {
				await connect();
				for (const listener of reconnectListeners) listener();
				return;
			} catch (error) {
				console.warn("fanout: reconnect failed, trying again", error instanceof Error ? error.message : error);
			}
		}
	};

	await connect();
	return {
		subscribe(topic, listener) {
			const set = listeners.get(topic) ?? new Set();
			set.add(listener);
			listeners.set(topic, set);
			return () => {
				set.delete(listener);
				if (set.size === 0 && listeners.get(topic) === set) listeners.delete(topic);
			};
		},
		onReconnect(listener) {
			reconnectListeners.add(listener);
			return () => reconnectListeners.delete(listener);
		},
		async close() {
			closed = true;
			const current = client;
			client = undefined;
			await current?.end();
		},
	};
}

export const topics = {
	account: (accountId: string) => `account:${accountId}`,
	bot: (botId: string) => `bot:${botId}`,
	botCards: (botId: string) => `bot-cards:${botId}`,
	botTools: (botId: string) => `bot-tools:${botId}`,
	botWork: (botId: string) => `bot-work:${botId}`,
	botMail: (botId: string) => `bot-mail:${botId}`,
	group: (groupId: string) => `group:${groupId}`,
	desktop: (accountId: string) => `desktop:${accountId}`,
	accountModels: (accountId: string) => `account-models:${accountId}`,
	desktopReply: (requestId: string) => `desktop-reply:${requestId}`,
	runInput: (requestId: string) => `run-input:${requestId}`,
	signIn: (accountId: string, provider: string) => `sign-in:${accountId}:${provider}`,
};
