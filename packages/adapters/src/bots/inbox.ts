import { AccountState } from "@heygofer/core/account";
import { isArchived, SettingsStore } from "@heygofer/core/bots";
import {
	activeUntil,
	hold,
	Inbox,
	type InboxInput,
	isActive,
	markPresence,
	notificationChoices,
	type NotifyLevel,
	type NotifyTopic,
	pushFor,
	type PushPayload,
	type PushResult,
	type PushSubscription,
	removeSubscription,
	sendPush,
	subscriptionAt,
	subscriptions,
	takeHeld,
} from "@heygofer/core/inbox";
import { isQuietTime, preparationState } from "@heygofer/core/nudges";
import { appendAccountEvent } from "@heygofer/db";
import type { InboxItem } from "@heygofer/protocol";
import { type Database, jobKeys } from "@heygofer/ports";
import type pg from "pg";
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

export async function notifyOwner(
	config: BotInboxConfig,
	accountId: string,
	botId: string,
	kind: "finish" | "input",
	text?: string,
	topic?: NotifyTopic,
): Promise<void> {
	const held = await config.database.account(accountId, async (sql) => {
		if (await isArchived(sql, accountId, botId)) return false;
		if (kind === "finish" && topic === "routines" && isQuietTime(await preparationState(sql, accountId))) return false;
		const settings = await new SettingsStore(sql, accountId, botId).read();
		const level: NotifyLevel = settings.notify ?? "input";
		const choices = await notificationChoices(sql, accountId);
		const push = pushFor(
			{ botId, botName: settings.name, kind, level, ...(text ? { text } : {}), ...(topic ? { topic } : {}) },
			choices.previews,
			choices,
		);
		if (push) await hold(sql, accountId, push);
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
	const taken = await config.database.account(accountId, async (sql) => {
		if (await isActive(sql, accountId, now))
			return { kind: "active" as const, until: await activeUntil(sql, accountId) };
		const push = await takeHeld(sql);
		return { kind: "send" as const, push, subscriptions: push && config.push ? await subscriptions(sql) : [] };
	});
	if (taken.kind === "active") {
		await config.jobs.add(
			"push-flush",
			{ accountId },
			{ jobKey: jobKeys.pushFlush(accountId), runAt: new Date(taken.until) },
		);
		return;
	}
	if (!taken.push || !config.push) return;
	const { push } = taken;
	await Promise.all(taken.subscriptions.map((subscription) => pushTo(config, accountId, subscription, push, 1)));
}

const RETRY_AFTER_MS = [30_000, 2 * 60_000, 10 * 60_000, 30 * 60_000];
const RETRY_WAIT_MAX_MS = 60 * 60_000;

async function pushTo(
	config: BotInboxConfig,
	accountId: string,
	subscription: PushSubscription,
	push: PushPayload,
	attempt: number,
): Promise<void> {
	const { host } = new URL(subscription.endpoint);
	const result: PushResult = await sendPush(subscription, push, config.push!).catch((error: unknown) => {
		console.error(`account ${accountId}: a notification did not reach ${host}`, error);
		return { outcome: "later", status: 0 };
	});
	if (result.outcome === "sent") return;
	if (result.outcome === "gone")
		return config.database.account(accountId, (sql) => removeSubscription(sql, subscription.endpoint));
	if (result.status) console.error(`account ${accountId}: ${host} answered ${result.status} to a notification`);
	const wait = RETRY_AFTER_MS[attempt - 1];
	if (result.outcome === "refused" || wait === undefined) return;
	const runAt = new Date(Date.now() + Math.min(Math.max(wait, result.waitMs ?? 0), RETRY_WAIT_MAX_MS));
	await config.jobs
		.add(
			"push-retry",
			{ accountId, endpoint: subscription.endpoint, push: { ...push }, attempt: attempt + 1 },
			{ runAt, maxAttempts: 1 },
		)
		.catch((error: unknown) => console.error(`account ${accountId}: a notification was not put off`, error));
}

export async function retryPush(
	config: BotInboxConfig,
	accountId: string,
	endpoint: string,
	push: PushPayload,
	attempt: number,
	now = Date.now(),
): Promise<void> {
	if (!config.push) return;
	const subscription = await config.database.account(accountId, async (sql) =>
		(await isActive(sql, accountId, now)) ? undefined : subscriptionAt(sql, endpoint),
	);
	if (subscription) await pushTo(config, accountId, subscription, push, attempt);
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
