import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import type { Grant } from "@heygofer/protocol";
import {
	type AgentChange,
	ConversationBusy,
	type InputEntry,
	LiveDoc,
	UserEntry,
	type UserInput,
} from "@knightcode/durable";
import { type Fanout, inAccount, publish, topics } from "@heygofer/db";
import { isPaused } from "@heygofer/core/bots";
import { addHostEntry, HANDOVER_EVENT, type RoutineRunShown } from "@heygofer/core/threads";
import type { OutsideSource } from "@heygofer/core/approvals";
import type { RoutineRunSpec } from "@heygofer/core/routines";
import type { Sql } from "@heygofer/ports";
import type pg from "pg";
import { AccountDeleted, type BotRunner, type RunningBot } from "./runner.ts";

const context = BACKGROUND_CONTEXT;

export type BotInput =
	| {
			kind?: "input";
			requestId: string;
			content: UserInput;
			whenBusy?: "steer" | "followUp" | "idle";
			afterCard?: boolean;
			grant?: Grant;
			recall?: string;
			entry?: InputEntry;
			routine?: RoutineStart;
			handover?: string;
	  }
	| { kind: "stop"; requestId: string }
	| { kind: "configure"; requestId: string; change: Pick<AgentChange, "model" | "thinkingLevel"> }
	| { kind: "clear"; requestId: string }
	| { kind: "retry"; requestId: string }
	| { kind: "note"; requestId: string; entryKind: string; text: string }
	| { kind: "observe"; requestId: string; prompt: string }
	| {
			kind: "alongside";
			requestId: string;
			routineId: string;
			name: string;
			prompt: string;
			grant?: Grant;
			shown: RoutineRunShown;
	  };

export type RoutineStart = { routineId: string; run: RoutineRunSpec; ownerRequest: string; outside: OutsideSource[] };

export const RECALL_TEXT_MAX = 2000;
const WAKE_AGAIN_MS = [2_000, 20_000, 120_000];

export async function wakeRun(
	pool: pg.Pool,
	runner: BotRunner,
	accountId: string,
	botId: string,
	input: BotInput,
): Promise<void> {
	await inAccount(pool, accountId, (db) => queueInput(db, accountId, botId, input));
	wakeBot(pool, runner, accountId, botId);
}

const wakingLater = new WeakMap<BotRunner, Set<string>>();

async function wakeLater(pool: pg.Pool, runner: BotRunner, accountId: string, botId: string): Promise<void> {
	const bots = wakingLater.get(runner) ?? new Set<string>();
	wakingLater.set(runner, bots);
	if (bots.has(botId)) return;
	bots.add(botId);
	try {
		for (const wait of WAKE_AGAIN_MS) {
			await new Promise<void>((resolve) => setTimeout(resolve, wait).unref());
			try {
				await takeAll(pool, runner, accountId, botId);
				return;
			} catch (error) {
				if (error instanceof AccountDeleted) return;
				console.error(`bot ${botId}: could not take its stored inputs`, error);
			}
		}
	} finally {
		bots.delete(botId);
	}
}

export async function queueInput(
	sql: Pick<Sql, "query">,
	accountId: string,
	botId: string,
	input: BotInput,
): Promise<void> {
	await sql.query(
		"INSERT INTO bot_inputs (id, account_id, bot_id, input) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING",
		[input.requestId, accountId, botId, JSON.stringify(input)],
	);
}

const takeAll = (pool: pg.Pool, runner: BotRunner, accountId: string, botId: string) =>
	runner.wake(botId, accountId, (bot) => takeInputs(pool, bot, runner.inputHooks));

export function wakeBot(pool: pg.Pool, runner: BotRunner, accountId: string, botId: string): void {
	void takeAll(pool, runner, accountId, botId).catch((error: unknown) => {
		if (error instanceof AccountDeleted) return;
		console.error(`bot ${botId}: could not take its stored inputs`, error);
		void wakeLater(pool, runner, accountId, botId);
	});
}

export interface InputHooks {
	waits?(bot: RunningBot, input: Extract<BotInput, { content: unknown }>): Promise<boolean>;
	beforeSubmit?(bot: RunningBot, input: Extract<BotInput, { content: unknown }>): Promise<void>;
	onAdmitted?(bot: RunningBot, input: BotInput, submissionId: string): Promise<void>;
	observe?(bot: RunningBot, input: Extract<BotInput, { kind: "observe" }>): Promise<void>;
	alongside?(bot: RunningBot, input: Extract<BotInput, { kind: "alongside" }>): Promise<void>;
	stopped?(bot: RunningBot): Promise<void>;
}

const taking = new WeakMap<RunningBot["harness"], Promise<unknown>>();

export function takeInputs(pool: pg.Pool, bot: RunningBot, hooks?: InputHooks): Promise<number> {
	const before = taking.get(bot.harness) ?? Promise.resolve();
	const next = before.then(
		() => takeStored(pool, bot, hooks),
		() => takeStored(pool, bot, hooks),
	);
	taking.set(bot.harness, next);
	return next;
}

