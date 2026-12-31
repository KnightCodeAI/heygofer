import { isArchived } from "../bots/bots.ts";
import type { Database } from "@heygofer/ports";
import { storedText } from "@heygofer/protocol";
import { markOnboarding } from "../account/account.ts";
import { mailOwner } from "./mail-addresses.ts";
import { type FileStore, putFile } from "../files/files.ts";
import { isTextFile } from "../files/read-file.ts";
import { hearOnce } from "./heard.ts";
import { channelRequestId } from "./replies.ts";
import { keepMail, mailKept, type MailFile, mayStartBot } from "./mail-inbox.ts";
import {
	type MailAttachment,
	mailAttachments,
	mailHeaders,
	mailConversationBot,
	mailText,
	recordCorrespondent,
	recordMailRoute,
	recordReturnedMail,
} from "./mail.ts";
import type { ChannelLink, InboundMessage, StoredLink } from "./contract.ts";
import { consumeLinkCode, linkFor, ROOM_TAKEN, slackInstaller, unlink } from "./linking.ts";
import { namedBot, pickBot, routeCandidates, type RouteJudge, routeChat } from "./router.ts";
import { moveChat, setChannelTitle } from "./settings.ts";

export interface ChannelRouting {
	database: Database;
	toBot(link: ChannelLink, inbound: InboundMessage, options: { outside: boolean }): Promise<void>;
	telegramNotice(chatId: string, text: string): Promise<void>;
	slackNotice(accountId: string, externalChat: string, text: string): Promise<void>;
	slackChannelName(accountId: string, externalChat: string): Promise<string | undefined>;
	mailRoutines?(botId: string, mail: InboundMail): Promise<number>;
	mailArrived?(botId: string): Promise<void>;
	files?: FileStore;
	judge?: RouteJudge;
}

export function linkedText(linked: StoredLink, room: "chat" | "channel" = "chat"): string {
	return linked.mode === "mentions"
		? `Linked. Mention me or name one of your bots here ("Ada, ...") to reach it. To have them follow the whole ${room}, choose Listen in HeyGofer, Settings, Chat apps.`
		: 'Linked. Your messages here now reach your bots: name one ("Ada, ...") to reach it, or each message goes to the bot it is for.';
}

export async function namedInRoom(database: Database, stored: StoredLink, message: InboundMessage): Promise<boolean> {
	if (stored.mode !== "mentions" || message.mentioned !== false) return true;
	return namesABot(database, stored, message.text);
}

export async function namesABot(database: Database, stored: StoredLink, text: string): Promise<boolean> {
	if (stored.botId) return false;
	const candidates = await database.account(stored.accountId, (sql) => routeCandidates(sql, stored.accountId));
	return namedBot(text, candidates) !== undefined;
}

export async function telegramMessages(routing: ChannelRouting, messages: InboundMessage[]): Promise<void> {
	const { database } = routing;
	for (const message of messages) {
		const { movedTo } = message;
		if (movedTo) {
			await database.system("telegram: group moved", (sql) => moveChat(sql, "telegram", message.externalChat, movedTo));
			continue;
		}
		const linked = await database.system("telegram: link code", (sql) =>
			consumeLinkCode(sql, { channel: "telegram", code: message.text, externalChat: message.externalChat }),
		);
		if (linked === "taken") {
			await routing.telegramNotice(message.externalChat, ROOM_TAKEN);
			continue;
		}
		const stored = linked
			? undefined
			: await database.system("telegram: route", (sql) => linkFor(sql, "telegram", message.externalChat));
		if (stored) {
			if (!(await namedInRoom(database, stored, message))) continue;
			const outside =
				message.externalChat.startsWith("-") &&
				(await database.system("telegram: sender", (sql) => linkFor(sql, "telegram", message.externalUser)))
					?.accountId !== stored.accountId;
			const link = await routeChat(database, routing.judge, stored, message.text, outside);
			if (!link) {
				if (message.fromBot) continue;
				await routing.telegramNotice(message.externalChat, "Make a bot in HeyGofer first.");
				continue;
			}
			await routing.toBot(link, message, { outside });
			continue;
		}
		if (!linked && (message.fromBot || message.mentioned === false)) continue;
		if (linked)
			await database.account(linked.accountId, async (sql) => {
				await markOnboarding(sql, linked.accountId, "chat-app");
				if (message.title)
					await setChannelTitle(sql, linked.accountId, `telegram:${message.externalChat}`, message.title);
			});
		await routing.telegramNotice(
			message.externalChat,
			!linked ? "Send the link code shown in HeyGofer, Settings, Chat apps." : linkedText(linked),
		);
	}
}

