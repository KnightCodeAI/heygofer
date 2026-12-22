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
	markPresence,
	notificationChoices,
	type NotifyLevel,
	type NotifyTopic,
	owe,
	owedTo,
	pushFor,
	type PushPayload,
	type PushReason,
	type PushSubscription,
	removeSubscription,
	sendPush,
	settleOwed,
	subscriptionAt,
	subscriptions,
	takeHeld,
} from "@heygofer/core/inbox";
import { isQuietTime, preparationState } from "@heygofer/core/nudges";
import { appendAccountEvent } from "@heygofer/db";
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
	const { waiting, flags } = await config.database.account(accountId, async (sql) => ({
		waiting: await new Inbox(sql, accountId).waiting(),
		flags: (await new AccountState(sql, accountId).sidebar()).bots,
	}));
	for (const botId of unique)
		await appendAccountEvent(config.pool, accountId, {
			kind: "bot-status",
			botId,
			needsYou: waiting.has(botId) || (flags[botId]?.needsYou ?? false),
		});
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

export async function notifyOwner(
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
		if (await isActive(sql, accountId, now)) return { until: await activeUntil(sql, accountId) };
		const held = await takeHeld(sql);
		const sends: Send[] = [];
		if (held.length && keys)
			for (const subscription of await subscriptions(sql)) {
				const news = new Set(held.map(({ reason }) => reason.botId));
				const { pushes } = await owedPushes(sql, accountId, subscription.endpoint, now);
				const owed = pushes.filter(({ tag }) => !news.has(tag));
				await owe(
					sql,
					accountId,
					subscription.endpoint,
					held.map(({ reason }) => reason),
					now,
				);
				sends.push({ subscription, push: asOnePush([...owed, ...held.map(({ push }) => push)])!, upTo: now });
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
	upTo: number;
}

async function owedPushes(
	sql: Sql,
	accountId: string,
	endpoint: string,
	now: number,
): Promise<{ pushes: PushPayload[]; upTo: number }> {
	const owed = await owedTo(sql, accountId, endpoint, now);
	const pushes: PushPayload[] = [];
	for (const { reason } of owed) {
		const push = await allowedPush(sql, accountId, reason);
		if (push) pushes.push(push);
	}
	return { pushes, upTo: owed.at(-1)?.at ?? now };
}

async function pushTo(config: BotInboxConfig, accountId: string, send: Send, attempt: number): Promise<void> {
	const { endpoint } = send.subscription;
	const { host } = new URL(endpoint);
	const result = await sendPush(send.subscription, send.push, config.push!, fetchPublic).catch((error: unknown) => ({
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
	if (result.outcome === "sent" || wait === undefined)
		return config.database.account(accountId, (sql) => settleOwed(sql, endpoint, send.upTo));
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
		const subscription = await subscriptionAt(sql, endpoint);
		if (!subscription) return undefined;
		const { pushes, upTo } = await owedPushes(sql, accountId, endpoint, now);
		const push = asOnePush(pushes);
		return push && { subscription, push, upTo };
	});
	if (send) await pushTo(config, accountId, send, attempt);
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
