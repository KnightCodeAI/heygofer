import type { Database, MailSender, OutgoingMail, Sql } from "@heygofer/ports";
import { storedText, jsonbText } from "@heygofer/protocol";
import { SettingsStore } from "../bots/settings.ts";
import { htmlToText } from "../web/html-text.ts";
import { accountAddress, namedAddress, taggedAddress } from "./mail-addresses.ts";
import { hmacHex, sameSignature } from "../auth/util.ts";
import type {
	ChannelDelivery,
	ChannelLink,
	ChannelOutbound,
	ChannelSender,
	OutboundAudio,
	OutboundImage,
} from "./contract.ts";

export interface MailConfig {
	database: Database;
	sender: MailSender | undefined;
	domain: string;
}

export class MailNotSent extends Error {
	readonly waitMs: number | undefined;

	constructor(message: string, options: ErrorOptions & { waitMs?: number } = {}) {
		super(message, options);
		this.name = "MailNotSent";
		this.waitMs = options.waitMs;
	}
}

function entity(raw: string): { headers: Map<string, string>; body: string } {
	const cut = /\r?\n\r?\n/.exec(raw);
	const head = cut ? raw.slice(0, cut.index) : raw;
	const headers = new Map<string, string>();
	for (const line of head.replace(/\r?\n[ \t]+/g, " ").split(/\r\n|\r|\n/)) {
		const colon = line.indexOf(":");
		const name = line.slice(0, colon).trim().toLowerCase();
		if (colon <= 0 || (name === "authentication-results" && headers.has(name))) continue;
		const value = line.slice(colon + 1).trim();
		headers.set(name, name === "from" && headers.has(name) ? `${headers.get(name)}, ${value}` : value);
	}
	return { headers, body: cut ? raw.slice(cut.index + cut[0].length) : "" };
}

function transferBytes(headers: Map<string, string>, body: string): Uint8Array | undefined {
	const encoding = (headers.get("content-transfer-encoding") ?? "").toLowerCase();
	if (encoding === "base64") {
		try {
			return Uint8Array.from(atob(body.replace(/[^A-Za-z0-9+/=]/g, "")), (c) => c.charCodeAt(0));
		} catch {
			return new Uint8Array();
		}
	}
	if (encoding !== "quoted-printable") return undefined;
	const flat = body.replace(/=\r?\n/g, "");
	const out: number[] = [];
	for (let i = 0; i < flat.length; i++) {
		const hex = flat[i] === "=" ? /^[0-9A-Fa-f]{2}$/.exec(flat.slice(i + 1, i + 3)) : null;
		if (hex) {
			out.push(parseInt(hex[0], 16));
			i += 2;
		} else out.push(flat.charCodeAt(i) & 0xff);
	}
	return Uint8Array.from(out);
}

function decodeBody(headers: Map<string, string>, body: string): string {
	const charset = /charset="?([^";\s]+)/i.exec(headers.get("content-type") ?? "")?.[1] ?? "utf-8";
	const bytes = transferBytes(headers, body);
	if (!bytes) return body;
	try {
		return new TextDecoder(charset).decode(bytes);
	} catch {
		return new TextDecoder().decode(bytes);
	}
}

export function mailText(raw: string): string {
	const find = (part: string, depth = 0): { type: "plain" | "html"; text: string } | undefined => {
		const { headers, body } = entity(part);
		const type = (headers.get("content-type") ?? "text/plain").toLowerCase();
		const boundary = /boundary="?([^";]+)"?/i.exec(headers.get("content-type") ?? "")?.[1];
		if (type.startsWith("multipart/") && boundary && depth < 5) {
			const parts = body
				.split(`--${boundary}`)
				.slice(1)
				.filter((piece) => !piece.startsWith("--"));
			const found = parts
				.map((piece) => find(piece.replace(/^\r?\n/, ""), depth + 1))
				.filter((hit) => hit !== undefined);
			return found.find((hit) => hit.type === "plain") ?? found[0];
		}
		if (/^attachment/i.test(headers.get("content-disposition") ?? "")) return undefined;
		if (type.startsWith("text/html")) return { type: "html", text: htmlToText(decodeBody(headers, body)) };
		if (type.startsWith("text/")) return { type: "plain", text: decodeBody(headers, body) };
		return undefined;
	};
	return storedText(find(raw)?.text ?? "").trim();
}

