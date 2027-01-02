import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import { type Grant, previewLine } from "@heygofer/protocol";
import {
	type AgentChange,
	type Conversation,
	ConversationBusy,
	InboxDoc,
	type ConversationId,
	type SubmissionId,
	type InputEntry,
	LiveDoc,
	ROOT_CONVERSATION_ID,
	UserEntry,
	type UserInput,
} from "@knightcode/durable";
import { assertLeaseHeld, botStorageKey, type Fanout, inAccount, publish, topics } from "@heygofer/db";
import { isPaused } from "@heygofer/core/bots";
import { addHostEntry, HANDOVER_EVENT, hostNote, typedWords, type RoutineRunShown } from "@heygofer/core/threads";
import type { OutsideSource } from "@heygofer/core/approvals";
import type { BotMessage } from "@heygofer/core/groups";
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
			afterCard?: string;
			answers?: string[];
			carries?: OutsideSource;
			outside?: OutsideSource | null;
			grant?: Grant;
			recall?: string;
			entry?: InputEntry;
			routine?: RoutineStart;
			handover?: string;
			typed?: true;
			spoke?: { text: string; answered: string };
			chain?: { hop: number; intent: BotMessage["intent"] };
	  }
	| { kind: "stop"; requestId: string; run?: string; why?: string; queued?: QueuedWords[] }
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

const RECALL_TEXT_MAX = 2000;
export const recallText = (text: string): string =>
	text.length <= RECALL_TEXT_MAX
		? text
		: `${text.slice(0, RECALL_TEXT_MAX / 2).toWellFormed()}\n${text.slice(1 - RECALL_TEXT_MAX / 2).toWellFormed()}`;
const UNREAD_NAMED = 3;
const WAKE_AGAIN_MS = [2_000, 20_000, 120_000];
const CARDS_AGAIN_MS = 2_000;

export const noteInput = (
	note: string,
	requestId: string,
	{ card, carries }: { card?: string; carries?: OutsideSource | undefined } = {},
): BotInput => ({
	requestId,
	content: hostNote(note),
	whenBusy: "followUp",
	afterCard: card ?? requestId.slice(requestId.indexOf(":") + 1),
	...(carries ? { carries } : {}),
});

export async function cardNoteQueued(sql: Sql, botId: string, card: string): Promise<boolean> {
	const { rows } = await sql.query(
		"SELECT 1 FROM bot_inputs WHERE bot_id = $1 AND input::jsonb ->> 'afterCard' = $2 LIMIT 1",
		[botId, card],
	);
	return rows.length > 0;
}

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
	if (!("typed" in input && input.typed)) return;
	await sql.query(
		"DELETE FROM bot_inputs WHERE id = $1 AND bot_id = $2 AND EXISTS (SELECT 1 FROM host_entries WHERE bot_id = $2 AND created_at > $3 AND entry->'unread' ? $1)",
		[input.requestId, botId, Date.now() - RESENT_WITHIN_MS],
	);
}

export async function inputKnown(
	sql: Pick<Sql, "query">,
	botId: string,
	requestId: string,
): Promise<"waiting" | "taken" | undefined> {
	const { rows } = await sql.query<{ known: "waiting" | "taken" }>(
		`SELECT 'waiting' AS known FROM bot_inputs WHERE id = $1 AND bot_id = $2
		 UNION ALL SELECT 'taken' FROM durable_submissions WHERE storage_key = $3 AND conversation_id = $6 AND request_id = $4
		 UNION ALL SELECT 'taken' FROM host_entries WHERE bot_id = $2 AND created_at > $5 AND entry->'unread' ? $1
		 LIMIT 1`,
		[
			requestId,
			botId,
			botStorageKey(botId),
			JSON.stringify(requestId),
			Date.now() - RESENT_WITHIN_MS,
			ROOT_CONVERSATION_ID,
		],
	);
	return rows[0]?.known;
}

const RESENT_WITHIN_MS = 7 * 24 * 60 * 60_000;

const takeAll = (pool: pg.Pool, runner: BotRunner, accountId: string, botId: string) =>
	runner.wake(botId, accountId, (bot) => takeInputs(pool, bot, runner.inputHooks));

export function wakeBot(pool: pg.Pool, runner: BotRunner, accountId: string, botId: string): void {
	void takeAll(pool, runner, accountId, botId).catch((error: unknown) => {
		if (error instanceof AccountDeleted) return;
		console.error(`bot ${botId}: could not take its stored inputs`, error);
		void wakeLater(pool, runner, accountId, botId);
	});
}

