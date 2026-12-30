import { type ChatAppRouting, chatAppMessages } from "@heygofer/core/channels";
import type pg from "pg";
import type { Discord } from "../providers/messaging/discord/index.ts";

const LOCK = 0x444953434f5244;
const RETRY_MS = 30_000;

export function holdDiscordGateway(
	pool: pg.Pool,
	discord: Pick<Discord, "listen">,
	routing: ChatAppRouting,
	hearings: Set<Promise<unknown>>,
): () => void {
	let stopped = false;
	let client: pg.PoolClient | undefined;
	let stopListening: (() => void) | undefined;
	let timer: NodeJS.Timeout | undefined;
	const later = (ms: number) => {
		if (stopped) return;
		timer = setTimeout(() => void attempt(), ms);
		timer.unref();
	};
	const letGo = () => {
		stopListening?.();
		stopListening = undefined;
		const held = client;
		client = undefined;
		if (held)
			void held
				.query("SELECT pg_advisory_unlock($1)", [LOCK])
				.catch(() => undefined)
				.finally(() => held.release());
	};
	const attempt = async () => {
		if (stopped) return;
		try {
			const candidate = await pool.connect();
			const { rows } = await candidate.query<{ held: boolean }>("SELECT pg_try_advisory_lock($1) AS held", [LOCK]);
			if (!rows[0]?.held) {
				candidate.release();
				return later(RETRY_MS);
			}
			client = candidate;
			candidate.on("error", () => {
				letGo();
				later(5_000);
			});
			stopListening = discord.listen((message) => {
				const hearing = chatAppMessages(routing, [{ ...message, acknowledged: () => true }]).finally(() =>
					hearings.delete(hearing),
				);
				hearings.add(hearing);
				return hearing;
			});
		} catch (error) {
			console.error("discord: gateway lock", error instanceof Error ? error.message : error);
			later(RETRY_MS);
		}
	};
	void attempt();
	return () => {
		stopped = true;
		clearTimeout(timer);
		letGo();
	};
}