export interface MailAttachment {
	name: string;
	mime: string;
	bytes: Uint8Array;
}

const decodeWords = (value: string) =>
	value
		.replace(/(\?=)\s+(?==\?)/g, "$1")
		.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (whole, charset: string, kind: string, text: string) => {
			try {
				const binary =
					kind.toUpperCase() === "B"
						? atob(text)
						: text
								.replace(/_/g, " ")
								.replace(/=([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
				return new TextDecoder(charset).decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
			} catch {
				return whole;
			}
		});

/** A part's file name: `filename*=utf-8''…` (RFC 2231), `filename="…"`, or the type's `name="…"`. */
function fileName(headers: Map<string, string>): string | undefined {
	const disposition = headers.get("content-disposition") ?? "";
	const extended = /filename\*=(?:[^']*'[^']*')?("?)([^;"]+)\1/i.exec(disposition)?.[2];
	if (extended) {
		try {
			return decodeURIComponent(extended.trim());
		} catch {
			return extended.trim();
		}
	}
	const plain =
		/filename="([^"]*)"|filename=([^;\s]+)/i.exec(disposition) ??
		/\bname="([^"]*)"|\bname=([^;\s]+)/i.exec(headers.get("content-type") ?? "");
	const name = plain?.[1] ?? plain?.[2];
	return name ? decodeWords(name).trim() : undefined;
}

export function mailAttachments(raw: string): MailAttachment[] {
	const found: MailAttachment[] = [];
	const walk = (part: string, depth: number) => {
		const { headers, body } = entity(part);
		const contentType = headers.get("content-type") ?? "text/plain";
		const boundary = /boundary="?([^";]+)"?/i.exec(contentType)?.[1];
		if (/^multipart\//i.test(contentType) && boundary && depth < 5) {
			for (const piece of body.split(`--${boundary}`).slice(1))
				// The line break before a boundary belongs to the boundary (RFC 2046), not to the part.
				if (!piece.startsWith("--")) walk(piece.replace(/^\r?\n/, "").replace(/\r?\n$/, ""), depth + 1);
			return;
		}
		const name = fileName(headers);
		if (!name) return;
		found.push({
			name: storedText(name.replace(/[\\/]/g, "_").slice(0, 200)),
			mime: /^[\w.+-]+\/[\w.+-]+/.exec(contentType.trim())?.[0].toLowerCase() ?? "application/octet-stream",
			bytes: transferBytes(headers, body) ?? new TextEncoder().encode(body),
		});
	};
	walk(raw, 0);
	return found;
}

export function mailHeaders(raw: string): Map<string, string> {
	const { headers } = entity(raw);
	return new Map(
		[...headers].map(([name, value]) => [
			name,
			storedText((name === "subject" ? decodeWords(value) : value).replace(/\p{Cc}+/gu, " ").trim()),
		]),
	);
}

export const NEW_RECIPIENTS_PER_DAY = 50;
export const BOUNCE_RATE = 0.05;
const BOUNCE_MIN_SENT = 20;
const PAUSE_MS = 24 * 60 * 60_000;

const day = (now: number) => new Date(now).toISOString().slice(0, 10);

export async function recordCorrespondent(sql: Sql, accountId: string, address: string): Promise<void> {
	await sql.query("INSERT INTO mail_correspondents (account_id, address) VALUES ($1, $2) ON CONFLICT DO NOTHING", [
		accountId,
		address.toLowerCase(),
	]);
}

export async function recordBounce(sql: Sql, accountId: string, now = Date.now()): Promise<void> {
	const { rows } = await sql.query<{ bounces: number; sent: number }>(
		"INSERT INTO mail_health (account_id, bounces, sent) VALUES ($1, 1, 0) ON CONFLICT (account_id) DO UPDATE SET bounces = mail_health.bounces + 1 RETURNING bounces, sent",
		[accountId],
	);
	const row = rows[0];
	if (row && row.sent >= BOUNCE_MIN_SENT && row.bounces / row.sent > BOUNCE_RATE)
		await sql.query("UPDATE mail_health SET paused_until = $1 WHERE account_id = $2", [now + PAUSE_MS, accountId]);
}

