import { randomToken, sha256 } from "@heygofer/core/auth";
import {
	type ChannelDelivery,
	bareEmoji,
	type ChannelLink,
	type ChannelOutbound,
	type ChannelSender,
	type ChatAppMessage,
	type InboundAttachment,
	splitMarkdown,
	toPlainText,
} from "@heygofer/core/channels";
import type { CredentialStore } from "@knightcode/ai";
import { compile, obj, opt, str, type Static, union } from "@knightcode/schema";
import { PHOTON_CHAT, photon, photonInbound, photonSigned } from "./photon.ts";
import { refused } from "../../../channels/refused.ts";

export interface IMessageServer {
	url: string;
	password: string;
	hookHash: string;
}

const STORED = union([
	obj({ url: str(), password: str(), hookHash: str() }),
	obj({
		photon: obj({ projectId: str(), apiKey: str(), signingSecret: str(), agentId: opt(str()) }),
		hookHash: str(),
	}),
]);
type Stored = Static<typeof STORED>;
const storedCheck = compile(STORED);

const parseStored = (key: string): Stored | undefined => {
	let value: unknown;
	try {
		value = JSON.parse(key);
	} catch {
		return undefined;
	}
	return storedCheck.check(value) ? value : undefined;
};

const LIMIT = 10_000;
const GROUP_CHAT_STYLE = 43;
const TAPBACKS: Record<string, string> = {
	"❤": "love",
	"👍": "like",
	"👎": "dislike",
	"😂": "laugh",
	"🤣": "laugh",
	"‼": "emphasize",
	"❗": "emphasize",
	"❓": "question",
};
const KEY = "imessage";

type BlueBubblesEvent = {
	type?: string;
	data?: {
		guid?: string;
		text?: string;
		isFromMe?: boolean;
		handle?: { address?: string } | null;
		chats?: { guid: string; displayName?: string; style?: number }[];
		attachments?: { guid: string; transferName?: string; mimeType?: string | null; totalBytes?: number }[];
		isAudioMessage?: boolean;
	};
};

const endpoint = (server: { url: string; password: string }, path: string) => {
	const url = new URL(`${server.url.replace(/\/$/, "")}/api/v1/${path}`);
	url.searchParams.set("password", server.password);
	return url.href;
};

