import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import { RoutineStore, settleRunItems, takeRunVerdict } from "@heygofer/core/routines";
import { addHostEntry, hostEntry, statusOf, viewOfFrames } from "@heygofer/core/threads";
import { framesSince } from "@heygofer/db";
import type { Database, Sql } from "@heygofer/ports";
import { jsonbText, type RoutineRunEntry } from "@heygofer/protocol";
import type { Extension, Harness, SubmissionId } from "@knightcode/durable";
import type pg from "pg";
import type { BotRunner, RunningBot } from "../runs/runner.ts";
import { type BotInput, queueInput, wakeBot } from "../runs/wake.ts";
import { reportId } from "@heygofer/core/channels";
import type { RoutineSaid } from "../channels/routine-chat.ts";
import { cardsChanged } from "./actions.ts";
import {
	answerText,
	keepBeside,
	keepLimits,
	laneOf,
	LimitsNotKept,
	lockLane,
	lockSettling,
	notFound,
	pendingRoutine,
	routineRecord,
	type RunningBeside,
	runningBeside,
	submissionsOf,
	tellUnread,
} from "./lane.ts";
import { routinesChanged } from "./routines.ts";

const context = BACKGROUND_CONTEXT;

const RECENT = 8;

export type AlongsideInput = Extract<BotInput, { kind: "alongside" }>;

export async function sideRoutine(
	database: Database,
	harness: Harness,
	accountId: string,
	botId: string,
	conversationId: string,
): Promise<{ routineId: string; lane: string } | undefined> {
	const running = await database.account(accountId, (sql) => runningBeside(sql, botId));
	if (running?.conversationId === undefined) return undefined;
	const lane = await laneOf(harness, conversationId);
	return lane === running.conversationId ? { routineId: running.routineId, lane } : undefined;
}

export interface AlongsideConfig {
	pool: pg.Pool;
	database: Database;
	runner(): BotRunner;
	told?(botId: string, text: string): Promise<void>;
	inOwnersChat?(bot: { accountId: string; botId: string }, said: RoutineSaid): Promise<void>;
	reported?(
		sql: Sql,
		store: RoutineStore,
		ran: { routineId: string; requestId: string },
		report: string,
	): Promise<(() => Promise<void>) | undefined>;
}

