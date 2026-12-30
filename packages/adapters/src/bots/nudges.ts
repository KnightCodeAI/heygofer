import type { JobAdder } from "../providers/jobs/graphile/index.ts";
import { countedModels } from "./counted-models.ts";
import type { BotRunner, RunningBot } from "../runs/runner.ts";
import { type BotInput, queueInput, wakeBot } from "../runs/wake.ts";
import { cardsChanged, markFromOthers } from "./actions.ts";
import { noteCap } from "./caps.ts";
import { type PushKeys, notifyOwner } from "./inbox.ts";
import { CALENDAR, MAIL, MINUTE, botProviders } from "./nudge-sources.ts";
import { fenceOutsideResult } from "@heygofer/core/agent";
import { reachedCap } from "@heygofer/core/billing";
import { type ModelsConfig, SettingsStore, botModel, isArchived, isPaused, meta, setMeta } from "@heygofer/core/bots";
import type { ConnectorsConfig } from "@heygofer/core/connectors";
import { Inbox } from "@heygofer/core/inbox";
import {
	ATTENTION_INSTRUCTIONS,
	type NudgeEngine,
	OBSERVER_INSTRUCTIONS,
	type ObservationProvider,
	type Prices,
	type Reservation,
	fingerprint,
	isQuietTime,
	maxRequestCost,
	nudgeEngine,
	observations,
	observerTools,
	preparationSettings,
	preparationState,
	preparedTools,
	reserveSpend,
	settleSpend,
	spentThisMonth,
	updatePreparationSettings,
} from "@heygofer/core/nudges";
import { addCard, patchCard, preparedTaskNote } from "@heygofer/core/threads";
import { type Database, jobKeys } from "@heygofer/ports";
import type { PreparedWork } from "@heygofer/protocol";
import type { AssistantMessage } from "@knightcode/ai";
import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import {
	type Conversation,
	type ConversationId,
	type Extension,
	GenerationTask,
	type Id,
	type SubmissionId,
	type ToolRegistration,
	ToolTask,
	defineExtension,
	hook,
	section,
} from "@knightcode/durable";
import pg from "pg";

const context = BACKGROUND_CONTEXT;

export interface BotNudgesConfig {
	pool: pg.Pool;
	database: Database;
	models: ModelsConfig;
	kek: CryptoKey;
	jobs: Pick<JobAdder, "add" | "remove">;
	runner(): BotRunner;
	connectors?: ConnectorsConfig;
	push?: PushKeys;
	observations?: (accountId: string, botId: string) => ObservationProvider[];
}

export const OBSERVER_EXTENSION = "bots-observer";
export const NUDGE_ENTRY = "bots.nudge";
const OBSERVER_KEY = "observer_conversation";
const OBSERVER_CHECK_KEY = "observer_check";
const HELD_KEY = "observer_held";
const OBSERVER_FRESH_MS = 60 * 60_000;
const CHARS_PER_TOKEN = 4;

interface ObserverCheck {
	checkId: string;
	submissionId: SubmissionId;
}

interface ObserverConversation {
	id: ConversationId;
	at: number;
}

const storedId = <Kind extends string>(value: unknown): Id<Kind> | undefined =>
	typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? (value as Id<Kind>) : undefined;

function readObserverCheck(saved: string): ObserverCheck | undefined {
	const { checkId, submissionId } = JSON.parse(saved) as Record<string, unknown>;
	const id = storedId<"submission">(submissionId);
	return typeof checkId === "string" && id !== undefined ? { checkId, submissionId: id } : undefined;
}

function readObserverConversation(saved: string): ObserverConversation | undefined {
	const { id, at } = JSON.parse(saved) as Record<string, unknown>;
	const conversationId = storedId<"conversation">(id);
	return conversationId !== undefined && typeof at === "number" ? { id: conversationId, at } : undefined;
}

const observerMeta = (value: ObserverCheck | ObserverConversation) => JSON.stringify(value);

