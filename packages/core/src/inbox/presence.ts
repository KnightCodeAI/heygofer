import type { NotificationChoices } from "@heygofer/protocol";
import type { Sql } from "@heygofer/ports";
import { readDoc, writeDoc } from "../account/docs.ts";
import { fromBase64url } from "../auth/util.ts";
import { isPublicHost } from "../web/guarded-fetch.ts";
import type { PushPayload, PushSubscription } from "./web-push.ts";

export const ACTIVE_MS = 60_000;
const PREVIEW_CHARS = 80;
const OWED_MS = 5 * 60 * 60_000;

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

export interface PushReason {
	botId: string;
	kind: "finish" | "input";
	topic?: NotifyTopic;
}

export interface Notice extends PushReason {
	botName: string;
	level: NotifyLevel;
	text?: string;
}

export const activeUntil = (sql: Sql, accountId: string) => readDoc<number>(sql, accountId, "active_until", () => 0);
export const isActive = async (sql: Sql, accountId: string, now: number) => (await activeUntil(sql, accountId)) > now;

export async function markPresence(sql: Sql, accountId: string, active: boolean, now: number): Promise<number> {
	return writeDoc(sql, accountId, "active_until", active ? now + ACTIVE_MS : now);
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

export const lockPushes = (sql: Sql, accountId: string) =>
	sql.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`pushes:${accountId}`]);

export async function hold(sql: Sql, accountId: string, push: PushPayload, reason: PushReason): Promise<void> {
	await sql.query(
		"INSERT INTO held_pushes (account_id, title, body, path, tag, kind, topic) VALUES ($1, $2, $3, $4, $5, $6, $7)",
		[accountId, push.title, push.body, push.path, reason.botId, reason.kind, reason.topic ?? null],
	);
}

interface ReasonRow {
	kind: PushReason["kind"];
	topic: NotifyTopic | "" | null;
}

const reasonOf = (botId: string, { kind, topic }: ReasonRow): PushReason => ({
	botId,
	kind,
	...(topic ? { topic } : {}),
});

export async function takeHeld(sql: Sql): Promise<Told[]> {
	const { rows } = await sql.query<ReasonRow & { seq: string; title: string; body: string; path: string; tag: string }>(
		"DELETE FROM held_pushes RETURNING seq, title, body, path, tag, kind, topic",
	);
	return rows
		.sort((a, b) => Number(a.seq) - Number(b.seq))
		.map(({ title, body, path, tag, ...row }) => ({ push: { title, body, path, tag }, reason: reasonOf(tag, row) }));
}

export interface Told {
	push: PushPayload;
	reason: PushReason;
}

export function asOnePush(told: Told[]): PushPayload | undefined {
	const [first] = told;
	if (!first) return undefined;
	const asking = told.filter(({ reason }) => reason.kind === "input");
	const tag = (name: string) => (asking.length ? `${name}:input` : name);
	if (told.length === 1) return { ...first.push, tag: tag(first.push.tag) };
	const bots = new Map((asking.length ? asking : told).map(({ push, reason }) => [reason.botId, push.title]));
	const who = bots.size === 1 ? [...bots.values()][0]! : `${bots.size} bots`;
	const rest = told.length - asking.length;
	const needs = `${who} ${bots.size === 1 ? "needs" : "need"} your input`;
	const more = rest ? `, and ${rest} more ${rest === 1 ? "update" : "updates"}` : "";
	return {
		title: "HeyGofer",
		body: asking.length ? `${needs}${more}` : `${told.length} updates from ${who}`,
		path: "/inbox",
		tag: tag("held"),
	};
}

export async function owe(
	sql: Sql,
	accountId: string,
	endpoint: string,
	reasons: PushReason[],
	at: number,
): Promise<void> {
	for (const { botId, kind, topic } of reasons)
		await sql.query(
			`INSERT INTO owed_pushes (account_id, endpoint, bot_id, kind, topic, at) VALUES ($1, $2, $3, $4, $5, $6)
			 ON CONFLICT (account_id, endpoint, bot_id, kind, topic) DO UPDATE SET at = excluded.at`,
			[accountId, endpoint, botId, kind, topic ?? "", at],
		);
}

export interface Owed {
	reason: PushReason;
	at: number;
}

export async function owedTo(sql: Sql, accountId: string, endpoint: string, now: number): Promise<Owed[]> {
	const lastSeen = (await activeUntil(sql, accountId)) - ACTIVE_MS;
	await sql.query("DELETE FROM owed_pushes WHERE endpoint = $1 AND at < $2", [endpoint, lastSeen]);
	const { rowCount } = await sql.query("DELETE FROM owed_pushes WHERE endpoint = $1 AND at < $2", [
		endpoint,
		now - OWED_MS,
	]);
	if (rowCount)
		console.error(
			`account ${accountId}: notifications for ${new URL(endpoint).host} older than five hours are dropped: ${rowCount}`,
		);
	const { rows } = await sql.query<ReasonRow & { bot_id: string; at: string }>(
		"SELECT bot_id, kind, topic, at FROM owed_pushes WHERE endpoint = $1 ORDER BY at",
		[endpoint],
	);
	return rows.map(({ bot_id, at, ...row }) => ({ reason: reasonOf(bot_id, row), at: Number(at) }));
}

export async function settleOwed(sql: Sql, endpoint: string, told: Owed[]): Promise<void> {
	for (const { reason, at } of told)
		await sql.query(
			"DELETE FROM owed_pushes WHERE endpoint = $1 AND bot_id = $2 AND kind = $3 AND topic = $4 AND at = $5",
			[endpoint, reason.botId, reason.kind, reason.topic ?? "", at],
		);
}

function byteLength(base64: unknown): number {
	try {
		return fromBase64url(String(base64)).length;
	} catch {
		return 0;
	}
}

export async function addSubscription(
	sql: Sql,
	accountId: string,
	subscription: PushSubscription,
	sessionId?: string,
	now = Date.now(),
): Promise<void> {
	const url = new URL(subscription.endpoint);
	if (url.protocol !== "https:" || !isPublicHost(url.hostname))
		throw new Error("a push endpoint is a public https address");
	const { p256dh, auth } = subscription.keys ?? { p256dh: "", auth: "" };
	if (byteLength(p256dh) !== 65 || byteLength(auth) !== 16)
		throw new Error("a push subscription has its browser's keys");
	if (sessionId) {
		const { rowCount } = await sql.query(
			"SELECT 1 FROM sessions WHERE id = $1 AND revoked_at IS NULL AND expires_at > $2 FOR SHARE",
			[sessionId, now],
		);
		if (!rowCount) throw new Error("this sign-in has ended");
	}
	await sql.query(
		`INSERT INTO push_subscriptions (account_id, endpoint, p256dh, auth, created_at, session_id) VALUES ($1, $2, $3, $4, $5, $6)
		 ON CONFLICT (account_id, endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, created_at = excluded.created_at, session_id = excluded.session_id`,
		[accountId, subscription.endpoint, p256dh, auth, now, sessionId ?? null],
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

export const subscriptions = async (sql: Sql, endpoint?: string): Promise<PushSubscription[]> =>
	(
		await sql.query<{ endpoint: string; p256dh: string; auth: string }>(
			"SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE endpoint = COALESCE($1, endpoint) ORDER BY endpoint FOR KEY SHARE",
			[endpoint ?? null],
		)
	).rows.map((row) => ({
		endpoint: row.endpoint,
		keys: { p256dh: row.p256dh, auth: row.auth },
	}));