export async function startAlongside(
	config: AlongsideConfig,
	bot: RunningBot,
	input: AlongsideInput,
	extensions: readonly Extension[],
): Promise<void> {
	const { accountId, botId, harness } = bot;
	const recent = viewOfFrames(await framesSince(config.pool, accountId, botId, undefined))
		.entries.flatMap((entry) =>
			entry.kind === "message" && !entry.from
				? [`${entry.role === "user" ? "Owner" : "You"}: ${entry.text.slice(0, 600)}`]
				: [],
		)
		.slice(-RECENT);
	const content = [
		input.prompt,
		"You are running beside your chat with the owner, which is busy with other work, so this runs on time instead of waiting. When you finish, your final answer is posted in that chat as your message: write it for the owner.",
		...(recent.length ? [`The chat's latest messages, for context:\n${recent.join("\n")}`] : []),
	].join("\n\n");
	const model = await config.database.account(accountId, async (sql) => {
		const { botModel } = await import("@heygofer/core/bots");
		return botModel(sql, botId);
	});
	const begun = await config.database.account(accountId, (sql) => runningBeside(sql, botId));
	if (begun?.requestId === input.requestId && begun.submissionId !== undefined) {
		await config.database.account(accountId, (sql) =>
			sql.query("DELETE FROM bot_inputs WHERE id = $1", [input.requestId]),
		);
		return;
	}
	const refuse = () =>
		refuseRun(config, bot, input.requestId, {
			why: "another routine was running beside the chat",
			routineId: input.routineId,
			said: `Routine "${input.name}" did not run, because another routine was running beside the chat.`,
		});
	if (begun && begun.requestId !== input.requestId) return refuse();
	const kept =
		begun?.conversationId !== undefined
			? await harness.conversation(Number(begun.conversationId) as never, context)
			: undefined;
	const conversation =
		kept ??
		(await harness.createConversation(
			{ ownership: { kind: "ownerless" }, agent: { ...(model ? { model } : {}), extensions: [...extensions] } },
			context,
		));
	const running: RunningBeside = {
		requestId: input.requestId,
		routineId: input.routineId,
		name: input.name,
		...(input.grant ? { grant: input.grant } : {}),
		...(input.shown.source === "test" ? { test: true } : {}),
		startedAt: (kept && begun?.startedAt) || Date.now(),
		conversationId: String(conversation.id),
	};
	const keep = (sql: Sql, record: RunningBeside) => keepBeside(sql, accountId, botId, record, JSON.stringify(record));
	if (!(await config.database.account(accountId, (sql) => keep(sql, running)))) return refuse();
	const submission = await conversation.submit(
		{ type: "input", content, requestId: input.requestId, whenBusy: "followUp" },
		context,
	);
	const started = config.database.account(accountId, async (sql) => {
		await sql.query(
			"INSERT INTO run_inputs (request_id, account_id, bot_id, submission_id, grant_json, at) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (request_id) DO UPDATE SET submission_id = excluded.submission_id WHERE run_inputs.bot_id = excluded.bot_id",
			[
				input.requestId,
				accountId,
				botId,
				String(submission.id),
				input.grant ? jsonbText(input.grant) : null,
				running.startedAt!,
			],
		);
		await keep(sql, { ...running, submissionId: Number(submission.id) });
		await sql.query("DELETE FROM bot_inputs WHERE id = $1", [input.requestId]);
		await addHostEntry(sql, accountId, botId, {
			kind: "routine-run",
			id: runRowId(input.requestId),
			createdAt: Date.now(),
			...input.shown,
			status: "running",
			messages: [],
		} satisfies RoutineRunEntry);
	});
	await started.catch(async (error: unknown) => {
		if ((error as { severity?: unknown }).severity !== undefined) throw error;
		const recorded = await recordOnceAnswered(config.database, accountId, botId);
		if (recorded?.requestId !== input.requestId || recorded.submissionId !== Number(submission.id)) throw error;
		console.error(`bot ${botId}: routine beside the chat started, but the answer was lost`, error);
	});
	follow(config, bot, { ...running, submissionId: Number(submission.id) });
	await cardsChanged(config.pool, botId).catch((error: unknown) =>
		console.error(`bot ${botId}: routine beside the chat, refresh`, error),
	);
	await routinesChanged(config.pool, accountId, botId);
}

export async function refusedInput(
	config: Pick<AlongsideConfig, "database" | "pool">,
	bot: RunningBot,
	input: Extract<BotInput, { content: unknown } | { kind: "retry" }>,
): Promise<boolean> {
	const { accountId, botId } = bot;
	const limits = input.kind === "retry" ? notFound(Date.now()) : { grant: input.grant ?? null, at: Date.now() };
	try {
		await config.database.account(accountId, (sql) => keepLimits(sql, accountId, botId, input.requestId, limits));
		return false;
	} catch (error) {
		if (!(error instanceof LimitsNotKept)) throw error;
		const routineId = input.kind === "retry" ? undefined : input.routine?.routineId;
		const routine =
			routineId &&
			(await config.database.account(accountId, (sql) => new RoutineStore(sql, accountId, botId).get(routineId)));
		const run = input.kind === "retry" ? "Retry" : routine ? `Routine "${routine.name}"` : "A routine";
		await refuseRun(config, bot, input.requestId, {
			why: "its limits could not be kept",
			...(routineId ? { routineId } : {}),
			said: `${run} did not run, because its limits could not be kept.`,
			error,
		});
		return true;
	}
}