export function imessage(edges: {
	credentials(accountId: string): CredentialStore;
	appOrigin: string;
	fetch?: typeof fetch;
	photonApi?: string;
}) {
	const call = edges.fetch ?? fetch;
	const photonApi = photon(call, edges.photonApi);
	const storedOf = async (accountId: string): Promise<Stored | undefined> => {
		const stored = await edges.credentials(accountId).read(KEY);
		return stored?.type === "api_key" && stored.key ? parseStored(stored.key) : undefined;
	};
	const serverOf = async (accountId: string) => {
		const stored = await storedOf(accountId);
		return stored && "url" in stored ? stored : undefined;
	};
	const projectOf = async (accountId: string) => {
		const stored = await storedOf(accountId);
		if (!stored || !("photon" in stored)) throw new Error("iMessage through Photon is not set up");
		return stored.photon;
	};
	const keep = (accountId: string, stored: Stored) =>
		edges.credentials(accountId).modify(KEY, async () => ({ type: "api_key", key: JSON.stringify(stored) }));

	const sendText = async (accountId: string, chatGuid: string, text: string) => {
		if (chatGuid.startsWith(PHOTON_CHAT))
			return photonApi.send(await projectOf(accountId), chatGuid.slice(PHOTON_CHAT.length), {
				type: "text",
				format: "plain",
				text,
			});
		const server = await serverOf(accountId);
		if (!server) throw new Error("iMessage is not set up");
		return call(endpoint(server, "message/text"), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ chatGuid, tempGuid: `kc-${crypto.randomUUID()}`, message: text, method: "apple-script" }),
		});
	};
	const guidOf = (externalChat: string) => externalChat.slice(externalChat.indexOf("/") + 1);

	const react = async (link: ChannelLink, messageId: string, emoji: string) => {
		const chat = guidOf(link.externalChat);
		if (chat.startsWith(PHOTON_CHAT)) {
			const response = await projectOf(link.accountId)
				.then((project) =>
					photonApi.send(
						project,
						chat.slice(PHOTON_CHAT.length),
						{ type: "reaction", reaction: emoji, kind: "emoji" },
						messageId,
					),
				)
				.catch(() => undefined);
			return Boolean(response?.ok);
		}
		const reaction = TAPBACKS[bareEmoji(emoji)];
		const server = await serverOf(link.accountId);
		if (!reaction || !server) return false;
		const response = await call(endpoint(server, "message/react"), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ chatGuid: guidOf(link.externalChat), selectedMessageGuid: messageId, reaction }),
		}).catch(() => undefined);
		return Boolean(response?.ok);
	};

	const sender: ChannelSender = {
		react,
		async send(link: ChannelLink, message: ChannelOutbound): Promise<ChannelDelivery> {
			try {
				for (const [index, piece] of (message.text.trim() ? splitMarkdown(message.text, LIMIT) : []).entries()) {
					const response = await sendText(link.accountId, guidOf(link.externalChat), toPlainText(piece));
					if (!response.ok) return refused("The iMessage server", response, index > 0);
				}
				for (const image of message.images ?? [])
					await sendText(link.accountId, guidOf(link.externalChat), image.fallback).catch(() => undefined);
				let missed = 0;
				for (const audio of message.audio ?? []) {
					const said = await sendText(link.accountId, guidOf(link.externalChat), audio.fallback).catch(() => undefined);
					if (!said?.ok) missed++;
				}
				if (missed && !message.text.trim() && !message.images?.length)
					return { ok: false, error: "the voice note did not get through", retryable: true };
				return { ok: true };
			} catch (error) {
				return {
					ok: false,
					error: error instanceof Error ? error.message : String(error),
					retryable: true,
					posted: "maybe",
				};
			}
		},
	};

	return {
		sender,
		notice: async (externalChat: string, text: string) => {
			const accountId = externalChat.slice(0, externalChat.indexOf("/"));
			await sendText(accountId, guidOf(externalChat), text);
		},
		async connect(
			accountId: string,
			input: { url: string; password: string } | { photonProjectId: string; photonApiKey: string },
		): Promise<{ webhookUrl: string }> {
			if ("photonProjectId" in input) {
				const secret = randomToken(24);
				const webhookUrl = `${edges.appOrigin}/hooks/imessage/${accountId}/${secret}`;
				const project = { projectId: input.photonProjectId.trim(), apiKey: input.photonApiKey.trim() };
				const signingSecret = await photonApi.addWebhook(project, webhookUrl);
				await keep(accountId, { photon: { ...project, signingSecret }, hookHash: await sha256(secret) });
				return { webhookUrl };
			}
			const url = new URL(input.url.trim());
			if (url.protocol !== "https:" && url.protocol !== "http:")
				throw new Error("Give the server's address, such as https://your-mac.example.com.");
			const server = { url: url.href.replace(/\/$/, ""), password: input.password };
			const ping = await call(endpoint(server, "ping"), { signal: AbortSignal.timeout(15_000) }).catch(() => undefined);
			if (!ping?.ok)
				throw new Error(
					ping?.status === 401 ? "The server refused that password." : "The server did not answer at that address.",
				);
			const secret = randomToken(24);
			const webhookUrl = `${edges.appOrigin}/hooks/imessage/${accountId}/${secret}`;
			const registered = await call(endpoint(server, "webhook"), {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ url: webhookUrl, events: ["new-message"] }),
			}).catch(() => undefined);
			if (!registered?.ok)
				throw new Error("The server would not take the webhook. Add it in BlueBubbles' settings by hand.");
			await keep(accountId, { ...server, hookHash: await sha256(secret) });
			return { webhookUrl };
		},
		disconnect: (accountId: string) => edges.credentials(accountId).delete(KEY),
		status: async (accountId: string) => {
			const stored = await storedOf(accountId);
			if (!stored) return undefined;
			return "url" in stored
				? { via: "bluebubbles" as const, url: stored.url }
				: { via: "photon" as const, url: stored.photon.projectId };
		},
		async verify(accountId: string, secret: string, request: Request): Promise<ChatAppMessage[] | undefined> {
			const stored = await storedOf(accountId).catch(() => undefined);
			if (!stored || stored.hookHash !== (await sha256(secret))) return undefined;
			if ("photon" in stored) {
				const body = await request.text();
				if (!(await photonSigned(stored.photon.signingSecret, request.headers, body))) return undefined;
				const { photon: project } = stored;
				const inbound = await photonInbound(accountId, body, (content) => photonApi.attachment(project, content));
				if (inbound.agentId && inbound.agentId !== stored.photon.agentId)
					await keep(accountId, { ...stored, photon: { ...stored.photon, agentId: inbound.agentId } });
				return inbound.messages;
			}
			const server = stored;
			const event = (await request.json().catch(() => ({}))) as BlueBubblesEvent;
			const data = event.data;
			const files = (data?.attachments ?? []).map((attachment): InboundAttachment => ({
				name: attachment.transferName ?? "iMessage file",
				mime: attachment.mimeType ?? "application/octet-stream",
				...(attachment.totalBytes ? { size: attachment.totalBytes } : {}),
				...(data?.isAudioMessage || /^Audio Message/i.test(attachment.transferName ?? "") ? { voice: true } : {}),
				load: async () => {
					const response = await call(endpoint(server, `attachment/${encodeURIComponent(attachment.guid)}/download`), {
						signal: AbortSignal.timeout(60_000),
					});
					if (!response.ok) throw new Error(`The iMessage server answered ${response.status}`);
					return new Uint8Array(await response.arrayBuffer());
				},
			}));
			const text = data?.text?.replace(/\ufffc/g, "").trim() ?? "";
			if (event.type !== "new-message" || (!text && !files.length) || data?.isFromMe || !data?.handle?.address)
				return [];
			const chat = data.chats?.[0];
			if (!chat) return [];
			const group = chat.style === GROUP_CHAT_STYLE;
			const service = chat.guid.split(";")[0] ?? "iMessage";
			return [
				{
					channel: "imessage",
					externalChat: `${accountId}/${chat.guid}`,
					externalUser: data.handle.address,
					text,
					...(files.length ? { attachments: files } : {}),
					...(data.guid ? { messageId: data.guid } : {}),
					group,
					directChat: `${accountId}/${service};-;${data.handle.address}`,
					...(group ? { mentioned: text.includes("@"), ...(chat.displayName ? { title: chat.displayName } : {}) } : {}),
				},
			];
		},
	};
}

export type IMessage = ReturnType<typeof imessage>;
