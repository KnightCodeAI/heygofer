import type { NotificationChoices } from "@heygofer/protocol";
import type { Sql } from "@heygofer/ports";
import { readDoc, writeDoc } from "../account/docs.ts";
import type { PushPayload, PushSubscription } from "./web-push.ts";

export const ACTIVE_MS = 60_000;
const PREVIEW_CHARS = 80;

export type NotifyLevel = "finish" | "input" | "never";

export type NotifyTopic = "needsYou" | "replies" | "routines" | "prepared" | "problems";

const CHOICES_DOC = "notification_choices";
const CHOICES_DEFAULT = { needsYou: true, replies: true, routines: true, prepared: true, problems: true } as const;

export async function notificationChoices(sql: Sql, accountId: string): Promise<NotificationChoices> {
	const kinds = await readDoc<Partial<NotificationChoices>>(sql, accountId, CHOICES_DOC, () => ({}));
	return { ...CHOICES_DEFAULT, ...kinds, previews: await previewsAllowed(sql, accountId) };
}

export async function setNotificationChoices(
	sql: Sql,
	accountId: string,
	patch: Partial<NotificationChoices>,
): Promise<NotificationChoices> {
	const { previews, ...kinds } = patch;
	if (previews !== undefined) await setPreviewsAllowed(sql, accountId, previews);
	const current = await readDoc<Partial<NotificationChoices>>(sql, accountId, CHOICES_DOC, () => ({}));
	const next = { ...current };
	for (const key of Object.keys(CHOICES_DEFAULT) as NotifyTopic[])
		if (typeof kinds[key] === "boolean") next[key] = kinds[key];
	await writeDoc(sql, accountId, CHOICES_DOC, next);
	return notificationChoices(sql, accountId);
}

export interface Notice {
	botId: string;
	botName: string;
	kind: "finish" | "input";
	topic?: NotifyTopic;
	level: NotifyLevel;
	text?: string;
}

export const activeUntil = (sql: Sql, accountId: string) => readDoc<number>(sql, accountId, "active_until", () => 0);
export const isActive = async (sql: Sql, accountId: string, now: number) => (await activeUntil(sql, accountId)) > now;

export async function markPresence(sql: Sql, accountId: string, active: boolean, now: number): Promise<number> {
	return writeDoc(sql, accountId, "active_until", active ? now + ACTIVE_MS : 0);
}

export const previewsAllowed = async (sql: Sql, accountId: string) =>
	(await readDoc<string>(sql, accountId, "push_preview", () => "off")) === "on";
export const setPreviewsAllowed = (sql: Sql, accountId: string, allowed: boolean) =>
	writeDoc(sql, accountId, "push_preview", allowed ? "on" : "off");

export function pushFor(
	notice: Notice,
	previews: boolean,
	choices?: Pick<NotificationChoices, NotifyTopic>,
): PushPayload | undefined {
	if (notice.level === "never" || (notice.level === "input" && notice.kind !== "input")) return undefined;
	const topic = notice.topic ?? (notice.kind === "input" ? "needsYou" : "replies");
	if (choices && choices[topic] === false) return undefined;
	const fallback = notice.kind === "input" ? "Needs your input" : "Finished";
	const text = previews && notice.text ? notice.text.replace(/\s+/g, " ").trim() : "";
	const body = text ? (text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS - 1)}…` : text) : fallback;
	return { title: notice.botName, body, path: `/bots/${encodeURIComponent(notice.botId)}`, tag: notice.botId };
}

export async function hold(sql: Sql, accountId: string, push: PushPayload): Promise<void> {
	await sql.query("INSERT INTO held_pushes (account_id, title, body, path, tag) VALUES ($1, $2, $3, $4, $5)", [
		accountId,
		push.title,
		push.body ?? null,
		push.path ?? null,
		push.tag ?? null,
	]);
}

export async function takeHeld(sql: Sql): Promise<PushPayload | undefined> {
	const { rows: taken } = await sql.query<{
		seq: string;
		title: string;
		body: string | null;
		path: string | null;
		tag: string | null;
	}>("DELETE FROM held_pushes RETURNING seq, title, body, path, tag");
	const rows = taken.sort((a, b) => Number(a.seq) - Number(b.seq));
	if (rows.length === 0) return undefined;
	if (rows.length === 1) {
		const [row] = rows;
		return {
			title: row!.title,
			...(row!.body ? { body: row!.body } : {}),
			...(row!.path ? { path: row!.path } : {}),
			...(row!.tag ? { tag: row!.tag } : {}),
		};
	}
	const bots = new Set(rows.map((row) => row.title));
	return {
		title: "HeyGofer",
		body: `${rows.length} updates from ${bots.size === 1 ? [...bots][0] : `${bots.size} bots`}`,
		path: "/inbox",
		tag: "held",
	};
}

export async function addSubscription(
	sql: Sql,
	accountId: string,
	subscription: PushSubscription,
	sessionId?: string,
	now = Date.now(),
): Promise<void> {
	const url = new URL(subscription.endpoint);
	if (url.protocol !== "https:") throw new Error("a push endpoint is https");
	if (!subscription.keys?.p256dh || !subscription.keys?.auth) throw new Error("a push subscription has keys");
	await sql.query(
		`INSERT INTO push_subscriptions (account_id, endpoint, p256dh, auth, created_at, session_id) VALUES ($1, $2, $3, $4, $5, $6)
		 ON CONFLICT (account_id, endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, created_at = excluded.created_at, session_id = excluded.session_id`,
		[accountId, subscription.endpoint, subscription.keys.p256dh, subscription.keys.auth, now, sessionId ?? null],
	);
}

export const takeFromOtherAccounts = async (sql: Sql, accountId: string, { endpoint, keys }: PushSubscription) =>
	void (await sql.query("DELETE FROM push_subscriptions WHERE endpoint = $1 AND auth = $2 AND account_id <> $3", [
		endpoint,
		keys.auth,
		accountId,
	]));

export const removeSubscription = async (sql: Sql, endpoint: string) =>
	void (await sql.query("DELETE FROM push_subscriptions WHERE endpoint = $1", [endpoint]));

export const subscriptionAt = async (sql: Sql, endpoint: string): Promise<PushSubscription | undefined> =>
	(await subscriptions(sql)).find((one) => one.endpoint === endpoint);

export const subscriptions = async (sql: Sql): Promise<PushSubscription[]> =>
	(
		await sql.query<{ endpoint: string; p256dh: string; auth: string }>(
			"SELECT endpoint, p256dh, auth FROM push_subscriptions",
		)
	).rows.map((row) => ({
		endpoint: row.endpoint,
		keys: { p256dh: row.p256dh, auth: row.auth },
	}));