async function refuseRun(
	{ database, pool }: Pick<AlongsideConfig, "database" | "pool">,
	{ accountId, botId }: RunningBot,
	requestId: string,
	{ why, said, routineId, error }: { why: string; said: string; routineId?: string; error?: Error },
): Promise<void> {
	console.error(`bot ${botId}: ${requestId} did not start: ${why}`, ...(error ? [error] : []));
	await database.account(accountId, async (sql) => {
		const store = new RoutineStore(sql, accountId, botId);
		await store.markEnded(requestId, false);
		await store.markFailed(requestId, why);
		if (routineId) await store.endRetry(routineId, requestId);
		await sql.query("DELETE FROM bot_inputs WHERE id = $1", [requestId]);
		await addHostEntry(sql, accountId, botId, {
			kind: "event",
			id: `refused-${requestId}`,
			text: said,
			createdAt: Date.now(),
		});
	});
	const failed = (failure: unknown) => console.error(`bot ${botId}: ${requestId} did not start, refresh`, failure);
	await Promise.all([cardsChanged(pool, botId).catch(failed), routinesChanged(pool, accountId, botId).catch(failed)]);
}

const REREAD_TRIES = 15;
const REREAD_MS = 1_000;

async function recordOnceAnswered(
	database: Database,
	accountId: string,
	botId: string,
): Promise<RunningBeside | undefined> {
	for (let tried = 1; ; tried++) {
		await new Promise((resolve) => setTimeout(resolve, REREAD_MS));
		try {
			return await database.account(accountId, (sql) => runningBeside(sql, botId));
		} catch (error) {
			if (tried === REREAD_TRIES) throw error;
		}
	}
}

const STATUS_POLL_MS = 2_000;

async function firstStatus(harness: RunningBot["harness"], conversationId: unknown): Promise<string | undefined> {
	const conversation = await harness.conversation(conversationId as never, context).catch(() => undefined);
	const entries = conversation ? (await conversation.entries({}, 200, undefined, context)).items : [];
	for (const entry of entries) {
		const content = (entry.model?.[0] as { content?: unknown } | undefined)?.content;
		const call = Array.isArray(content)
			? (content as { type?: string; name?: string; arguments?: { status?: unknown } }[]).find(
					(block) => block.type === "toolCall" && block.name === "set_status",
				)
			: undefined;
		const label = call ? statusOf(call.arguments?.status) : undefined;
		if (label) return label;
	}
	return undefined;
}

const runRowId = (requestId: string) => `alongside-${requestId}`;

export async function stopAlongside(database: Database, bot: RunningBot): Promise<void> {
	const running = await database.account(bot.accountId, (sql) => runningBeside(sql, bot.botId));
	if (running?.conversationId === undefined) return;
	const conversation = await bot.harness.conversation(Number(running.conversationId) as never, context);
	await conversation?.abort(context);
}

export async function stopOneRun(
	config: Pick<AlongsideConfig, "pool" | "database">,
	{ accountId, botId, harness }: RunningBot,
	requestId: string,
	why?: string,
): Promise<boolean> {
	const placed = (await submissionsOf(harness, [requestId])).has(requestId);
	const found = await config.database.account(accountId, async (sql) => {
		await lockLane(sql, botId);
		const inChat = await pendingRoutine(sql, botId);
		if (inChat?.requestId === requestId) return { inChat };
		const store = new RoutineStore(sql, accountId, botId);
		const beside = await runningBeside(sql, botId);
		const conversation = beside?.requestId === requestId ? beside.conversationId : undefined;
		if (conversation !== undefined && beside?.submissionId !== undefined) {
			await store.noteStop(requestId, why);
			return { conversation };
		}
		const { rows } = await sql.query<{ input: string }>(
			"SELECT input FROM bot_inputs WHERE id = $1 AND bot_id = $2 FOR UPDATE",
			[requestId, botId],
		);
		if (!rows[0]) return {};
		if (placed) return { placed };
		const input = JSON.parse(rows[0].input) as BotInput;
		const routineId =
			input.kind === "alongside" ? input.routineId : "routine" in input ? input.routine?.routineId : undefined;
		await sql.query("DELETE FROM bot_inputs WHERE id = $1 AND bot_id = $2", [requestId, botId]);
		await store.noteStop(requestId, why);
		await store.markEnded(requestId, true);
		if (routineId) {
			await store.endRetry(routineId, requestId);
			const test =
				"routine" in input ? input.routine?.run?.test : input.kind === "alongside" && input.shown.source === "test";
			await store.withdrawRun(routineId, requestId, test === true);
		}
		if (beside?.requestId === requestId) await keepBeside(sql, accountId, botId, beside, "");
		return { conversation, withdrawn: true };
	});
	if (found.placed) return false;
	if (found.inChat) {
		const status = (await routineRecord(harness, found.inChat))?.status;
		return status === "done" || status === "unanswered";
	}
	if (found.conversation !== undefined)
		await (await harness.conversation(Number(found.conversation) as never, context))?.abort(context);
	if (found.withdrawn) await routinesChanged(config.pool, accountId, botId);
	return true;
}

