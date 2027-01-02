import { createHash } from "node:crypto";
import { AccountState } from "@heygofer/core/account";
import { isArchived, SettingsStore } from "@heygofer/core/bots";
import {
	activeUntil,
	asOnePush,
	hold,
	Inbox,
	type InboxInput,
	isActive,
	lockPushes,
	markPresence,
	notificationChoices,
	type NotifyLevel,
	type NotifyTopic,
	type Owed,
	owe,
	owedTo,
	pushFor,
	type PushPayload,
	type PushReason,
	type PushSubscription,
	removeSubscription,
	sendPush,
	settleOwed,
	subscriptions,
	takeHeld,
	type Told,
} from "@heygofer/core/inbox";
import { isQuietTime, preparationState } from "@heygofer/core/nudges";
import { addHostEntry } from "@heygofer/core/threads";
import { appendAccountEvent, publish, topics } from "@heygofer/db";
import type { InboxItem } from "@heygofer/protocol";
import { type Database, jobKeys, type Sql } from "@heygofer/ports";
import type pg from "pg";
import { publicOnlyFetch } from "../network/public-fetch.ts";
import type { JobAdder } from "../providers/jobs/graphile/index.ts";

export interface PushKeys {
	publicKey: string;
	privateKey: string;
	subject: string;
}

export interface BotInboxConfig {
	pool: pg.Pool;
	database: Database;
	jobs: Pick<JobAdder, "add">;
	push?: PushKeys;
}

export async function addInboxItem(config: BotInboxConfig, accountId: string, item: InboxInput): Promise<InboxItem> {
	const added = await config.database.account(accountId, (sql) => new Inbox(sql, accountId).add(item));
	await needsYouChanged(config, accountId, [added.botId]);
	return added;
}

export async function resolveInboxItem(
	config: BotInboxConfig,
	accountId: string,
	card: { approvalId: string } | { entryId: string },
): Promise<void> {
	const botIds = await config.database.account(accountId, (sql) => {
		const inbox = new Inbox(sql, accountId);
		return "approvalId" in card ? inbox.resolveApproval(card.approvalId) : inbox.resolveEntry(card.entryId);
	});
	await needsYouChanged(config, accountId, botIds);
}

export async function needsYouChanged(
	config: BotInboxConfig,
	accountId: string,
	botIds: Iterable<string>,
): Promise<void> {
	const unique = [...new Set(botIds)];
	if (unique.length === 0) return;
	const needsYou = await config.database.account(accountId, (sql) => waitingBots(sql, accountId));
	for (const botId of unique)
		await appendAccountEvent(config.pool, accountId, {
			kind: "bot-status",
			botId,
			needsYou: needsYou(botId),
		});
}

async function waitingBots(sql: Sql, accountId: string): Promise<(botId: string) => boolean> {
	const waiting = await new Inbox(sql, accountId).waiting();
	const { bots } = await new AccountState(sql, accountId).sidebar();
	return (botId) => waiting.has(botId) || (bots[botId]?.needsYou ?? false);
}

export async function addChatEvent(
	config: Pick<BotInboxConfig, "pool" | "database">,
	accountId: string,
	botId: string,
	text: string,
	createdAt = Date.now(),
): Promise<void> {
	await config.database.account(accountId, (sql) =>
		addHostEntry(sql, accountId, botId, { kind: "event", id: `event-${crypto.randomUUID()}`, text, createdAt }),
	);
	await publish(config.pool, { topic: topics.botCards(botId) });
}

async function allowedPush(
	sql: Sql,
	accountId: string,
	reason: PushReason,
	text?: string,
): Promise<PushPayload | undefined> {
	if (await isArchived(sql, accountId, reason.botId)) return undefined;
	if (reason.kind === "finish" && reason.topic === "routines" && isQuietTime(await preparationState(sql, accountId)))
		return undefined;
	const settings = await new SettingsStore(sql, accountId, reason.botId).read();
	const level: NotifyLevel = settings.notify ?? "input";
	const choices = await notificationChoices(sql, accountId);
	return pushFor({ ...reason, botName: settings.name, level, ...(text ? { text } : {}) }, choices.previews, choices);
}

export async function raiseUnread(
	config: Pick<BotInboxConfig, "pool" | "database">,
	accountId: string,
	botId: string,
): Promise<void> {
	try {
		const mark = await config.database.account(accountId, (sql) =>
			new AccountState(sql, accountId).raiseUnread("bots", botId),
		);
		if (mark) await appendAccountEvent(config.pool, accountId, { kind: "bot-status", botId, ...mark });
	} catch (error) {
		console.error(`bot ${botId}: its unread mark was not raised`, error);
	}
}

export async function notifyOwner(
	config: BotInboxConfig,
	accountId: string,
	botId: string,
	kind: "finish" | "input",
	text?: string,
	topic?: NotifyTopic,
): Promise<void> {
	await raiseUnread(config, accountId, botId);
	await pushOwner(config, accountId, botId, kind, text, topic);
}

export async function pushOwner(
	config: BotInboxConfig,
	accountId: string,
	botId: string,
	kind: "finish" | "input",
	text?: string,
	topic?: NotifyTopic,
): Promise<void> {
	const reason: PushReason = { botId, kind, ...(topic ? { topic } : {}) };
	const held = await config.database.account(accountId, async (sql) => {
		const push = await allowedPush(sql, accountId, reason, text);
		if (push) await hold(sql, accountId, push, reason);
		return push !== undefined;
	});
	if (held) await flushPushes(config, accountId);
}

