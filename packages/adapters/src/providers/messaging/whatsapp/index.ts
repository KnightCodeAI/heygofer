import { hmacHex, sameSignature } from "@heygofer/core/auth";
import {
	type CardChoices,
	type ChannelDelivery,
	type ChannelLink,
	type ChannelOutbound,
	type ChannelSender,
	type ChatAppMessage,
	contactText,
	type InboundAttachment,
	placeText,
	readTap,
	type SharedPlace,
	splitMarkdown,
	tapData,
	toStarMarks,
} from "@heygofer/core/channels";
import { refused } from "../../../channels/refused.ts";

export interface WhatsAppConfig {
	accessToken: string;
	phoneNumberId: string;
	appSecret: string;
	verifyToken: string;
	apiUrl?: string;
}

const LIMIT = 4_096;

type Media = { id: string; mime_type?: string; caption?: string };

type Delivery = {
	entry?: {
		changes?: {
			value?: {
				messages?: {
					from: string;
					id: string;
					type: string;
					text?: { body?: string };
					interactive?: { button_reply?: { id?: string }; list_reply?: { id?: string } };
					audio?: Media & { voice?: boolean };
					image?: Media;
					document?: Media & { filename?: string };
					video?: Media;
					sticker?: Media;
					location?: SharedPlace;
					contacts?: {
						name?: { formatted_name?: string };
						phones?: { phone?: string }[];
						emails?: { email?: string }[];
					}[];
					context?: { forwarded?: boolean; frequently_forwarded?: boolean };
				}[];
				contacts?: { wa_id: string; profile?: { name?: string } }[];
			};
		}[];
	}[];
};