export async function resumeAlongside(config: AlongsideConfig, bot: RunningBot, tries = 0): Promise<void> {
	try {
		const running = await config.database.account(bot.accountId, (sql) => runningBeside(sql, bot.botId));
		if (running?.submissionId !== undefined) follow(config, bot, running, tries);
	} catch (error) {
		console.error(`bot ${bot.botId}: routine beside the chat`, error);
		followAgain(config, bot, tries);
	}
}

const followed = new WeakMap<RunningBot["harness"], string>();
const waitingToFollow = new WeakSet<RunningBot["harness"]>();
const FOLLOW_AGAIN_MS = 5_000;
const FOLLOW_AGAIN_MAX_MS = 5 * 60_000;

function follow(config: AlongsideConfig, bot: RunningBot, running: RunningBeside, tries = 0): void {
	if (followed.get(bot.harness) === running.requestId) return;
	followed.set(bot.harness, running.requestId);
	void settle(config, bot, running).catch((error: unknown) => {
		console.error(`bot ${bot.botId}: routine beside the chat`, error);
		if (followed.get(bot.harness) === running.requestId) followed.delete(bot.harness);
		followAgain(config, bot, tries);
	});
}

function followAgain(config: AlongsideConfig, bot: RunningBot, tries: number): void {
	if (waitingToFollow.has(bot.harness)) return;
	waitingToFollow.add(bot.harness);
	const wait = Math.min(FOLLOW_AGAIN_MS * 2 ** tries, FOLLOW_AGAIN_MAX_MS);
	setTimeout(() => {
		waitingToFollow.delete(bot.harness);
		if (config.runner().held(bot.botId)?.harness === bot.harness) void resumeAlongside(config, bot, tries + 1);
	}, wait).unref();
}