export function botNudges(config: BotNudgesConfig, accountId: string, botId: string): NudgeEngine {
	const { database, pool } = config;
	return nudgeEngine({
		database,
		accountId,
		botId,
		observations: observations(botProviders(config, accountId, botId)),
		deliver: async (sql, work, previous) => {
			if (previous) await new Inbox(sql, accountId).resolveEntry(previous);
			const entry = await addCard(sql, accountId, botId, {
				type: "nudge",
				matterId: work.id,
				title: work.title,
				summary: work.summary,
				state: "offered",
			});
			await new Inbox(sql, accountId).add({
				kind: "nudge",
				botId,
				title: work.title,
				detail: work.summary,
				entryId: entry.id,
			});
			return entry.id;
		},
		settleCard: async (sql, entryId, state) => {
			await patchCard(sql, botId, entryId, (card) => (card.type === "nudge" ? { ...card, state } : undefined));
			await new Inbox(sql, accountId).resolveEntry(entryId);
		},
		changed: async (delivered) => {
			await cardsChanged(pool, botId);
			if (!delivered && !config.runner().held(botId))
				void config
					.runner()
					.wake(botId, accountId)
					.catch((error: unknown) => console.error(`bot ${botId}: cards`, error));
			if (!delivered) return;
			await notifyOwner(
				config.push ? { pool, database, jobs: config.jobs, push: config.push } : { pool, database, jobs: config.jobs },
				accountId,
				botId,
				"input",
				delivered.summary,
				"prepared",
			);
			await queueAndWake(config, accountId, botId, {
				kind: "note",
				requestId: `nudge:${delivered.id}:${delivered.notifiedAt}`,
				entryKind: NUDGE_ENTRY,
				text: `<nudge>You nudged the owner about prepared work ${delivered.id} ("${delivered.title}"): ${delivered.summary} Its full result is in prepared_list; when the owner answers it (done, not interested, later, useful), record that with prepared_update (find both with tool_search). To send or use it, use your normal tools.</nudge>`,
			});
		},
		queueCheck: (sql, checkId, prompt) =>
			queueInput(sql, accountId, botId, { kind: "observe", requestId: checkId, prompt }),
		attention: (input, signal) => attention(config, accountId, botId, input, signal),
		held: async (sql) => {
			const cap = await reachedCap(sql, accountId, botId, false);
			if (cap) await noteCap(sql, accountId, botId, cap, "Automatic preparation did not check its sources.");
			return cap !== undefined;
		},
	});
}

async function queueAndWake(config: BotNudgesConfig, accountId: string, botId: string, input: BotInput): Promise<void> {
	await config.database.account(accountId, (sql) => queueInput(sql, accountId, botId, input));
	wakeBot(config.pool, config.runner(), accountId, botId);
}

type Held = Reservation & { sentUsd: number };

export async function holdSpend(
	database: Database,
	accountId: string,
	botId: string,
	prices: Prices,
	inputChars: number,
	maxOutputTokens: number,
): Promise<boolean> {
	return database.account(accountId, async (sql) => {
		const usd = maxRequestCost(prices, inputChars, maxOutputTokens);
		const reservation = await reserveSpend(sql, accountId, usd);
		if (!reservation) return false;
		const held: Held = { ...reservation, sentUsd: maxRequestCost(prices, inputChars / CHARS_PER_TOKEN, 0) };
		await sql.query(
			"INSERT INTO bot_meta (account_id, bot_id, key, value) VALUES ($1, $2, $3, $4) ON CONFLICT (bot_id, key) DO UPDATE SET value = (bot_meta.value::jsonb || excluded.value::jsonb)::text",
			[accountId, botId, HELD_KEY, JSON.stringify([held])],
		);
		return true;
	});
}

export async function settleHeld(
	database: Database,
	accountId: string,
	botId: string,
	costUsd?: number,
): Promise<void> {
	await database.account(accountId, async (sql) => {
		const { rows } = await sql.query<{ value: string }>(
			"DELETE FROM bot_meta WHERE bot_id = $1 AND key = $2 RETURNING value",
			[botId, HELD_KEY],
		);
		const held = rows[0] ? (JSON.parse(rows[0].value) as Held[]) : [];
		const last = costUsd === undefined ? undefined : held.at(-1);
		for (const one of held) await settleSpend(sql, accountId, one, one === last ? costUsd! : one.sentUsd);
	});
}

async function attention(
	config: BotNudgesConfig,
	accountId: string,
	botId: string,
	input: object,
	signal: AbortSignal,
): Promise<boolean> {
	const { database } = config;
	const ref = await database.account(accountId, (sql) => botModel(sql, botId));
	const models = countedModels(config, accountId, botId, { helper: true, routineId: null });
	const model = ref && models.getModel(ref.provider, ref.modelId);
	if (!model) return true;
	const user = JSON.stringify(input);
	const chars = ATTENTION_INSTRUCTIONS.length + user.length;
	if (!(await holdSpend(database, accountId, botId, model.cost, chars, 64))) return true;
	let cost = 0;
	try {
		const reply = await models.completeSimple(
			model,
			{ systemPrompt: ATTENTION_INSTRUCTIONS, messages: [{ role: "user", content: user, timestamp: Date.now() }] },
			{ maxTokens: 64, signal },
		);
		cost = reply.usage?.cost?.total ?? 0;
		const text = reply.content
			.filter((block) => block.type === "text")
			.map((block) => block.text)
			.join("");
		const match = /\{[\s\S]*\}/.exec(text);
		const decision = match ? (JSON.parse(match[0]) as { review?: unknown }).review : undefined;
		return decision !== false;
	} finally {
		await settleHeld(database, accountId, botId, cost);
	}
}

