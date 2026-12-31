import { safeEqual } from "@heygofer/core/auth";
import {
	type ChannelDelivery,
	bareEmoji,
	contactText,
	type ChannelLink,
	type ChannelOutbound,
	type ChannelSender,
	type InboundAttachment,
	type InboundMessage,
	placeText,
	pollText,
	splitMarkdown,
	stickerText,
	toTelegramHtml,
} from "@heygofer/core/channels";
import { refused } from "../../../channels/refused.ts";

export interface TelegramConfig {
	token: string;
	webhookSecret: string;
	apiUrl?: string;
}

const LIMIT = 4_096;
const MARKDOWN_LIMIT = 3_500;

type Entity = { type: string; offset: number; length: number };
type TelegramFile = { file_id: string; file_size?: number; file_name?: string; mime_type?: string };
type Place = { latitude: number; longitude: number };
type Message = {
	message_id: number;
	chat: { id: number; type: string; title?: string };
	from?: { id: number; is_bot?: boolean };
	sender_chat?: { id: number };
	text?: string;
	entities?: Entity[];
	caption?: string;
	caption_entities?: Entity[];
	voice?: TelegramFile;
	audio?: TelegramFile;
	photo?: (TelegramFile & { width: number; height: number })[];
	document?: TelegramFile;
	video?: TelegramFile;
	video_note?: TelegramFile;
	sticker?: TelegramFile & { emoji?: string };
	location?: Place;
	venue?: { location: Place; title: string; address: string };
	contact?: { phone_number: string; first_name: string; last_name?: string };
	poll?: { question: string; options: { text: string }[] };
	forward_origin?: { type: string; sender_user?: { id: number } };
	reply_to_message?: { from?: { id: number } };
	migrate_to_chat_id?: number;
};
type CallbackQuery = {
	id: string;
	from: { id: number };
	data?: string;
	message?: Pick<Message, "message_id" | "chat">;
};
type Update = { message?: Message; callback_query?: CallbackQuery };

function described(message: Message): string {
	if (message.venue)
		return placeText({ ...message.venue.location, name: message.venue.title, address: message.venue.address });
	if (message.location) return placeText(message.location);
	if (message.contact)
		return contactText([message.contact.first_name, message.contact.last_name].filter(Boolean).join(" "), [
			message.contact.phone_number,
		]);
	if (message.poll)
		return pollText(
			message.poll.question,
			message.poll.options.map((option) => option.text),
		);
	return message.sticker ? stickerText(message.sticker.emoji) : "";
}

const CALLBACK_BYTES = 64;

export function callbackData(choice: string): string {
	let data = "";
	for (const char of choice) {
		if (new TextEncoder().encode(data + char).length > CALLBACK_BYTES) break;
		data += char;
	}
	return data;
}