export async function recordReturnedMail(sql: Sql, accountId: string, raw: string): Promise<void> {
	const report = raw.slice(0, 2_000_000);
	const copy = report.search(/^content-type:\s*(?:message\/(?:rfc822|global(?:-headers)?)|text\/rfc822-headers)\b/im);
	const status = copy < 0 ? report : report.slice(0, copy);
	const copiedHead =
		copy < 0
			? ""
			: report
					.slice(copy)
					.split(/\r?\n\r?\n/, 2)
					.join("\n");
	const named = [
		...`${status}\n${copiedHead}`.matchAll(/^(?:x-)?(?:original-)?message-id:\s*(<[^<>\s\p{Cc}\p{Cs}]+>)/gimu),
	]
		.slice(0, 20)
		.map(([, id]) => id);
	if (
		!named.length ||
		/^disposition:/im.test(status) ||
		(/^action:/im.test(status) && !/^action:\s*failed/im.test(status))
	)
		return;
	const { rowCount } = await sql.query(
		"UPDATE mail_routes SET sent = false WHERE account_id = $1 AND sent AND message_id = ANY(SELECT jsonb_array_elements_text($2::jsonb))",
		[accountId, jsonbText(named)],
	);
	if (rowCount) await recordBounce(sql, accountId);
}

export async function admitSend(
	sql: Sql,
	accountId: string,
	recipient: string,
	now = Date.now(),
): Promise<{ ok: true } | { ok: false; error: string }> {
	const address = recipient.toLowerCase();
	await sql.query("INSERT INTO mail_health (account_id) VALUES ($1) ON CONFLICT DO NOTHING", [accountId]);
	const health = (
		await sql.query<{ paused_until: string | null }>(
			"SELECT paused_until FROM mail_health WHERE account_id = $1 FOR UPDATE",
			[accountId],
		)
	).rows[0];
	if (health?.paused_until && Number(health.paused_until) > now)
		return { ok: false, error: "Outbound mail is paused after too many bounces; it resumes within a day." };
	const known =
		(await sql.query("SELECT 1 FROM mail_correspondents WHERE account_id = $1 AND address = $2", [accountId, address]))
			.rows.length > 0;
	const today = day(now);
	if (!known) {
		const already = await sql.query(
			"SELECT 1 FROM mail_sends WHERE account_id = $1 AND recipient = $2 AND day = $3 AND is_new",
			[accountId, address, today],
		);
		if (already.rows.length === 0) {
			const { rows } = await sql.query<{ n: string }>(
				"SELECT COUNT(DISTINCT recipient) AS n FROM mail_sends WHERE account_id = $1 AND day = $2 AND is_new",
				[accountId, today],
			);
			if (Number(rows[0]?.n ?? 0) >= NEW_RECIPIENTS_PER_DAY)
				return {
					ok: false,
					error: `Mail to people who have not written first is limited to ${NEW_RECIPIENTS_PER_DAY} a day.`,
				};
		}
	}
	await sql.query("INSERT INTO mail_sends (account_id, recipient, day, is_new, at) VALUES ($1, $2, $3, $4, $5)", [
		accountId,
		address,
		today,
		!known,
		now,
	]);
	await sql.query("UPDATE mail_health SET sent = sent + 1 WHERE account_id = $1", [accountId]);
	return { ok: true };
}

async function forgetSend(sql: Sql, accountId: string, recipient: string, at: number): Promise<void> {
	await sql.query("SELECT 1 FROM mail_health WHERE account_id = $1 FOR UPDATE", [accountId]);
	const { rowCount } = await sql.query(
		"DELETE FROM mail_sends WHERE ctid = (SELECT ctid FROM mail_sends WHERE account_id = $1 AND day = $4 AND recipient = $2 AND at = $3 LIMIT 1)",
		[accountId, recipient.toLowerCase(), at, day(at)],
	);
	if (rowCount) await uncountSend(sql, accountId);
}

async function refuseSend(sql: Sql, accountId: string, recipient: string, at: number): Promise<void> {
	await uncountSend(sql, accountId);
	await sql.query(
		"UPDATE mail_sends SET refused = true WHERE account_id = $1 AND day = $4 AND recipient = $2 AND at = $3",
		[accountId, recipient.toLowerCase(), at, day(at)],
	);
}

async function uncountSend(sql: Sql, accountId: string): Promise<void> {
	await sql.query("UPDATE mail_health SET sent = sent - 1 WHERE account_id = $1", [accountId]);
}

export const messageId = (domain: string) => `<${crypto.randomUUID()}@${domain}>`;