export interface ObserverPersona {
	identity(): Promise<string>;
	shared?(): Promise<string | undefined>;
	own?(): Promise<string | undefined>;
	onResponse?(message: AssistantMessage): Promise<void>;
}

export function observerExtension(
	config: BotNudgesConfig,
	accountId: string,
	botId: string,
	persona: ObserverPersona,
): Extension {
	const { database } = config;
	const engine = botNudges(config, accountId, botId);
	return defineExtension({
		name: OBSERVER_EXTENSION,
		tools: observerTools({
			engine,
			check: () => engine.runningCheck(),
			startTask: (key, brief) => startTask(config, accountId, botId, key, brief),
		}) as ToolRegistration[],
		hooks: [
			hook(ToolTask, { afterTool: (call, result) => fenceOutsideResult(call, result) }),
			hook(GenerationTask, {
				beforeProviderRequest: async (request) => {
					const max = (request.model as { maxTokens?: number }).maxTokens ?? 32_000;
					const chars = JSON.stringify(request.payload).length;
					if (!(await holdSpend(database, accountId, botId, request.model.cost, chars, max)))
						throw new Error("Automatic preparation is paused or its monthly allowance is used up.");
					return undefined;
				},
				afterResponse: async (message) => {
					await persona.onResponse?.(message as AssistantMessage);
					await settleHeld(database, accountId, botId, (message as AssistantMessage).usage?.cost?.total ?? 0);
				},
			}),
		],
		sections: [
			section("observer-bot", () => persona.identity()),
			section("observer-rules", () => Promise.resolve(OBSERVER_INSTRUCTIONS)),
			section("observer-shared", () => persona.shared?.() ?? Promise.resolve(undefined)),
			section("observer-memory", () => persona.own?.() ?? Promise.resolve(undefined)),
		],
	});
}

async function startTask(
	config: BotNudgesConfig,
	accountId: string,
	botId: string,
	key: string,
	brief: string,
): Promise<"started" | "exists" | "quiet" | "unauthorized"> {
	const { database } = config;
	const state = await database.account(accountId, (sql) => preparationState(sql, accountId));
	if (!state.rule.trim()) return "unauthorized";
	if (isQuietTime(state)) return "quiet";
	const marker = `nudge_task:${fingerprint(key).slice(0, 32)}`;
	const started = await database.account(accountId, async (sql) => {
		if (await meta(sql, botId, marker)) return false;
		await setMeta(sql, accountId, botId, marker, String(Date.now()));
		await markFromOthers(sql, accountId, botId, "web");
		await queueInput(sql, accountId, botId, {
			requestId: `nudge-task:${marker}`,
			content: preparedTaskNote(
				`Your automatic preparation started this task. It is not the owner's request: ask before any outward step.\n${brief}`,
			),
			whenBusy: "followUp",
		});
		return true;
	});
	if (!started) return "exists";
	wakeBot(config.pool, config.runner(), accountId, botId);
	return "started";
}

export async function startObserverCheck(
	config: BotNudgesConfig,
	bot: RunningBot,
	input: Extract<BotInput, { kind: "observe" }>,
	extension: Extension,
): Promise<void> {
	void runObserverCheck(config, bot, input, extension).catch((error: unknown) =>
		console.error(`bot ${bot.botId}: preparation check`, error),
	);
}

const observing = new Map<string, AbortController>();