export function wakeForCards(runner: BotRunner, accountId: string, botId: string): void {
	void (async () => {
		if ((await runner.wake(botId, accountId)).where === "here") return;
		await new Promise<void>((resolve) => setTimeout(resolve, CARDS_AGAIN_MS).unref());
		await runner.wake(botId, accountId);
	})().catch((error: unknown) => console.error(`bot ${botId}: cards`, error));
}

export interface InputHooks {
	withdrawIfOff?(
		bot: RunningBot,
		input: Extract<BotInput, { content: unknown } | { kind: "alongside" }>,
	): Promise<boolean>;
	waits?(bot: RunningBot, input: Extract<BotInput, { content: unknown }>, behind: boolean): Promise<boolean>;
	limitsRefused?(bot: RunningBot, input: Extract<BotInput, { content: unknown } | { kind: "retry" }>): Promise<boolean>;
	beforeSubmit?(bot: RunningBot, input: Extract<BotInput, { content: unknown }>): Promise<void>;
	onAdmitted?(bot: RunningBot, input: BotInput, submissionId: string): Promise<void>;
	observe?(bot: RunningBot, input: Extract<BotInput, { kind: "observe" }>): Promise<void>;
	alongside?(bot: RunningBot, input: Extract<BotInput, { kind: "alongside" }>): Promise<void>;
	callingOff?(sql: Sql, bot: RunningBot, input: Extract<BotInput, { kind: "stop" | "clear" }>): Promise<void>;
	stopRun?(bot: RunningBot, run: string, why?: string): Promise<boolean>;
	calledOff?(bot: RunningBot): Promise<void>;
	stopped?(bot: RunningBot): Promise<void>;
	taken?(bot: RunningBot): Promise<void>;
}

const taking = new WeakMap<RunningBot["harness"], Promise<unknown>>();

export function betweenInputs<T>(harness: RunningBot["harness"], work: () => Promise<T>): Promise<T> {
	const next = (taking.get(harness) ?? Promise.resolve()).then(work, work);
	taking.set(harness, next);
	return next;
}

export const takeInputs = (pool: pg.Pool, bot: RunningBot, hooks?: InputHooks): Promise<number> =>
	betweenInputs(bot.harness, () => takeStored(pool, bot, hooks));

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
	const inputs = rows.map((row) => ({ row, input: JSON.parse(row.input) as BotInput }));
	const tried = paused ? -1 : inputs.findIndex(({ input }) => input.kind === "stop" && input.queued !== undefined);
	const [before, after] = [inputs.slice(0, Math.max(tried, 0)), inputs.slice(Math.max(tried, 0))];
	const held = before.flatMap(({ input }) => heldWords(input));
	const waiting = before.filter(({ input }) => heldWords(input).length === 0);
	let behind = false;
	let heldByTurn = false;
	const calledOff = new Set<string>();
	for (const { row, input } of [...after, ...waiting]) {
		if (calledOff.has(row.id)) continue;
		if (paused && input.kind !== "stop" && input.kind !== "configure" && input.kind !== "clear") continue;
		if (input.kind === "stop") {
			const { run } = input;
			if (run !== undefined && !input.queued && (await hooks?.stopRun?.(bot, run, input.why))) {
				calledOff.add(run);
				taken++;
				await inAccount(pool, bot.accountId, (db) => db.query("DELETE FROM bot_inputs WHERE id = $1", [row.id]));
				continue;
			}
			const queued = await noteQueued(pool, bot, root.id, input, held.splice(0), hooks);
			await root.abort(context);
			await hooks?.calledOff?.(bot);
			if (run === undefined) await hooks?.stopped?.(bot);
			await sayUnread(pool, bot, input.requestId, await neverPlaced(bot, queued), queued.filter(isHeld));
		} else if (input.kind === "configure") await root.configure(input.change, context);
		else if (input.kind === "clear") {
			await inAccount(pool, bot.accountId, async (db) => hooks?.callingOff?.(db as Sql, bot, input));
			await root.reset(undefined, context);
			await hooks?.calledOff?.(bot);
		} else if (input.kind === "retry") await retryRun(pool, bot, input, hooks);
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
		else if (await hooks?.withdrawIfOff?.(bot, input))
			console.info(`bot ${bot.botId}: ${input.requestId} did not start, because its routine is off`);
		else if (input.kind === "alongside") await hooks?.alongside?.(bot, input);
		else {
			const outcome: Awaited<ReturnType<typeof submitInput>> =
				heldByTurn && !(await turnRuns(bot)) ? "held" : await submitInput(pool, bot, input, behind, hooks);
			if (outcome !== "taken") {
				behind = true;
				heldByTurn ||= outcome === "heldByTurn";
				held.push(...heldWords(input));
				continue;
			}
		}
		taken++;
		await inAccount(pool, bot.accountId, (db) => db.query("DELETE FROM bot_inputs WHERE id = $1", [row.id]));
	}
	await hooks?.taken?.(bot);
	return taken;
}