export function threadHeaders(replyTo: string | undefined, references: string[] = []): Record<string, string> {
	if (!replyTo) return {};
	const chain = [...references.filter((ref) => ref !== replyTo), replyTo].slice(-20);
	return { "In-Reply-To": replyTo, References: chain.join(" ") };
}

export async function sendMail(
	config: MailConfig,
	input: {
		accountId: string;
		from: string;
		to: string;
		subject: string;
		text: string;
		replyTo?: string;
		references?: string[];
		images?: OutboundImage[];
		audio?: OutboundAudio[];
		replyAddress?: string;
	},
): Promise<ChannelDelivery> {
	if (!config.sender) return { ok: false, error: "email sending is not set up", retryable: false };
	const at = Date.now();
	const admitted = await config.database.account(input.accountId, (sql) =>
		admitSend(sql, input.accountId, input.to, at),
	);
	if (!admitted.ok) return { ok: false, error: admitted.error, retryable: false };
	const id = messageId(config.domain);
	const mail: OutgoingMail = {
		to: input.to,
		from: input.from,
		subject: input.subject,
		text:
			input.text.trim() ||
			[
				...(input.images ?? []).map((image) => `[Chart: ${image.alt}]`),
				...(input.audio ?? []).map(() => "[Voice note attached]"),
			].join("\n"),
		headers: { "Message-ID": id, ...threadHeaders(input.replyTo, input.references) },
		...(input.replyAddress ? { replyTo: input.replyAddress } : {}),
		...(input.images?.length || input.audio?.length
			? {
					attachments: [
						...(input.images ?? []).map((image) => ({ filename: image.name, type: "image/png", content: image.png })),
						...(input.audio ?? []).map((audio) => ({ filename: audio.name, type: audio.mime, content: audio.bytes })),
					],
				}
			: {}),
	};
	const recount = (change: (sql: Sql) => Promise<void>) =>
		config.database
			.account(input.accountId, change)
			.catch((error: unknown) => console.error("mail: the count of sent mail is one off", error));
	const forget = () => recount((sql) => forgetSend(sql, input.accountId, input.to, at));
	try {
		const sent = await config.sender.send(mail);
		if (!sent || !sent.undelivered) return { ok: true, messageId: (sent && sent.messageId) || id };
		if (sent.undelivered === "bounced") await recount((sql) => recordBounce(sql, input.accountId));
		else await recount((sql) => refuseSend(sql, input.accountId, input.to, at));
		return {
			ok: false,
			error:
				sent.undelivered === "bounced"
					? `Mail to ${input.to} bounces, so it was not delivered.`
					: `The mail service refused this mail: it blocks ${input.to}, or the address it was sent from.`,
			retryable: false,
		};
	} catch (error) {
		if (!(error instanceof MailNotSent)) throw error;
		await forget();
		return {
			ok: false,
			error: error.message,
			retryable: error.waitMs !== undefined,
			...(error.waitMs !== undefined ? { waitMs: error.waitMs } : {}),
		};
	}
}

export async function botSender(
	sql: Sql,
	domain: string,
	accountId: string,
	botId: string,
): Promise<{ from: string; replyAddress?: string } | undefined> {
	const { rows } = await sql.query<{ handle: string }>("SELECT handle FROM handles WHERE account_id = $1", [accountId]);
	const handle = rows[0]?.handle;
	if (!handle) return undefined;
	const name = (await new SettingsStore(sql, accountId, botId).read()).name;
	const replyAddress = taggedAddress(handle, name, domain);
	return { from: namedAddress(name, accountAddress(handle, domain)), ...(replyAddress ? { replyAddress } : {}) };
}

export async function recordMailRoute(
	sql: Sql,
	input: {
		messageId: string;
		accountId: string;
		botId: string;
		correspondent: string;
		settled: boolean;
		sent?: boolean;
	},
	now = Date.now(),
): Promise<string> {
	const { rows: written } = await sql.query<{ bot_id: string }>(
		`INSERT INTO mail_routes (message_id, account_id, bot_id, correspondent, created_at, sent, settled)
		 VALUES ($1, $2, $3, $4, $5, $6, $7)
		 ON CONFLICT (account_id, message_id) DO UPDATE SET bot_id = excluded.bot_id, correspondent = excluded.correspondent, settled = true, created_at = excluded.created_at
		 WHERE excluded.settled AND NOT mail_routes.settled RETURNING bot_id`,
		[
			input.messageId,
			input.accountId,
			input.botId,
			input.correspondent.toLowerCase(),
			now,
			input.sent ?? false,
			input.settled,
		],
	);
	if (written[0]) return written[0].bot_id;
	const { rows } = await sql.query<{ bot_id: string }>(
		"SELECT bot_id FROM mail_routes WHERE account_id = $1 AND message_id = $2",
		[input.accountId, input.messageId],
	);
	return rows[0]?.bot_id ?? input.botId;
}