async function takeStored(pool: pg.Pool, bot: RunningBot, hooks?: InputHooks): Promise<number> {
	const { rows } = await inAccount(pool, bot.accountId, (db) =>
		db.query<{ id: string; input: string }>(
			"SELECT id, input FROM bot_inputs WHERE bot_id = $1 ORDER BY created_at, id",
			[bot.botId],
		),
	);
	const root = await bot.harness.root(context);
	const paused = await inAccount(pool, bot.accountId, (db) => isPaused(db as Sql, bot.accountId, bot.botId));
	let taken = 0;
	for (const row of rows) {
		const input = JSON.parse(row.input) as BotInput;
		if (paused && input.kind !== "stop" && input.kind !== "configure" && input.kind !== "clear") continue;
		if (input.kind === "stop") {
			await root.abort(context);
			await hooks?.stopped?.(bot);
		} else if (input.kind === "configure") await root.configure(input.change, context);
		else if (input.kind === "clear") await root.reset(undefined, context);
		else if (input.kind === "retry")
			await root.submit({ type: "continue", requestId: input.requestId }, context).catch((error: unknown) => {
				if (!(error instanceof ConversationBusy)) throw error;
				return sayRetryDropped(pool, bot, input.requestId);
			});
		else if (input.kind === "note")
			await root.submit(
				{
					type: "write",
					requestId: input.requestId,
					entry: { kind: input.entryKind, model: [{ role: "user", content: input.text, timestamp: Date.now() }] },
				},
				context,
			);
		else if (input.kind === "observe") await hooks?.observe?.(bot, input);
		else if (input.kind === "alongside") await hooks?.alongside?.(bot, input);
		else if (!(await submitInput(pool, bot, input, hooks))) continue;
		taken++;
		await inAccount(pool, bot.accountId, (db) => db.query("DELETE FROM bot_inputs WHERE id = $1", [row.id]));
	}
	return taken;
}

async function sayRetryDropped(pool: pg.Pool, { accountId, botId }: RunningBot, requestId: string): Promise<void> {
	await inAccount(pool, accountId, (db) =>
		addHostEntry(db as Sql, accountId, botId, {
			kind: "event",
			id: `dropped-${requestId}`,
			text: "Retry did not run, because newer work had already started. If that does not cover your earlier request, send it again.",
			createdAt: Date.now(),
		}),
	);
	await publish(pool, { topic: topics.botCards(botId) });
}

async function submitInput(
	pool: pg.Pool,
	bot: RunningBot,
	input: Extract<BotInput, { content: unknown }>,
	hooks?: InputHooks,
): Promise<boolean> {
	if (await hooks?.waits?.(bot, input)) return false;
	const root = await bot.harness.root(context);
	const busy = (await bot.harness.snapshot(LiveDoc, root.id, context))?.run !== undefined;
	if (busy && input.whenBusy === "idle") return false;
	await hooks?.beforeSubmit?.(bot, input);
	const submission = await root
		.submit(
			{
				type: "input",
				content: input.content,
				requestId: input.requestId,
				whenBusy: input.whenBusy === "idle" ? "reject" : (input.whenBusy ?? "steer"),
				entry: input.entry ?? { kind: UserEntry.kind, data: { sentAs: input.requestId } },
			},
			context,
		)
		.catch((error: unknown) => {
			if (error instanceof ConversationBusy) return undefined;
			throw error;
		});
	if (!submission) return false;
	await hooks?.onAdmitted?.(bot, input, String(submission.id));
	const handover = input.handover;
	if (busy && handover) {
		await inAccount(pool, bot.accountId, (db) =>
			addHostEntry(db as Sql, bot.accountId, bot.botId, {
				kind: "event",
				id: `${HANDOVER_EVENT}${input.requestId}`,
				text: handover,
				createdAt: Date.now(),
			}),
		);
		await publish(pool, { topic: topics.botCards(bot.botId) });
	}
	return true;
}

export function inputHooks(pool: pg.Pool, fanout: Pick<Fanout, "subscribe">, hooks?: InputHooks) {
	const listening = new Map<string, () => void>();
	return {
		async onOpen(bot: RunningBot): Promise<void> {
			let taking = Promise.resolve();
			const take = () => {
				taking = taking
					.then(() => takeInputs(pool, bot, hooks))
					.then(() => bot.harness.resume())
					.catch((error: unknown) => console.error(`bot ${bot.botId}: taking new work failed`, error));
				return taking;
			};
			listening.get(bot.botId)?.();
			listening.set(
				bot.botId,
				fanout.subscribe(topics.botWork(bot.botId), () => void take()),
			);
			await take();
		},
		onClose(bot: RunningBot): void {
			listening.get(bot.botId)?.();
			listening.delete(bot.botId);
		},
	};
}