type QueuedWords = { id: string; words: string; submission?: SubmissionId };

const heldWords = (input: BotInput): QueuedWords[] =>
	"typed" in input && input.typed ? [{ id: input.requestId, words: typedWords(input.content) ?? "" }] : [];

const isHeld = (one: QueuedWords) => one.submission === undefined;

async function noteQueued(
	pool: pg.Pool,
	bot: RunningBot,
	rootId: ConversationId,
	stop: Extract<BotInput, { kind: "stop" }>,
	held: readonly QueuedWords[],
	hooks?: InputHooks,
): Promise<QueuedWords[]> {
	const items = (await bot.harness.snapshot(InboxDoc, rootId, context))?.items ?? [];
	const waiting = items.flatMap((item) => {
		const sentAs = item.mode === "write" ? undefined : (item.entry?.data as { sentAs?: unknown } | undefined)?.sentAs;
		if (item.mode === "write" || typeof sentAs !== "string") return [];
		const words = typedWords(item.content as UserInput);
		return words === undefined ? [] : [{ id: sentAs, words, submission: item.id }];
	});
	const queued = [
		...new Map([...(stop.queued ?? []), ...waiting, ...held].map((one) => [one.submission ?? one.id, one])).values(),
	];
	await inAccount(pool, bot.accountId, async (db) => {
		await assertLeaseHeld(db, bot.lease);
		const noted: BotInput = { ...stop, queued };
		await db.query("UPDATE bot_inputs SET input = $1 WHERE id = $2", [JSON.stringify(noted), stop.requestId]);
		await hooks?.callingOff?.(db as Sql, bot, stop);
	});
	return queued;
}

async function neverPlaced(bot: RunningBot, queued: readonly QueuedWords[]): Promise<QueuedWords[]> {
	const records = await Promise.all(
		queued.map(async ({ submission }) =>
			submission === undefined ? undefined : (await bot.harness.submission(submission, context))?.status(context),
		),
	);
	return queued.filter((_, index) => records[index]?.status === "unanswered" && records[index].entry === undefined);
}

async function sayUnread(
	pool: pg.Pool,
	{ accountId, botId, lease }: RunningBot,
	stopId: string,
	withdrawn: readonly QueuedWords[],
	held: readonly QueuedWords[],
): Promise<void> {
	const said = await inAccount(pool, accountId, async (db) => {
		await assertLeaseHeld(db, lease);
		const remove = async (ids: readonly string[]) =>
			(
				await db.query<{ id: string }>("DELETE FROM bot_inputs WHERE bot_id = $1 AND id = ANY($2) RETURNING id", [
					botId,
					ids,
				])
			).rows.map((row) => row.id);
		if ((await remove([stopId])).length === 0) return false;
		const gone = new Set(await remove(held.map((one) => one.id)));
		const unread = [...withdrawn, ...held.filter((one) => gone.has(one.id))];
		if (unread.length === 0) return false;
		const named = unread.slice(0, UNREAD_NAMED).map((one) => `“${previewLine(one.words, 80) || "a file"}”`);
		const more = unread.length - named.length;
		await addHostEntry(db as Sql, accountId, botId, {
			kind: "event",
			id: `unread-${stopId}`,
			text: `Stopped before reading ${new Intl.ListFormat("en").format(more > 0 ? [...named, `${more} more`] : named)}.`,
			createdAt: Date.now(),
			unread: unread.map((one) => one.id),
		});
		return true;
	});
	if (said) await publish(pool, { topic: topics.botCards(botId) });
}

const noting = new WeakMap<RunningBot["harness"], Promise<unknown>>();

export const lastInputNoted = (harness: RunningBot["harness"]): Promise<unknown> =>
	noting.get(harness) ?? Promise.resolve();