export async function slackDirect(routing: ChannelRouting, messages: InboundMessage[]): Promise<void> {
	for (const message of messages) {
		const stored = await routing.database.system("slack: route", (sql) => linkFor(sql, "slack", message.externalChat));
		const link = stored && (await routeChat(routing.database, routing.judge, stored, message.text, false));
		if (link) await routing.toBot(link, message, { outside: false });
	}
}

export async function slackChannelPost(routing: ChannelRouting, message: InboundMessage): Promise<void> {
	const { database } = routing;
	const [team] = message.externalChat.split(":");
	if (message.mentioned) {
		const code = message.text.replace(/<@[A-Z0-9]+>/g, "").trim();
		const linked = await database.system("slack: link code", async (sql) => {
			const link = await consumeLinkCode(sql, {
				channel: "slack",
				code,
				externalChat: message.externalChat,
				group: true,
			});
			if (!link || link === "taken" || (await slackInstaller(sql, team!, link.accountId))) return link;
			await unlink(sql, link.accountId, "slack", message.externalChat);
			return "refused";
		});
		if (linked === "refused") return;
		if (linked === "taken") {
			const held = await database.system("slack: route", (sql) => linkFor(sql, "slack", message.externalChat));
			if (held) await routing.slackNotice(held.accountId, message.externalChat, ROOM_TAKEN);
			return;
		}
		if (linked) {
			const name = await routing.slackChannelName(linked.accountId, message.externalChat);
			await database.account(linked.accountId, async (sql) => {
				await markOnboarding(sql, linked.accountId, "chat-app");
				if (name) await setChannelTitle(sql, linked.accountId, `slack:${message.externalChat}`, name);
			});
			await routing.slackNotice(linked.accountId, message.externalChat, linkedText(linked, "channel"));
			return;
		}
	}
	const stored = await database.system("slack: route", (sql) => linkFor(sql, "slack", message.externalChat));
	if (!stored) return;
	const mentioned = message.mentioned === true || (await namesABot(database, stored, message.text));
	if (stored.mode === "mentions" && !mentioned) return;
	if (message.fromBot && !mentioned) return;
	const owner = (await database.system("slack: installer", (sql) => slackInstaller(sql, team!, stored.accountId)))
		?.ownerUserId;
	const outside = !owner || message.externalUser !== owner;
	const link = await routeChat(database, routing.judge, stored, message.text, outside);
	if (link) await routing.toBot(link, message, { outside });
}

export interface InboundMail {
	from: string;
	to: string;
	raw: string;
}

const MAIL_SENT_AGAIN_MS = 5 * 24 * 60 * 60_000;

const addressOf = (value: string) => (/<([^>]+)>/.exec(value)?.[1] ?? value).trim().toLowerCase();