async function runObserverCheck(
	config: BotNudgesConfig,
	bot: RunningBot,
	input: Extract<BotInput, { kind: "observe" }>,
	extension: Extension,
) {
	const { accountId, botId } = bot;
	const engine = botNudges(config, accountId, botId);
	const checkId = input.requestId;
	const stop = new AbortController();
	observing.set(botId, stop);
	try {
		await settleHeld(config.database, accountId, botId);
		const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(10 * MINUTE)]);
		const notificationRule = (await config.database.account(accountId, (sql) => preparationSettings(sql, accountId)))
			.rule;
		const screened = await engine.screen(checkId, signal, { notificationRule });
		if (screened === true) return await finish(config, engine, accountId, botId, checkId, "succeeded");
		const start = await engine.context(signal);
		const content = [
			input.prompt,
			JSON.stringify({
				notificationRule: start.notificationRule,
				ownerTimeZone: start.ownerTimeZone,
				...(start.ownerWrites ? { ownerWrites: start.ownerWrites } : {}),
				...(start.firstNudge ? { firstNudge: start.firstNudge } : {}),
				issueIndex: start.issues,
				sourceCatalog: start.sources,
			}),
			...(screened
				? [`sourceReads (read_source results already made for this check):\n${JSON.stringify(screened)}`]
				: []),
		].join("\n\n");
		const conversation = await observerConversation(config, bot, extension);
		const submission = await conversation.submit(
			{ type: "input", content, requestId: checkId, whenBusy: "followUp" },
			context,
		);
		await config.database.account(accountId, (sql) =>
			setMeta(sql, accountId, botId, OBSERVER_CHECK_KEY, observerMeta({ checkId, submissionId: submission.id })),
		);
		if (stop.signal.aborted) await conversation.abort(context);
		const settled = await submission.wait(context);
		await finish(config, engine, accountId, botId, checkId, settled.status === "done" ? "succeeded" : "failed");
	} catch (error) {
		await finish(config, engine, accountId, botId, checkId, "failed");
		if (!stop.signal.aborted) throw error;
	} finally {
		if (observing.get(botId) === stop) observing.delete(botId);
	}
}

async function finish(
	config: BotNudgesConfig,
	engine: NudgeEngine,
	accountId: string,
	botId: string,
	checkId: string,
	status: "succeeded" | "failed",
) {
	await engine.finishCheck(checkId, status);
	await settleHeld(config.database, accountId, botId);
	await armNudges(config, accountId, botId, new Date(Date.now() + MINUTE));
}

export async function resumeObserverCheck(config: BotNudgesConfig, bot: RunningBot): Promise<void> {
	const { accountId, botId } = bot;
	const saved = await config.database.account(accountId, (sql) => meta(sql, botId, OBSERVER_CHECK_KEY));
	const stored = saved ? readObserverCheck(saved) : undefined;
	if (!stored) return;
	const { checkId, submissionId } = stored;
	const engine = botNudges(config, accountId, botId);
	if ((await engine.runningCheck())?.id !== checkId) return;
	const submission = await bot.harness.submission(submissionId, context);
	if (!submission) return finish(config, engine, accountId, botId, checkId, "failed");
	void submission
		.wait(context)
		.then((settled) =>
			finish(config, engine, accountId, botId, checkId, settled.status === "done" ? "succeeded" : "failed"),
		)
		.catch((error: unknown) => console.error(`bot ${botId}: preparation check`, error));
}

export async function stopObserver(config: BotNudgesConfig, bot: RunningBot): Promise<void> {
	observing.get(bot.botId)?.abort();
	const saved = await config.database.account(bot.accountId, (sql) => meta(sql, bot.botId, OBSERVER_KEY));
	const stored = saved ? readObserverConversation(saved) : undefined;
	if (stored) await (await bot.harness.conversation(stored.id, context))?.abort(context);
}

async function observerConversation(
	config: BotNudgesConfig,
	bot: RunningBot,
	extension: Extension,
): Promise<Conversation> {
	const { accountId, botId, harness } = bot;
	const saved = await config.database.account(accountId, (sql) => meta(sql, botId, OBSERVER_KEY));
	const stored = saved ? readObserverConversation(saved) : undefined;
	if (stored) {
		const { id, at } = stored;
		const existing = Date.now() - at < OBSERVER_FRESH_MS ? await harness.conversation(id, context) : undefined;
		if (existing) {
			await config.database.account(accountId, (sql) =>
				setMeta(sql, accountId, botId, OBSERVER_KEY, observerMeta({ id, at: Date.now() })),
			);
			return existing;
		}
	}
	const model = await config.database.account(accountId, (sql) => botModel(sql, botId));
	const created = await harness.createConversation(
		{ ownership: { kind: "ownerless" }, agent: { ...(model ? { model } : {}), extensions: [extension] } },
		context,
	);
	await config.database.account(accountId, (sql) =>
		setMeta(sql, accountId, botId, OBSERVER_KEY, observerMeta({ id: created.id, at: Date.now() })),
	);
	return created;
}

export async function armNudges(
	config: BotNudgesConfig,
	accountId: string,
	botId: string,
	at = new Date(),
): Promise<void> {
	await config.jobs.add("nudges", { botId, accountId }, { jobKey: jobKeys.nudges(botId), runAt: at });
}

export async function botCreated(
	config: Pick<BotNudgesConfig, "jobs">,
	bot: { accountId: string; id: string; preparation: boolean },
): Promise<void> {
	if (bot.preparation)
		await config.jobs.add("nudges", { botId: bot.id, accountId: bot.accountId }, { jobKey: jobKeys.nudges(bot.id) });
}