export function whatsapp(config: WhatsAppConfig) {
	const graph = config.apiUrl ?? "https://graph.facebook.com/v21.0";
	const api = `${graph}/${config.phoneNumberId}/messages`;
	const send = (to: string, body: Record<string, unknown>) =>
		fetch(api, {
			method: "POST",
			headers: { authorization: `Bearer ${config.accessToken}`, "content-type": "application/json" },
			body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", to, ...body }),
		});
	const upload = async (file: { name: string; mime: string; bytes: Uint8Array }): Promise<string | undefined> => {
		const form = new FormData();
		form.set("messaging_product", "whatsapp");
		form.set("type", file.mime);
		form.set("file", new Blob([file.bytes as BlobPart], { type: file.mime }), file.name);
		const uploaded = await fetch(`${graph}/${config.phoneNumberId}/media`, {
			method: "POST",
			headers: { authorization: `Bearer ${config.accessToken}` },
			body: form,
		}).catch(() => undefined);
		return uploaded?.ok ? ((await uploaded.json().catch(() => ({}))) as { id?: string }).id : undefined;
	};
	const sendMedia = async (
		to: string,
		file: { name: string; mime: string; bytes: Uint8Array },
		body: (id: string) => Record<string, unknown>,
		fallback: string,
	): Promise<boolean> => {
		const id = await upload(file);
		const sent = id ? await send(to, body(id)).catch(() => undefined) : undefined;
		if (sent?.ok) return true;
		const said = await send(to, { type: "text", text: { body: fallback.slice(0, LIMIT) } }).catch(() => undefined);
		return Boolean(said?.ok);
	};

	const sender: ChannelSender = {
		async send(link: ChannelLink, message: ChannelOutbound): Promise<ChannelDelivery> {
			let first: string | undefined;
			const pieces = message.text.trim() ? splitMarkdown(message.text, LIMIT - 200) : [];
			const last = toStarMarks(pieces.at(-1) ?? "");
			const fits = pieces.length > 0 && last.length <= BODY_LIMIT;
			const buttons = message.choices ? choiceMessage(fits ? last : "Tap an answer.", message.choices) : undefined;
			const carried = buttons && fits ? pieces.length - 1 : -1;
			const sends = [
				...pieces.map((piece, index) =>
					index === carried
						? buttons!
						: { type: "text", text: { body: toStarMarks(piece).slice(0, LIMIT), preview_url: true } },
				),
				...(buttons && carried < 0 ? [buttons] : []),
			];
			for (const [index, body] of sends.entries()) {
				const response = await send(link.externalChat, {
					...body,
					...(index === 0 && message.replyTo ? { context: { message_id: message.replyTo } } : {}),
				});
				if (!response.ok) {
					const error = ((await response.json().catch(() => ({}))) as { error?: { code?: number; message?: string } })
						.error;
					if (error?.code === 131047)
						return {
							ok: false,
							error: "WhatsApp only lets the bot answer within 24 hours of your last message",
							retryable: false,
						};
					return refused("WhatsApp", response, index > 0, error?.message ? `: ${error.message}` : "");
				}
				first ??= ((await response.json()) as { messages?: { id?: string }[] }).messages?.[0]?.id;
			}
			for (const image of message.images ?? [])
				await sendMedia(
					link.externalChat,
					{ name: image.name, mime: "image/png", bytes: image.png },
					(id) => ({ type: "image", image: { id, caption: image.alt.slice(0, BODY_LIMIT) } }),
					image.fallback,
				);
			let missed = 0;
			for (const audio of message.audio ?? [])
				if (!(await sendMedia(link.externalChat, audio, (id) => ({ type: "audio", audio: { id } }), audio.fallback)))
					missed++;
			if (missed && !message.text.trim() && !message.images?.length)
				return { ok: false, error: "the voice note did not get through", retryable: true };
			return { ok: true, ...(first ? { messageId: first } : {}) };
		},
		async react(link, messageId, emoji) {
			const response = await send(link.externalChat, {
				type: "reaction",
				reaction: { message_id: messageId, emoji },
			}).catch(() => undefined);
			return Boolean(response?.ok);
		},
		typing: {
			everyMs: 20_000,
			open:
				async ({ messageId }) =>
				async (signal) => {
					if (!messageId) return;
					await fetch(api, {
						method: "POST",
						headers: { authorization: `Bearer ${config.accessToken}`, "content-type": "application/json" },
						body: JSON.stringify({
							messaging_product: "whatsapp",
							status: "read",
							message_id: messageId,
							typing_indicator: { type: "text" },
						}),
						signal,
					});
				},
		},
	};

	const mediaFile = (type: string, media: Media & { filename?: string; voice?: boolean }): InboundAttachment => {
		const mime = media.mime_type?.split(";")[0]?.trim() || "application/octet-stream";
		const extension = mime.split("/")[1] ?? "bin";
		return {
			name:
				media.filename ??
				(type === "audio" && media.voice ? `Voice note.${extension}` : `WhatsApp ${type}.${extension}`),
			mime,
			...(type === "audio" && media.voice ? { voice: true } : {}),
			load: async () => {
				const auth = { authorization: `Bearer ${config.accessToken}` };
				const found = (await (
					await fetch(`${graph}/${encodeURIComponent(media.id)}`, {
						headers: auth,
						signal: AbortSignal.timeout(15_000),
					})
				).json()) as { url?: string };
				if (!found.url) throw new Error("WhatsApp did not give the file");
				const response = await fetch(found.url, { headers: auth, signal: AbortSignal.timeout(60_000) });
				if (!response.ok) throw new Error(`WhatsApp answered ${response.status}`);
				return new Uint8Array(await response.arrayBuffer());
			},
		};
	};

	return {
		sender,
		notice: async (externalChat: string, text: string) => {
			await send(externalChat, { type: "text", text: { body: text.slice(0, LIMIT) } });
		},
		challenge(query: URLSearchParams): string | undefined {
			return query.get("hub.mode") === "subscribe" && query.get("hub.verify_token") === config.verifyToken
				? (query.get("hub.challenge") ?? undefined)
				: undefined;
		},
		async verify(request: Request): Promise<ChatAppMessage[] | undefined> {
			const raw = await request.text();
			const signature = (request.headers.get("x-hub-signature-256") ?? "").replace(/^sha256=/, "");
			if (!signature || !sameSignature(signature, await hmacHex(config.appSecret, raw))) return undefined;
			const delivery = JSON.parse(raw) as Delivery;
			const messages: ChatAppMessage[] = [];
			for (const entry of delivery.entry ?? [])
				for (const change of entry.changes ?? [])
					for (const message of change.value?.messages ?? []) {
						const media =
							message.type === "audio" ||
							message.type === "image" ||
							message.type === "document" ||
							message.type === "sticker" ||
							message.type === "video"
								? message[message.type]
								: undefined;
						const data = message.interactive?.button_reply?.id ?? message.interactive?.list_reply?.id;
						const tapped = data ? readTap(data) : undefined;
						const text =
							tapped?.text ??
							message.text?.body ??
							media?.caption ??
							(message.location
								? placeText(message.location)
								: (message.contacts ?? [])
										.map((contact) =>
											contactText(contact.name?.formatted_name, [
												...(contact.phones ?? []).map((one) => one.phone),
												...(contact.emails ?? []).map((one) => one.email),
											]),
										)
										.join("\n"));
						if (!text && !media && !tapped) continue;
						const forwarded = message.context?.forwarded || message.context?.frequently_forwarded;
						messages.push({
							channel: "whatsapp",
							externalChat: message.from,
							externalUser: message.from,
							text: forwarded ? "" : text,
							...(tapped ? { tap: tapped.tap } : {}),
							...(forwarded ? { shared: text ? [text] : [] } : {}),
							...(media
								? { attachments: [{ ...mediaFile(message.type, media), ...(forwarded ? { shared: true } : {}) }] }
								: {}),
							messageId: message.id,
							group: false,
							directChat: message.from,
						});
					}
			return messages;
		},
	};
}

export type WhatsApp = ReturnType<typeof whatsapp>;

const BODY_LIMIT = 1_024;

function choiceMessage(body: string, { card, words }: CardChoices): Record<string, unknown> {
	const shown = words.slice(0, 10);
	const interactive =
		shown.length <= 3 && shown.every((choice) => choice.length <= 20)
			? {
					type: "button",
					action: {
						buttons: shown.map((choice, index) => ({
							type: "reply",
							reply: { id: tapData(card, index), title: choice },
						})),
					},
				}
			: {
					type: "list",
					action: {
						button: "Choose",
						sections: [
							{
								rows: shown.map((choice, index) => ({
									id: tapData(card, index),
									title: choice.length <= 24 ? choice : `${choice.slice(0, 23)}…`,
									...(choice.length > 24 ? { description: choice.slice(0, 72) } : {}),
								})),
							},
						],
					},
				};
	return { type: "interactive", interactive: { ...interactive, body: { text: body } } };
}