export function telegram(config: TelegramConfig) {
	const api = (method: string) => `${config.apiUrl ?? "https://api.telegram.org"}/bot${config.token}/${method}`;
	let username: Promise<string | undefined> | undefined;

	const addressed = async (message: Message): Promise<boolean> => {
		if (message.reply_to_message?.from && String(message.reply_to_message.from.id) === config.token.split(":")[0])
			return true;
		const name = await (username ??= fetch(api("getMe"))
			.then(async (response) =>
				((await response.json()) as { result?: { username?: string } }).result?.username?.toLowerCase(),
			)
			.catch(() => undefined));
		if (!name) username = undefined;
		const words = message.text ?? message.caption ?? "";
		return (message.entities ?? message.caption_entities ?? []).some(
			(entity) =>
				(entity.type === "mention" || entity.type === "bot_command") &&
				words
					.slice(entity.offset, entity.offset + entity.length)
					.toLowerCase()
					.endsWith(`@${name}`),
		);
	};

	const attachment = (file: TelegramFile, name: string, mime: string, voice?: boolean): InboundAttachment => ({
		name,
		mime,
		...(file.file_size ? { size: file.file_size } : {}),
		...(voice ? { voice } : {}),
		load: async () => {
			const found = (await (
				await fetch(api(`getFile?file_id=${encodeURIComponent(file.file_id)}`), { signal: AbortSignal.timeout(15_000) })
			).json()) as { ok?: boolean; result?: { file_path?: string } };
			if (!found.ok || !found.result?.file_path) throw new Error("Telegram did not give the file");
			const response = await fetch(
				`${config.apiUrl ?? "https://api.telegram.org"}/file/bot${config.token}/${found.result.file_path}`,
				{ signal: AbortSignal.timeout(60_000) },
			);
			if (!response.ok) throw new Error(`Telegram answered ${response.status}`);
			return new Uint8Array(await response.arrayBuffer());
		},
	});

	const attachments = (message: Message): InboundAttachment[] => {
		const files: InboundAttachment[] = [];
		if (message.voice)
			files.push(attachment(message.voice, "Voice note.ogg", message.voice.mime_type ?? "audio/ogg", true));
		if (message.audio)
			files.push(
				attachment(message.audio, message.audio.file_name ?? "Audio.mp3", message.audio.mime_type ?? "audio/mpeg"),
			);
		const photo = message.photo?.at(-1);
		if (photo) files.push(attachment(photo, `Photo ${message.message_id}.jpg`, "image/jpeg"));
		if (message.document)
			files.push(
				attachment(
					message.document,
					message.document.file_name ?? "File",
					message.document.mime_type ?? "application/octet-stream",
				),
			);
		if (message.video)
			files.push(
				attachment(
					message.video,
					message.video.file_name ?? `Video ${message.message_id}.mp4`,
					message.video.mime_type ?? "video/mp4",
				),
			);
		if (message.video_note)
			files.push(attachment(message.video_note, `Video message ${message.message_id}.mp4`, "video/mp4"));
		return files;
	};

	const sender: ChannelSender = {
		async send(link: ChannelLink, message: ChannelOutbound): Promise<ChannelDelivery> {
			let first: string | undefined;
			const pieces = message.text.trim() ? splitMarkdown(message.text, MARKDOWN_LIMIT) : [];
			const buttons = message.choices?.length
				? {
						reply_markup: {
							inline_keyboard: message.choices.map((choice) => [
								{ text: choice.slice(0, 80), callback_data: callbackData(choice) },
							]),
						},
					}
				: {};
			for (const [index, piece] of pieces.entries()) {
				const sendPiece = (html: boolean) =>
					fetch(api("sendMessage"), {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({
							chat_id: link.externalChat,
							text: html ? toTelegramHtml(piece) : piece.slice(0, LIMIT),
							...(html ? { parse_mode: "HTML" } : {}),
							...(index === 0 && message.replyTo
								? { reply_parameters: { message_id: Number(message.replyTo), allow_sending_without_reply: true } }
								: {}),
							...(index === pieces.length - 1 ? buttons : {}),
						}),
					});
				let response = await sendPiece(true);
				if (response.status === 400) response = await sendPiece(false);
				if (!response.ok) return refused("Telegram", response, index > 0);
				first ??= String(((await response.json()) as { result?: { message_id?: number } }).result?.message_id ?? "");
			}
			for (const image of message.images ?? []) {
				const form = new FormData();
				form.set("chat_id", link.externalChat);
				form.set("caption", image.alt.slice(0, 1_000));
				form.set("photo", new Blob([image.png as BlobPart], { type: "image/png" }), image.name);
				const sent = await fetch(api("sendPhoto"), { method: "POST", body: form }).catch(() => undefined);
				if (sent?.ok) {
					first ??= String(((await sent.json()) as { result?: { message_id?: number } }).result?.message_id ?? "");
					continue;
				}
				await notice(link.externalChat, image.fallback.slice(0, LIMIT)).catch(() => undefined);
			}
			let missed = 0;
			for (const audio of message.audio ?? []) {
				const form = new FormData();
				form.set("chat_id", link.externalChat);
				form.set("voice", new Blob([audio.bytes as BlobPart], { type: audio.mime }), audio.name);
				const sent = await fetch(api("sendVoice"), { method: "POST", body: form }).catch(() => undefined);
				if (sent?.ok) {
					first ??= String(((await sent.json()) as { result?: { message_id?: number } }).result?.message_id ?? "");
					continue;
				}
				const said = await notice(link.externalChat, audio.fallback.slice(0, LIMIT)).catch(() => undefined);
				if (!said?.ok) missed++;
			}
			if (missed && !message.text.trim() && !message.images?.length)
				return { ok: false, error: "the voice note did not get through", retryable: true };
			return { ok: true, ...(first ? { messageId: first } : {}) };
		},
		async react(link, messageId, emoji) {
			const bare = bareEmoji(emoji);
			const response = await fetch(api("setMessageReaction"), {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					chat_id: link.externalChat,
					message_id: Number(messageId),
					reaction: [{ type: "emoji", emoji: bare === "😂" ? "🤣" : bare }],
				}),
			}).catch(() => undefined);
			return Boolean(response?.ok);
		},
		typing: {
			everyMs: 4_000,
			open:
				async ({ link }) =>
				(signal) =>
					fetch(api("sendChatAction"), {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ chat_id: link.externalChat, action: "typing" }),
						signal,
					}),
		},
	};

	const notice = async (chatId: string, text: string): Promise<Response> =>
		fetch(api("sendMessage"), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ chat_id: chatId, text }),
		});

	const tap = async (query: CallbackQuery): Promise<InboundMessage[]> => {
		const post = (method: string, body: object) =>
			fetch(api(method), {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			}).catch(() => undefined);
		await post("answerCallbackQuery", { callback_query_id: query.id });
		if (!query.data || !query.message || query.message.chat.type !== "private") return [];
		await post("editMessageReplyMarkup", {
			chat_id: query.message.chat.id,
			message_id: query.message.message_id,
			reply_markup: { inline_keyboard: [] },
		});
		return [
			{
				channel: "telegram",
				externalChat: String(query.message.chat.id),
				externalUser: String(query.from.id),
				text: query.data,
				messageId: String(query.message.message_id),
			},
		];
	};
	return {
		sender,
		notice,
		async verify(request: Request): Promise<InboundMessage[] | undefined> {
			if (!(await safeEqual(request.headers.get("x-telegram-bot-api-secret-token") ?? "", config.webhookSecret)))
				return undefined;
			const update = (await request.json().catch(() => ({}))) as Update;
			const tapped = update.callback_query;
			if (tapped) return tap(tapped);
			const message = update.message;
			if (message?.migrate_to_chat_id)
				return [
					{
						channel: "telegram",
						externalChat: String(message.chat.id),
						externalUser: "",
						text: "",
						movedTo: String(message.migrate_to_chat_id),
					},
				];
			if (!message?.from) return [];
			const shared = message.forward_origin !== undefined && message.forward_origin.sender_user?.id !== message.from.id;
			const files = attachments(message).map((file) => (shared ? { ...file, shared } : file));
			const text = message.text ?? message.caption ?? described(message);
			if (!text && !files.length) return [];
			return [
				{
					channel: "telegram",
					externalChat: String(message.chat.id),
					externalUser: String(message.from.id),
					...(message.from.is_bot && !message.sender_chat ? { fromBot: true } : {}),
					text: shared ? "" : text,
					...(shared ? { shared: text ? [text] : [] } : {}),
					...(message.forward_origin ? { forwarded: true } : {}),
					...(files.length ? { attachments: files } : {}),
					messageId: String(message.message_id),
					...(message.chat.type === "private"
						? {}
						: {
								mentioned: !message.forward_origin && (await addressed(message)),
								...(message.chat.title ? { title: message.chat.title } : {}),
							}),
				},
			];
		},
	};
}

export type Telegram = ReturnType<typeof telegram>;