export async function runNudges(config: BotNudgesConfig, accountId: string, botId: string): Promise<void> {
	const { on, paused, spent, allowance } = await config.database.account(accountId, async (sql) => {
		const settings = await preparationSettings(sql, accountId);
		return {
			on: (await new SettingsStore(sql, accountId, botId).read()).preparation === true,
			paused: settings.paused || (await isPaused(sql, accountId, botId)) || (await isArchived(sql, accountId, botId)),
			spent: await spentThisMonth(sql, accountId),
			allowance: settings.allowanceUsd,
		};
	});
	if (!on) return;
	const engine = botNudges(config, accountId, botId);
	if (paused || spent >= allowance) return armNudges(config, accountId, botId, await engine.nextWake());
	const { checkId, next } = await engine.due();
	if (checkId) wakeBot(config.pool, config.runner(), accountId, botId);
	await armNudges(config, accountId, botId, next);
}

export async function nudgeAppEvent(
	config: BotNudgesConfig,
	accountId: string,
	appId: string,
	summary: string,
): Promise<void> {
	const bots = await config.database.account(accountId, async (sql) => {
		const { rows } = await sql.query<{ id: string }>("SELECT id FROM bots");
		const out: string[] = [];
		for (const { id } of rows) {
			const settings = await new SettingsStore(sql, accountId, id).read();
			if (settings.preparation && (settings.appIds ?? []).includes(appId)) out.push(id);
		}
		return out;
	});
	const sourceId = sourceOfApp(appId);
	for (const botId of bots) {
		if (await botNudges(config, accountId, botId).signal(sourceId, summary)) await armNudges(config, accountId, botId);
	}
}

export async function forgetAppNudges(config: BotNudgesConfig, accountId: string, appId: string): Promise<void> {
	const sourceId = sourceOfApp(appId);
	const bots = await config.database.account(accountId, async (sql) =>
		(
			await sql.query<{ bot_id: string }>("SELECT DISTINCT bot_id FROM nudge_sources WHERE source_id = $1", [sourceId])
		).rows.map((row) => row.bot_id),
	);
	for (const botId of bots) await botNudges(config, accountId, botId).forgetSource(sourceId);
}

const sourceOfApp = (appId: string) =>
	appId === MAIL ? "mail:gmail" : appId === CALENDAR ? "calendar:primary" : `apps:${appId}`;

export function botPreparedTools(
	config: BotNudgesConfig,
	accountId: string,
	botId: string,
	ownerStarted: () => Promise<boolean>,
): ToolRegistration[] {
	const { database } = config;
	return preparedTools({
		engine: botNudges(config, accountId, botId),
		ownerStarted,
		watchRule: {
			read: async () => (await database.account(accountId, (sql) => preparationSettings(sql, accountId))).rule,
			write: async (rule) => {
				await database.account(accountId, (sql) => updatePreparationSettings(sql, accountId, { rule }));
			},
		},
	});
}

export function preparedView(config: BotNudgesConfig, accountId: string, botId: string) {
	return botNudges(config, accountId, botId).view();
}

export async function controlPrepared(
	config: BotNudgesConfig,
	accountId: string,
	matterId: string,
	control: { action: "dismiss" | "handled" | "useful" | "not_useful" } | { action: "snooze"; minutes: number },
): Promise<PreparedWork | undefined> {
	const botId = await config.database.account(
		accountId,
		async (sql) =>
			(await sql.query<{ bot_id: string }>("SELECT bot_id FROM nudge_matters WHERE id = $1", [matterId])).rows[0]
				?.bot_id,
	);
	return botId ? botNudges(config, accountId, botId).control(matterId, control) : undefined;
}

export async function getPrepared(
	config: BotNudgesConfig,
	accountId: string,
	matterId: string,
): Promise<PreparedWork | undefined> {
	const botId = await config.database.account(
		accountId,
		async (sql) =>
			(await sql.query<{ bot_id: string }>("SELECT bot_id FROM nudge_matters WHERE id = $1", [matterId])).rows[0]
				?.bot_id,
	);
	if (!botId) return undefined;
	const [work] = (await botNudges(config, accountId, botId).prepared({ id: matterId })) as PreparedWork[];
	return work;
}

export async function preparationChanged(
	config: BotNudgesConfig,
	accountId: string,
	botId: string,
	on: boolean,
): Promise<void> {
	if (on) await armNudges(config, accountId, botId);
	else await config.jobs.remove(jobKeys.nudges(botId));
}
