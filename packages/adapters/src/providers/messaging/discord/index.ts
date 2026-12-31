import {
	type ChannelDelivery,
	type ChannelLink,
	type ChannelOutbound,
	type ChannelSender,
	type ChatAppMessage,
	chatAddress,
	type InboundAttachment,
	pollText,
	splitMarkdown,
	stickerText,
} from "@heygofer/core/channels";
import type { Database } from "@heygofer/ports";
import WebSocket from "ws";
import { refused } from "../../../channels/refused.ts";

export interface DiscordConfig {
	token: string;
	apiUrl?: string;
	gatewayUrl?: string;
}

const LIMIT = 2_000;
const GatewayIntent = { Guilds: 1 << 0, GuildMessages: 1 << 9, DirectMessages: 1 << 12, MessageContent: 1 << 15 };
const INTENTS =
	GatewayIntent.Guilds | GatewayIntent.GuildMessages | GatewayIntent.DirectMessages | GatewayIntent.MessageContent;
const IS_VOICE_MESSAGE = 1 << 13;
const FATAL_CLOSE_CODES = new Set([4004, 4014]);

type DiscordMessage = {
	id: string;
	channel_id: string;
	guild_id?: string;
	author: { id: string; bot?: boolean; username?: string };
	webhook_id?: string;
	content: string;
	sticker_items?: { name: string }[];
	poll?: { question?: { text?: string }; answers?: { poll_media?: { text?: string } }[] };
	message_snapshots?: { message?: DiscordContent }[];
	mentions?: { id: string }[];
	referenced_message?: { author?: { id: string } } | null;
} & Pick<DiscordContent, "attachments" | "flags">;

type DiscordContent = {
	content?: string;
	attachments?: { filename: string; url: string; size?: number; content_type?: string }[];
	flags?: number;
};

function described(message: DiscordMessage): string {
	const { poll } = message;
	if (poll)
		return pollText(
			poll.question?.text,
			(poll.answers ?? []).map((answer) => answer.poll_media?.text),
		);
	return (message.sticker_items ?? []).map((sticker) => stickerText(sticker.name)).join("\n");
}

function discordFiles(message: DiscordContent, apiOrigin?: string): InboundAttachment[] {
	const voice = ((message.flags ?? 0) & IS_VOICE_MESSAGE) !== 0;
	return (message.attachments ?? [])
		.filter(
			(file) =>
				/^https:\/\/(?:cdn|media)\.discordapp\.(?:com|net)\//.test(file.url) ||
				(apiOrigin !== undefined && file.url.startsWith(`${apiOrigin}/`)),
		)
		.map((file) => ({
			name: file.filename,
			mime: file.content_type ?? "application/octet-stream",
			...(file.size ? { size: file.size } : {}),
			...(voice && (file.content_type ?? "").startsWith("audio/") ? { voice: true } : {}),
			load: async () => {
				const response = await fetch(file.url, { signal: AbortSignal.timeout(60_000) });
				if (!response.ok) throw new Error(`Discord answered ${response.status}`);
				return new Uint8Array(await response.arrayBuffer());
			},
		}));
}