export const MAIL_CONVERSATION_MS = 30 * 24 * 60 * 60_000;

export async function mailConversationBot(
	sql: Sql,
	accountId: string,
	from: string,
	references: readonly string[],
	{ settledOnly = false, now = Date.now() }: { settledOnly?: boolean; now?: number } = {},
): Promise<string | undefined> {
	if (references.length) {
		const { rows } = await sql.query<{ bot_id: string }>(
			"SELECT bot_id FROM mail_routes WHERE account_id = $1 AND message_id = ANY(SELECT jsonb_array_elements_text($2::jsonb)) AND (settled OR NOT $3) ORDER BY created_at DESC LIMIT 1",
			[accountId, jsonbText(references), settledOnly],
		);
		if (rows[0]) return rows[0].bot_id;
	}
	const { rows } = await sql.query<{ bot_id: string }>(
		"SELECT bot_id FROM mail_routes WHERE account_id = $1 AND correspondent = $2 AND created_at > $3 AND (settled OR NOT $4) ORDER BY created_at DESC LIMIT 1",
		[accountId, from.toLowerCase(), now - MAIL_CONVERSATION_MS, settledOnly],
	);
	return rows[0]?.bot_id;
}

export function emailSender(config: MailConfig): ChannelSender {
	return {
		async send(link: ChannelLink, message: ChannelOutbound): Promise<ChannelDelivery> {
			const sender = await config.database.account(link.accountId, (sql) =>
				botSender(sql, config.domain, link.accountId, link.botId),
			);
			if (!sender)
				return { ok: false, error: "the bot has no email address: set your handle in Settings", retryable: false };
			const subject =
				message.replyTo && message.subject && !/^re:/i.test(message.subject)
					? `Re: ${message.subject}`
					: (message.subject ?? "Message from your bot");
			const sent = await sendMail(config, {
				accountId: link.accountId,
				from: sender.from,
				...(sender.replyAddress ? { replyAddress: sender.replyAddress } : {}),
				to: link.externalChat,
				subject,
				text: message.text,
				...(message.images?.length ? { images: message.images } : {}),
				...(message.audio?.length ? { audio: message.audio } : {}),
				...(message.replyTo ? { replyTo: message.replyTo } : {}),
				...(message.references ? { references: message.references } : {}),
			});
			if (sent.ok && sent.messageId) {
				const messageId = sent.messageId;
				await config.database
					.account(link.accountId, (sql) =>
						recordMailRoute(sql, {
							messageId,
							accountId: link.accountId,
							botId: link.botId,
							correspondent: link.externalChat,
							settled: true,
							sent: true,
						}),
					)
					.catch((error: unknown) => console.error("mail: route not kept", error));
			}
			return sent;
		},
	};
}

const INBOUND_WINDOW_SECONDS = 5 * 60;

export async function verifyInboundMail(
	request: Request,
	secret: string | undefined,
	now = Date.now(),
): Promise<{ from: string; to: string; raw: string } | undefined> {
	const timestamp = request.headers.get("x-mail-timestamp") ?? "";
	const signature = request.headers.get("x-mail-signature") ?? "";
	if (!secret || !/^\d+$/.test(timestamp) || Math.abs(now / 1000 - Number(timestamp)) > INBOUND_WINDOW_SECONDS)
		return undefined;
	const body = await request.text();
	if (!sameSignature(signature, await hmacHex(secret, `${timestamp}.${body}`))) return undefined;
	const mail = JSON.parse(body) as { from?: unknown; to?: unknown; raw?: unknown };
	return typeof mail.from === "string" && typeof mail.to === "string" && typeof mail.raw === "string"
		? { from: storedText(mail.from), to: storedText(mail.to), raw: mail.raw }
		: undefined;
}