export async function ownerPresence(
	config: BotInboxConfig,
	accountId: string,
	active: boolean,
	now = Date.now(),
): Promise<void> {
	const until = await config.database.account(accountId, (sql) => markPresence(sql, accountId, active, now));
	if (active)
		await config.jobs.add(
			"push-flush",
			{ accountId },
			{ jobKey: jobKeys.pushFlush(accountId), runAt: new Date(until) },
		);
	else await flushPushes(config, accountId, now);
}

export async function flushPushes(config: BotInboxConfig, accountId: string, now = Date.now()): Promise<void> {
	const { push: keys } = config;
	const taken = await config.database.account(accountId, async (sql) => {
		await lockPushes(sql, accountId);
		if (await isActive(sql, accountId, now)) return { until: await activeUntil(sql, accountId) };
		const held = await takeHeld(sql);
		const sends: Send[] = [];
		if (held.length && keys)
			for (const subscription of await subscriptions(sql)) {
				const reasons = held.map(({ reason }) => reason);
				const owed = (await owedPushes(sql, accountId, subscription.endpoint, now)).filter(
					({ reason: old }) =>
						!reasons.some(({ botId, kind, topic }) => botId === old.botId && kind === old.kind && topic === old.topic),
				);
				await owe(sql, accountId, subscription.endpoint, reasons, now);
				sends.push({
					subscription,
					push: asOnePush([...owed, ...held])!,
					told: [...owed, ...reasons.map((reason) => ({ reason, at: now }))],
				});
			}
		return { sends };
	});
	if (taken.sends) await Promise.all(taken.sends.map((send) => pushTo(config, accountId, send, 1)));
	else
		await config.jobs.add(
			"push-flush",
			{ accountId },
			{ jobKey: jobKeys.pushFlush(accountId), runAt: new Date(taken.until) },
		);
}

const RETRY_AFTER_MS = [30_000, 2 * 60_000, 10 * 60_000, 30 * 60_000];
const RETRY_WAIT_MAX_MS = 60 * 60_000;

const fetchPublic = publicOnlyFetch();

interface Send {
	subscription: PushSubscription;
	push: PushPayload;
	told: Owed[];
}

async function owedPushes(sql: Sql, accountId: string, endpoint: string, now: number): Promise<(Owed & Told)[]> {
	const waits = await waitingBots(sql, accountId);
	const owed: (Owed & Told)[] = [];
	for (const { reason, at } of await owedTo(sql, accountId, endpoint, now)) {
		if (reason.kind === "input" && !reason.topic && !waits(reason.botId)) continue;
		const push = await allowedPush(sql, accountId, reason);
		if (push) owed.push({ reason, at, push });
	}
	return owed;
}

async function pushTo(
	config: BotInboxConfig,
	accountId: string,
	send: Send,
	attempt: number,
	now = Date.now(),
): Promise<void> {
	const { endpoint } = send.subscription;
	const { host } = new URL(endpoint);
	const waiting = send.told.some(({ reason }) => reason.kind === "input");
	const sending = sendPush(send.subscription, send.push, config.push!, fetchPublic, waiting);
	const result = await sending.catch((error: unknown) => ({
		outcome: "refused" as const,
		status: 0,
		error,
		waitMs: 0,
	}));
	if (result.outcome === "gone") return config.database.account(accountId, (sql) => removeSubscription(sql, endpoint));
	const wait = result.outcome === "later" ? RETRY_AFTER_MS[attempt - 1] : undefined;
	if (result.outcome !== "sent")
		console.error(
			`account ${accountId}: a notification did not reach ${host} (${result.status || "no answer"}), ${wait ? "it is tried again" : "it is dropped"}`,
			result.error ?? "",
		);
	if (result.outcome === "sent" || wait === undefined) {
		const until = result.outcome === "later" ? now - RETRY_AFTER_MS.at(-1)! : Infinity;
		const settled = send.told.filter(({ at }) => at <= until);
		return config.database.account(accountId, async (sql) => {
			await lockPushes(sql, accountId);
			await subscriptions(sql, endpoint);
			await settleOwed(sql, endpoint, settled);
		});
	}
	const runAt = new Date(Date.now() + Math.min(Math.max(wait, result.waitMs ?? 0), RETRY_WAIT_MAX_MS));
	const jobKey = jobKeys.pushRetry(accountId, createHash("sha256").update(endpoint).digest("hex"));
	await config.jobs
		.add("push-retry", { accountId, endpoint, attempt: attempt + 1 }, { jobKey, runAt })
		.catch((error: unknown) => console.error(`account ${accountId}: a notification was not put off`, error));
}

export async function retryPush(
	config: BotInboxConfig,
	accountId: string,
	endpoint: string,
	attempt: number,
	now = Date.now(),
): Promise<void> {
	if (!config.push) throw new Error("push-retry needs the push keys");
	const send = await config.database.account(accountId, async (sql) => {
		await lockPushes(sql, accountId);
		const [subscription] = await subscriptions(sql, endpoint);
		if (!subscription) return undefined;
		const told = await owedPushes(sql, accountId, endpoint, now);
		const push = asOnePush(told);
		return push && { subscription, push, told };
	});
	if (send) await pushTo(config, accountId, send, attempt, now);
}

export function pushKeysFrom(env: Record<string, string | undefined>): PushKeys | undefined {
	const { VAPID_PUBLIC_KEY: publicKey, VAPID_PRIVATE_KEY: privateKey } = env;
	return publicKey && privateKey
		? {
				publicKey,
				privateKey,
				subject:
					env.VAPID_SUBJECT?.trim() ||
					(env.OWNER_EMAIL?.trim() ? `mailto:${env.OWNER_EMAIL.trim()}` : "mailto:support@knightcode.dev"),
			}
		: undefined;
}