export async function receiveMail(
	routing: Pick<ChannelRouting, "database" | "toBot" | "mailRoutines" | "mailArrived" | "files" | "judge">,
	mail: InboundMail,
): Promise<boolean> {
	const { database } = routing;
	const owner = await database.system("mail: route", (sql) => mailOwner(sql, addressOf(mail.to)));
	if (!owner) return false;
	const { accountId } = owner;
	const from = addressOf(mail.from);
	const headers = mailHeaders(mail.raw);
	if (/^(mailer-daemon|postmaster)@/i.test(from) || /multipart\/report/i.test(headers.get("content-type") ?? "")) {
		await database.account(accountId, (sql) => recordReturnedMail(sql, accountId, mail.raw));
		return true;
	}
	const messageId = headers.get("message-id");
	const references = (headers.get("references") ?? "").split(/\s+/).filter(Boolean);
	const inReplyTo = (headers.get("in-reply-to") ?? "").split(/\s+/).filter(Boolean);
	const routedBefore =
		!owner.botId && messageId
			? await database.account(
					accountId,
					async (sql) =>
						(
							await sql.query<{ bot_id: string; settled: boolean }>(
								"SELECT bot_id, settled FROM mail_routes WHERE account_id = $1 AND message_id = $2",
								[accountId, messageId],
							)
						).rows[0],
				)
			: undefined;
	const reached = owner.botId ?? routedBefore?.bot_id;
	const kept =
		messageId && reached ? await database.account(accountId, (sql) => mailKept(sql, reached, messageId)) : undefined;
	const routed = !owner.botId;
	const heardBy = (
		botId: string,
		said: { text: string; subject: string; references: string[]; files: MailFile[] },
	): [ChannelLink, InboundMessage] => [
		{ channel: "email", externalChat: from, accountId, botId, mode: "direct", ...(routed ? { routed: true } : {}) },
		{
			channel: "email",
			externalChat: from,
			externalUser: from,
			text: withFileList(said.text, said.files),
			...(messageId ? { messageId } : {}),
			references: said.references,
			subject: said.subject,
		},
	];
	const known = await database.account(accountId, (sql) => mayStartBot(sql, accountId, from));
	const pickedByStranger = known && routedBefore?.settled === false;
	const ofStranger =
		pickedByStranger ||
		(known &&
			kept?.started === true &&
			kept.from !== from &&
			!(await database.account(accountId, (sql) => mayStartBot(sql, accountId, kept.from))));
	if (kept && reached && ((kept.started && !ofStranger) || !known || kept.from === from)) {
		if (kept.started && known && kept.from === from && Date.now() - kept.receivedAt < MAIL_SENT_AGAIN_MS)
			await routing.toBot(...heardBy(reached, kept), { outside: true });
		return true;
	}
	const earlier = pickedByStranger ? undefined : reached;
	const attachments = mailAttachments(mail.raw);
	const text = storedText((mailText(mail.raw.slice(0, 2_000_000)) + inlineTexts(attachments)).slice(0, 200_000));
	const subject = headers.get("subject") ?? "";
	await database.account(accountId, (sql) => recordCorrespondent(sql, accountId, from));
	const talked = earlier
		? undefined
		: await database.account(accountId, async (sql) => {
				const id = await mailConversationBot(sql, accountId, from, [...inReplyTo, ...references], {
					settledOnly: known,
				});
				return id ? { id, archived: await isArchived(sql, accountId, id) } : undefined;
			});
	const picked =
		earlier ??
		(talked && !talked.archived
			? talked.id
			: (
					await pickBot(database, routing.judge, {
						accountId,
						text: subject ? `Subject: ${subject}\n${text}` : text,
						ask: known,
						outside: true,
					})
				)?.botId) ??
		talked?.id;
	if (!picked) return false;
	const botId =
		routed && messageId
			? await database.account(accountId, (sql) =>
					recordMailRoute(sql, { messageId, accountId, botId: picked, correspondent: from, settled: known }),
				)
			: picked;
	const bot = { accountId, botId };
	const byRoutine = routing.mailRoutines ? (await routing.mailRoutines(bot.botId, mail)) > 0 : false;
	if (byRoutine)
		await hearOnce(
			database,
			accountId,
			channelRequestId(...heardBy(botId, { text, subject, references, files: [] })),
			async () => {},
		);
	const started = byRoutine || known;
	const files = await keepAttachments(routing.files, bot, attachments, started);
	await database.account(bot.accountId, (sql) =>
		keepMail(sql, bot.accountId, bot.botId, {
			from,
			subject,
			text,
			...(messageId ? { messageId } : {}),
			references,
			files,
			started,
			inPlaceOfStrangers: ofStranger,
		}),
	);
	await routing
		.mailArrived?.(bot.botId)
		.catch((error: unknown) => console.error("mail arrived: a waiting read_email answers at its deadline", error));
	if (!started || byRoutine) return true;
	const first = messageId ? await database.account(accountId, (sql) => mailKept(sql, botId, messageId)) : undefined;
	if (first?.started && first.from !== from) return true;
	await routing.toBot(...heardBy(botId, { text, subject, references, files }), { outside: true });
	return true;
}

const MAIL_FILES_MAX = 10;
const MAIL_FILE_MAX = 15 * 1024 * 1024;

async function keepAttachments(
	store: FileStore | undefined,
	bot: { accountId: string; botId: string },
	attachments: MailAttachment[],
	started: boolean,
): Promise<MailFile[]> {
	const files: MailFile[] = [];
	for (const [index, attachment] of attachments.entries()) {
		const named = { name: attachment.name, mime: attachment.mime, size: attachment.bytes.byteLength };
		const notKept = !started
			? "only mail that starts the bot keeps its files"
			: !store
				? "files are not kept here"
				: index >= MAIL_FILES_MAX
					? `a mail keeps at most ${MAIL_FILES_MAX} files`
					: named.size === 0 || named.size > MAIL_FILE_MAX
						? "files go up to 15 MB"
						: undefined;
		if (notKept || !store) {
			files.push({ ...named, notKept: notKept ?? "files are not kept here" });
			continue;
		}
		const ref = await putFile(
			store,
			bot.accountId,
			{ name: attachment.name, kind: "attachment", botId: bot.botId, mime: attachment.mime },
			attachment.bytes,
		);
		files.push({ ...named, file: ref.id });
	}
	return files;
}

const withFileList = (text: string, files: MailFile[]) => {
	const kept = files.filter((file) => file.file);
	return kept.length
		? `${text}\n\nAttached files (library ids): ${kept.map((file) => `${file.name} (${file.file})`).join(", ")}`
		: text;
};

const INLINE_TEXT_MAX = 100_000;

const inlineTexts = (attachments: MailAttachment[]) =>
	attachments
		.filter((file) => isTextFile(file.mime) && file.bytes.byteLength > 0 && file.bytes.byteLength <= INLINE_TEXT_MAX)
		.map((file) => `\n\n--- Attached file ${file.name} ---\n${new TextDecoder().decode(file.bytes).trim()}`)
		.join("");