async function settle(config: AlongsideConfig, bot: RunningBot, running: RunningBeside): Promise<void> {
	const { accountId, botId, harness } = bot;
	const submission = await harness.submission(running.submissionId as SubmissionId, context);
	let label: string | undefined;
	const conversationId = submission ? (await submission.status(context)).conversationId : undefined;
	const watch = setInterval(() => {
		if (label || conversationId === undefined) return;
		void firstStatus(harness, conversationId)
			.then(async (found) => {
				if (!found || label) return;
				label = found;
				await config.database.account(accountId, async (sql) => {
					const row = await hostEntry(sql, botId, runRowId(running.requestId));
					if (row?.kind === "routine-run" && row.status === "running")
						await addHostEntry(sql, accountId, botId, { ...row, label: found });
				});
				await cardsChanged(config.pool, botId);
			})
			.catch((error: unknown) => console.error(`bot ${botId}: routine beside the chat, status`, error));
	}, STATUS_POLL_MS);
	const settled = submission ? await submission.wait(context).finally(() => clearInterval(watch)) : undefined;
	clearInterval(watch);
	let text = "";
	if (settled?.type === "input") label ??= await firstStatus(harness, settled.conversationId);
	if (settled) text = await answerText(harness, settled);
	const ok = settled?.status === "done";
	const stopped = settled?.status === "unanswered" && settled.reason === "aborted";
	let followUp: (() => Promise<void>) | undefined;
	let unread: string | undefined;
	let quiet = false;
	const settledHere = await config.database.account(accountId, async (sql) => {
		await lockSettling(sql, running.requestId);
		if ((await runningBeside(sql, botId))?.requestId !== running.requestId) return false;
		const store = new RoutineStore(sql, accountId, botId);
		const verdict = await takeRunVerdict(sql, botId, running.requestId, ok && !text, stopped);
		await settleRunItems(
			sql,
			accountId,
			botId,
			running.routineId,
			running.requestId,
			ok && !(verdict && "failed" in verdict),
		);
		quiet = verdict !== undefined && "quiet" in verdict;
		if (quiet || (verdict && "failed" in verdict && verdict.tell)) text = "";
		if (verdict && "failed" in verdict && verdict.tell)
			unread = await tellUnread(sql, accountId, botId, running, verdict.failed);
		if (ok) {
			await store.markEnded(running.requestId, false, Date.now(), !text);
			if (verdict && "failed" in verdict) await store.markFailed(running.requestId, verdict.failed);
			else if (verdict && "note" in verdict) await store.noteOnRun(running.requestId, verdict.note);
			if (text && !running.test && !(verdict && "failed" in verdict))
				followUp = await config.reported?.(sql, store, running, text);
		} else {
			await store.markEnded(running.requestId, stopped);
			if (!stopped) await store.markFailed(running.requestId);
		}
		await store.endRetry(running.routineId, running.requestId);
		await sql.query("DELETE FROM run_inputs WHERE request_id = $1 AND bot_id = $2", [running.requestId, botId]);
		await keepBeside(sql, accountId, botId, running, "");
		const row = await hostEntry(sql, botId, runRowId(running.requestId));
		const failed = !ok || (verdict !== undefined && "failed" in verdict);
		if (row?.kind === "routine-run")
			await addHostEntry(sql, accountId, botId, {
				...row,
				...(label ? { label } : {}),
				status: stopped ? "stopped" : failed ? "failed" : text ? "done" : "quiet",
				messages: text ? [{ id: `${row.id}-answer`, text, createdAt: Date.now() }] : [],
			});
		if (text)
			await queueInput(sql, accountId, botId, {
				kind: "note",
				requestId: `alongside-note:${running.requestId}`,
				entryKind: "routine-result",
				text: `[Routine "${running.name}" ran beside this chat and posted:]\n${text.slice(0, 8_000)}`,
			});
		return true;
	});
	if (!settledHere) return;
	await cardsChanged(config.pool, botId).catch((error: unknown) =>
		console.error(`bot ${botId}: routine beside the chat, refresh`, error),
	);
	await routinesChanged(config.pool, accountId, botId);
	if (unread)
		await config
			.told?.(botId, unread)
			.catch((error: unknown) => console.error(`bot ${botId}: routine beside the chat, notification`, error));
	if (text) wakeBot(config.pool, config.runner(), accountId, botId);
	const { requestId, startedAt = Date.now() } = running;
	const answer = settled?.status === "done" && "answer" in settled ? String(settled.answer) : undefined;
	const inChat = async () => {
		if (unread) await config.inOwnersChat?.(bot, { requestId: `unread:${requestId}`, text: unread });
		if (ok && !quiet)
			await config.inOwnersChat?.(bot, {
				requestId: reportId(requestId),
				text,
				result: { answer, since: startedAt },
			});
	};
	if (!running.test)
		await inChat().catch((error: unknown) => console.error(`bot ${botId}: a routine's words in a chat app`, error));
	await followUp?.().catch((error: unknown) => console.error(`bot ${botId}: routine chain`, error));
}