export function discord(config: DiscordConfig, database: Database) {
	const api = config.apiUrl ?? "https://discord.com/api/v10";
	const headers = { authorization: `Bot ${config.token}`, "content-type": "application/json" };
	let self: string | undefined;

	const channelOf = async (externalChat: string): Promise<string> => {
		if (!externalChat.startsWith("dm:")) return externalChat;
		const kept = await chatAddress<{ channelId?: string }>(database, "discord", externalChat);
		if (kept?.channelId) return kept.channelId;
		const opened = await fetch(`${api}/users/@me/channels`, {
			method: "POST",
			headers,
			body: JSON.stringify({ recipient_id: externalChat.slice(3) }),
		});
		if (!opened.ok) throw new Error(`Discord answered ${opened.status} opening a DM`);
		return ((await opened.json()) as { id: string }).id;
	};

	const post = async (channel: string, body: Record<string, unknown>) =>
		fetch(`${api}/channels/${channel}/messages`, { method: "POST", headers, body: JSON.stringify(body) });

	const sender: ChannelSender = {
		async send(link: ChannelLink, message: ChannelOutbound): Promise<ChannelDelivery> {
			let channel: string;
			try {
				channel = await channelOf(link.externalChat);
			} catch (error) {
				return { ok: false, error: String(error), retryable: true };
			}
			let first: string | undefined;
			for (const [index, piece] of (message.text.trim() ? splitMarkdown(message.text, LIMIT) : []).entries()) {
				const response = await post(channel, {
					content: piece,
					allowed_mentions: { parse: [] },
					...(index === 0 && message.replyTo
						? { message_reference: { message_id: message.replyTo, fail_if_not_exists: false } }
						: {}),
				});
				if (!response.ok) return refused("Discord", response, index > 0);
				first ??= ((await response.json()) as { id?: string }).id;
			}
			for (const image of message.images ?? []) {
				const form = new FormData();
				form.set(
					"payload_json",
					JSON.stringify({ content: image.alt.slice(0, LIMIT), allowed_mentions: { parse: [] } }),
				);
				form.set("files[0]", new Blob([image.png as BlobPart], { type: "image/png" }), image.name);
				const sent = await fetch(`${api}/channels/${channel}/messages`, {
					method: "POST",
					headers: { authorization: headers.authorization },
					body: form,
				}).catch(() => undefined);
				if (!sent?.ok)
					await post(channel, { content: image.fallback.slice(0, LIMIT), allowed_mentions: { parse: [] } }).catch(
						() => undefined,
					);
			}
			let missed = 0;
			for (const audio of message.audio ?? []) {
				const form = new FormData();
				form.set("payload_json", JSON.stringify({ allowed_mentions: { parse: [] } }));
				form.set("files[0]", new Blob([audio.bytes as BlobPart], { type: audio.mime }), audio.name);
				const sent = await fetch(`${api}/channels/${channel}/messages`, {
					method: "POST",
					headers: { authorization: headers.authorization },
					body: form,
				}).catch(() => undefined);
				if (sent?.ok) continue;
				const said = await post(channel, {
					content: audio.fallback.slice(0, LIMIT),
					allowed_mentions: { parse: [] },
				}).catch(() => undefined);
				if (!said?.ok) missed++;
			}
			if (missed && !message.text.trim() && !message.images?.length)
				return { ok: false, error: "the voice note did not get through", retryable: true };
			return { ok: true, ...(first ? { messageId: first } : {}) };
		},
		typing: {
			everyMs: 8_000,
			open: async ({ link }) => {
				const channel = await channelOf(link.externalChat);
				return (signal) =>
					fetch(`${api}/channels/${channel}/typing`, {
						method: "POST",
						headers: { authorization: headers.authorization },
						signal,
					});
			},
		},
	};

	const inbound = (message: DiscordMessage): ChatAppMessage | undefined => {
		const forwards = (message.message_snapshots ?? []).flatMap((snapshot) => snapshot.message ?? []);
		const origin = config.apiUrl ? new URL(config.apiUrl).origin : undefined;
		const files = [
			...discordFiles(message, origin),
			...forwards.flatMap((one) => discordFiles(one, origin)).map((file) => ({ ...file, shared: true })),
		];
		const shared = forwards.flatMap((one) => (one.content?.trim() ? [one.content] : []));
		const said = message.content || described(message);
		if ((!said && !files.length && !shared.length) || message.author.id === self) return undefined;
		const group = Boolean(message.guild_id);
		const mentioned =
			(message.mentions ?? []).some((user) => user.id === self) || message.referenced_message?.author?.id === self;
		const fromBot = message.author.bot === true || message.webhook_id !== undefined;
		if (fromBot && !mentioned) return undefined;
		const dm = `dm:${message.author.id}`;
		return {
			channel: "discord",
			externalChat: group ? message.channel_id : dm,
			externalUser: message.author.id,
			...(fromBot ? { fromBot } : {}),
			text: self ? said.replaceAll(`<@${self}>`, "").replaceAll(`<@!${self}>`, "").trim() : said,
			...(forwards.length ? { shared } : {}),
			messageId: message.id,
			...(files.length ? { attachments: files } : {}),
			group,
			directChat: dm,
			...(group ? { mentioned } : { address: { channelId: message.channel_id } }),
		};
	};

	const listen = (deliver: (message: ChatAppMessage) => Promise<void>) => {
		let socket: WebSocket | undefined;
		let heartbeat: NodeJS.Timeout | undefined;
		let sequence: number | null = null;
		let session: { id: string; resume: string } | undefined;
		let stopped = false;
		let acked = true;
		const connect = async () => {
			if (stopped) return;
			const url =
				session?.resume ??
				config.gatewayUrl ??
				(
					(await (
						await fetch(`${api}/gateway/bot`, { headers }).catch(() => undefined)
					)
						?.json()
						.catch(() => undefined)) as { url?: string } | undefined
				)?.url ??
				"wss://gateway.discord.gg";
			socket = new WebSocket(`${url}/?v=10&encoding=json`);
			socket.on("message", (raw) => {
				const payload = JSON.parse(String(raw)) as { op: number; d: unknown; s: number | null; t: string | null };
				if (payload.s !== null) sequence = payload.s;
				if (payload.op === 10) {
					const every = (payload.d as { heartbeat_interval: number }).heartbeat_interval;
					clearInterval(heartbeat);
					acked = true;
					heartbeat = setInterval(() => {
						if (!acked) return socket?.terminate();
						acked = false;
						socket?.send(JSON.stringify({ op: 1, d: sequence }));
					}, every);
					socket?.send(
						JSON.stringify(
							session
								? { op: 6, d: { token: config.token, session_id: session.id, seq: sequence } }
								: {
										op: 2,
										d: {
											token: config.token,
											intents: INTENTS,
											properties: { os: "linux", browser: "heygofer", device: "heygofer" },
										},
									},
						),
					);
				} else if (payload.op === 11) acked = true;
				else if (payload.op === 1) socket?.send(JSON.stringify({ op: 1, d: sequence }));
				else if (payload.op === 7) socket?.close(4000);
				else if (payload.op === 9) {
					if (!payload.d) session = undefined;
					socket?.close(4000);
				} else if (payload.op === 0 && payload.t === "READY") {
					const ready = payload.d as { session_id: string; resume_gateway_url: string; user: { id: string } };
					self = ready.user.id;
					session = { id: ready.session_id, resume: ready.resume_gateway_url };
				} else if (payload.op === 0 && payload.t === "MESSAGE_CREATE") {
					const message = inbound(payload.d as DiscordMessage);
					if (message) void deliver(message).catch((error: unknown) => console.error("discord: message", error));
				}
			});
			socket.on("close", (code) => {
				clearInterval(heartbeat);
				if (FATAL_CLOSE_CODES.has(code)) {
					console.error(
						`discord: the gateway refused the app (${code}); check the token and the Message Content intent`,
					);
					return;
				}
				if (!stopped) setTimeout(() => void connect(), 2_000);
			});
			socket.on("error", (error) => console.error("discord: gateway", error.message));
		};
		void connect();
		return () => {
			stopped = true;
			clearInterval(heartbeat);
			socket?.close(1000);
		};
	};

	return {
		sender,
		notice: async (externalChat: string, text: string) => {
			await post(await channelOf(externalChat), { content: text.slice(0, LIMIT), allowed_mentions: { parse: [] } });
		},
		listen,
		inbound,
	};
}

export type Discord = ReturnType<typeof discord>;
