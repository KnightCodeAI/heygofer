import { BACKGROUND_CONTEXT, type Context } from "@knightcode/chord/context";
import { Harness, type HarnessOptions, type Wake } from "@knightcode/durable";
import {
	asSystem,
	type Fanout,
	type HeldLease,
	LeaseHeldError,
	LeaseLostError,
	openHarnessStorage,
	publish,
	topics,
	withLease,
} from "@heygofer/db";
import { isDeleted } from "@heygofer/core/auth";
import type { Sql } from "@heygofer/ports";
import type pg from "pg";
import type { InputHooks } from "./wake.ts";

const context: Context = BACKGROUND_CONTEXT;
const SETTLE_MS = 10_000;
const SETTLE_POLL_MS = 50;

export type BotHarnessOptions = Omit<HarnessOptions, "onWake" | "onReport">;

export interface RunningBot {
	readonly botId: string;
	readonly accountId: string;
	readonly harness: Harness;
	readonly lease: HeldLease;
	begin?(): boolean;
	end?(): void;
}

export interface SleepClock {
	now(): number;
	set(fire: () => void, ms: number): unknown;
	clear(timer: unknown): void;
}

const REAL_CLOCK: SleepClock = {
	now: () => Date.now(),
	set: (fire, ms) => setTimeout(fire, ms),
	clear: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

/**
 * Calls `due` once `at` has passed, and returns what cancels it. A timer can fire a few milliseconds early: one that
 * does is armed again for the rest, since resuming before the sleep's end does nothing and nothing else would wake the
 * run (its wake has not changed). Found live: a model retry's backoff never ended, and the bot showed "Thinking" for good.
 */
export function sleepUntil(at: number, due: () => void, clock: SleepClock = REAL_CLOCK): () => void {
	let timer: unknown;
	const arm = () => {
		timer = clock.set(() => (clock.now() < at ? arm() : due()), Math.max(0, at - clock.now()));
	};
	arm();
	return () => clock.clear(timer);
}

export class AccountDeleted extends Error {
	constructor(botId: string) {
		super(`bot ${botId}: its account was deleted`);
	}
}

export interface BotRunnerOptions {
	pool: pg.Pool;
	fanout: Fanout;
	harnessOptions(botId: string, accountId: string): BotHarnessOptions | Promise<BotHarnessOptions>;
	onOpen?(bot: RunningBot): void | Promise<void>;
	onClose?(bot: RunningBot): void | Promise<void>;
	onWake?(bot: RunningBot, wake: Wake): void | Promise<void>;
	leaseTtlMs?: number;
	idleMs?: number;
	settleMs?: number;
	inputHooks?: InputHooks;
}

export interface BotRunner {
	wake<T>(
		botId: string,
		accountId: string,
		work?: (bot: RunningBot) => Promise<T>,
	): Promise<{ where: "here"; result: T | undefined } | { where: "elsewhere" }>;
	running(): readonly string[];
	held(botId: string): RunningBot | undefined;
	readonly inputHooks?: InputHooks;
	drain(): Promise<void>;
}

interface OpenBot extends RunningBot {
	readonly done: Promise<void>;
	touch(): void;
	begin(): boolean;
	end(): void;
	settled(deadline: number): Promise<void>;
	close(): void;
}

export function createBotRunner(options: BotRunnerOptions): BotRunner {
	const open = new Map<string, Promise<OpenBot>>();
	const readyBots = new Map<string, OpenBot>();
	const leaseTtlMs = options.leaseTtlMs ?? 30_000;
	const idleMs = options.idleMs ?? 10_000;
	let draining = false;

	const start = (botId: string, accountId: string): Promise<OpenBot> => {
		let ready!: (bot: OpenBot) => void;
		let failed!: (error: unknown) => void;
		const opened = new Promise<OpenBot>((resolve, reject) => {
			ready = resolve;
			failed = reject;
		});
		const done = withLease(options.pool, topics.bot(botId), { ttlMs: leaseTtlMs }, async (lease) => {
			if (await asSystem(options.pool, "bot start: deleted?", (db) => isDeleted(db as Sql, accountId)))
				throw new AccountDeleted(botId);
			const storage = await openHarnessStorage({ pool: options.pool, accountId, botId, lease });
			let bot: OpenBot | undefined;
			let idle: ReturnType<typeof setTimeout> | undefined;
			let sleep: (() => void) | undefined;
			let working = 0;
			let closed = false;
			let finish!: () => void;
			const closing = new Promise<void>((resolve) => (finish = () => ((closed = true), resolve())));
			const harness = await Harness.open(
				storage,
				{
					...(await options.harnessOptions(botId, accountId)),
					onReport: (report) => {
						if (report.kind !== "storage_failed") return;
						if (!(report.error instanceof LeaseLostError))
							console.error(`bot ${botId}: its storage failed, so it closes`, report.error);
						finish();
					},
					onWake: (wake) => {
						if (bot === undefined) return;
						const open = bot;
						const kept = open.begin();
						void Promise.resolve(options.onWake?.(open, wake))
							.catch(async (error: unknown) => {
								console.error(`bot ${botId}: the end of its turn failed`, error);
								if (!wake.active) await publish(options.pool, { topic: topics.botWork(botId) });
							})
							.catch((error: unknown) => console.error(`bot ${botId}: waiting input`, error))
							.finally(() => kept && open.end());
						sleep?.();
						sleep = undefined;
						if (wake.at !== undefined) {
							const open = harness;
							sleep = sleepUntil(wake.at, () => open.resume());
						}
						if (wake.active) {
							if (idle) clearTimeout(idle);
							idle = undefined;
						} else bot.touch();
					},
				},
				context,
			);
			const touch = () => {
				if (idle) clearTimeout(idle);
				if (closed) return;
				idle = setTimeout(() => {
					if (!closed && !harness.wake().active && working === 0) finish();
				}, idleMs);
			};
			bot = {
				botId,
				accountId,
				harness,
				lease,
				done: Promise.resolve(),
				touch,
				begin() {
					if (closed) return false;
					working++;
					return true;
				},
				end() {
					working--;
					touch();
				},
				async settled(deadline) {
					while (working > 0 && !closed && Date.now() < deadline)
						await new Promise<void>((resolve) => setTimeout(resolve, SETTLE_POLL_MS));
				},
				close: () => finish(),
			};
			lease.signal.addEventListener("abort", () => finish(), { once: true });
			readyBots.set(botId, bot);
			try {
				await options.onOpen?.(bot);
				await options.onWake?.(bot, harness.wake());
				harness.resume();
				ready(bot);
				bot.touch();
				await closing;
			} finally {
				if (idle) clearTimeout(idle);
				sleep?.();
				await harness.close(context).catch((error: unknown) => console.error(`bot ${botId}: close failed`, error));
				await Promise.resolve(options.onClose?.(bot)).catch((error: unknown) =>
					console.error(`bot ${botId}: onClose failed`, error),
				);
			}
		}).catch((error: unknown) => {
			failed(error);
			if (!(error instanceof LeaseHeldError) && !(error instanceof LeaseLostError))
				console.error(`bot ${botId} stopped`, error);
		});
		const entry = opened.then((bot) => ({ ...bot, done }));
		open.set(botId, entry);
		void entry.then((bot) => readyBots.set(botId, bot)).catch(() => undefined);
		void done.finally(() => {
			if (open.get(botId) === entry) open.delete(botId);
			readyBots.delete(botId);
		});
		entry.catch(() => {
			if (open.get(botId) === entry) open.delete(botId);
		});
		return entry;
	};

	return {
		async wake(botId, accountId, work) {
			let bot: OpenBot;
			for (;;) {
				if (draining && !open.has(botId)) {
					await publish(options.pool, { topic: topics.botWork(botId) });
					return { where: "elsewhere" };
				}
				try {
					bot = await (open.get(botId) ?? start(botId, accountId));
				} catch (error) {
					if (!(error instanceof LeaseHeldError)) throw error;
					await publish(options.pool, { topic: topics.botWork(botId) });
					return { where: "elsewhere" };
				}
				if (bot.begin()) break;
				await bot.done;
			}
			try {
				return { where: "here", result: work ? await work(bot) : undefined };
			} finally {
				bot.end();
			}
		},
		running: () => [...open.keys()],
		held: (botId) => (open.has(botId) ? readyBots.get(botId) : undefined),
		...(options.inputHooks ? { inputHooks: options.inputHooks } : {}),
		async drain() {
			draining = true;
			const bots = await Promise.allSettled(open.values());
			const deadline = Date.now() + (options.settleMs ?? SETTLE_MS);
			await Promise.all(
				bots.map(async (bot) => {
					if (bot.status !== "fulfilled") return;
					await bot.value.settled(deadline);
					bot.value.close();
				}),
			);
			await Promise.allSettled(bots.map((bot) => (bot.status === "fulfilled" ? bot.value.done : undefined)));
		},
	};
}