function submitNoted(
	bot: RunningBot,
	input: Extract<BotInput, { content: unknown } | { kind: "retry" }>,
	what: Parameters<Conversation["submit"]>[0],
	hooks?: InputHooks,
): Promise<boolean> {
	const noted = (async () => {
		const root = await bot.harness.root(context);
		const submission = await root.submit(what, context).catch((error: unknown) => {
			if (error instanceof ConversationBusy) return undefined;
			throw error;
		});
		if (submission) await hooks?.onAdmitted?.(bot, input, String(submission.id));
		return submission !== undefined;
	})();
	noting.set(
		bot.harness,
		noted.catch(() => undefined),
	);
	return noted;
}

async function retryRun(
	pool: pg.Pool,
	bot: RunningBot,
	input: Extract<BotInput, { kind: "retry" }>,
	hooks?: InputHooks,
): Promise<void> {
	if (await hooks?.limitsRefused?.(bot, input)) return;
	if (!(await submitNoted(bot, input, { type: "continue", requestId: input.requestId }, hooks)))
		await sayRetryDropped(pool, bot, input.requestId);
}

async function sayRetryDropped(pool: pg.Pool, { accountId, botId }: RunningBot, requestId: string): Promise<void> {
	await inAccount(pool, accountId, async (db) => {
		await db.query("DELETE FROM run_inputs WHERE request_id = $1 AND bot_id = $2", [requestId, botId]);
		await addHostEntry(db as Sql, accountId, botId, {
			kind: "event",
			id: `dropped-${requestId}`,
			text: "Retry did not run, because newer work had already started. If that does not cover your earlier request, send it again.",
			createdAt: Date.now(),
		});
	});
	await publish(pool, { topic: topics.botCards(botId) });
}

async function turnRuns({ harness }: RunningBot): Promise<boolean> {
	const { id } = await harness.root(context);
	return (await harness.snapshot(LiveDoc, id, context))?.run !== undefined;
}

async function submitInput(
	pool: pg.Pool,
	bot: RunningBot,
	input: Extract<BotInput, { content: unknown }>,
	behind: boolean,
	hooks?: InputHooks,
): Promise<"taken" | "held" | "heldByTurn"> {
	const busy = await turnRuns(bot);
	if (await hooks?.waits?.(bot, input, behind)) return busy || (await turnRuns(bot)) ? "heldByTurn" : "held";
	if (busy && input.whenBusy === "idle") return "heldByTurn";
	if (await hooks?.limitsRefused?.(bot, input)) return "taken";
	await hooks?.beforeSubmit?.(bot, input);
	const submitted = await submitNoted(
		bot,
		input,
		{
			type: "input",
			content: input.content,
			requestId: input.requestId,
			whenBusy: !busy || input.whenBusy === "idle" ? "reject" : (input.whenBusy ?? "steer"),
			entry: input.entry ?? { kind: UserEntry.kind, data: { sentAs: input.requestId } },
		},
		hooks,
	);
	if (!submitted) return input.whenBusy === "idle" ? "heldByTurn" : submitInput(pool, bot, input, behind, hooks);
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
	return "taken";
}

export function inputHooks(pool: pg.Pool, fanout: Pick<Fanout, "subscribe">, hooks?: InputHooks) {
	const listening = new Map<string, () => void>();
	return {
		async onOpen(bot: RunningBot): Promise<void> {
			let taking = Promise.resolve();
			let again: NodeJS.Timeout | undefined;
			let failures = 0;
			let closed = false;
			const failed = (error: unknown) => {
				if (closed) return;
				console.error(`bot ${bot.botId}: taking new work failed`, error);
				const wait = WAKE_AGAIN_MS[failures++];
				if (wait === undefined) return;
				clearTimeout(again);
				again = setTimeout(() => void take(), wait).unref();
			};
			const take = () => {
				taking = taking
					.then(async () => {
						if (closed) return;
						const kept = bot.begin?.();
						try {
							await takeInputs(pool, bot, hooks);
						} finally {
							if (kept) bot.end?.();
						}
						failures = 0;
						clearTimeout(again);
						bot.harness.resume();
					})
					.catch(failed);
				return taking;
			};
			listening.get(bot.botId)?.();
			const stop = fanout.subscribe(topics.botWork(bot.botId), () => {
				failures = 0;
				void take();
			});
			listening.set(bot.botId, () => {
				closed = true;
				clearTimeout(again);
				stop();
			});
			await take();
		},
		onClose(bot: RunningBot): void {
			listening.get(bot.botId)?.();
			listening.delete(bot.botId);
		},
	};
}
