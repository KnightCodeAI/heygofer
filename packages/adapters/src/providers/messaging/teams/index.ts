import {
	type ChannelDelivery,
	type ChannelLink,
	type ChannelOutbound,
	type ChannelSender,
	type ChatAppMessage,
	chatAddress,
	type InboundAttachment,
	splitMarkdown,
} from "@heygofer/core/channels";
import type { Database } from "@heygofer/ports";
import { bearerToken, cachedToken, verifyJwt } from "../../../channels/jwt.ts";
import { refused } from "../../../channels/refused.ts";

export interface TeamsConfig {
	appId: string;
	appPassword: string;
	tenantId?: string;
	openIdUrl?: string;
	tokenUrl?: string;
}

const LIMIT = 25_000;

type Activity = {
	type: string;
	id: string;
	text?: string;
	serviceUrl: string;
	from: { id: string; aadObjectId?: string; name?: string };
	recipient: { id: string };
	conversation: { id: string; conversationType?: string; name?: string; tenantId?: string };
	entities?: { type: string; mentioned?: { id: string } }[];
	channelData?: { team?: { name?: string }; channel?: { name?: string } };
	attachments?: {
		contentType: string;
		contentUrl?: string;
		name?: string;
		content?: { downloadUrl?: string; fileType?: string };
	}[];
};

const MIMES: Record<string, string> = {
	pdf: "application/pdf",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	txt: "text/plain",
	csv: "text/csv",
	docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
	mp3: "audio/mpeg",
	m4a: "audio/mp4",
	wav: "audio/wav",
};
const mimeOf = (name: string, type?: string) =>
	MIMES[(type ?? name.split(".").pop() ?? "").toLowerCase()] ?? "application/octet-stream";

type TeamsAddress = { serviceUrl: string; conversationId: string };

export function teams(config: TeamsConfig, database: Database) {
	const openIdUrl = config.openIdUrl ?? "https://login.botframework.com/v1/.well-known/openidconfiguration";
	let openId: Promise<{ issuer: string; jwks_uri: string }> | undefined;
	const discovery = () =>
		(openId ??= fetch(openIdUrl)
			.then((response) => response.json() as Promise<{ issuer: string; jwks_uri: string }>)
			.catch((error: unknown) => {
				openId = undefined;
				throw error;
			}));
	const token = cachedToken(async () => {
		const url =
			config.tokenUrl ?? `https://login.microsoftonline.com/${config.tenantId ?? "botframework.com"}/oauth2/v2.0/token`;
		const response = await fetch(url, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "client_credentials",
				client_id: config.appId,
				client_secret: config.appPassword,
				scope: "https://api.botframework.com/.default",
			}),
		});
		if (!response.ok) throw new Error(`Teams sign-in answered ${response.status}`);
		const body = (await response.json()) as { access_token: string; expires_in: number };
		return { token: body.access_token, expiresIn: body.expires_in };
	});

	const addressOf = async (externalChat: string) => {
		const address = await chatAddress<TeamsAddress>(database, "teams", externalChat);
		if (!address) throw new Error("Teams has not been heard from in this chat yet");
		return address;
	};
	const postTo = async (address: TeamsAddress, body: Record<string, unknown>, signal?: AbortSignal) =>
		fetch(
			`${address.serviceUrl.replace(/\/?$/, "/")}v3/conversations/${encodeURIComponent(address.conversationId)}/activities`,
			{
				method: "POST",
				headers: { authorization: `Bearer ${await token()}`, "content-type": "application/json" },
				body: JSON.stringify({ type: "message", ...body }),
				...(signal ? { signal } : {}),
			},
		);
	const post = async (externalChat: string, body: Record<string, unknown>) =>
		postTo(await addressOf(externalChat), body);

	const sender: ChannelSender = {
		async send(link: ChannelLink, message: ChannelOutbound): Promise<ChannelDelivery> {
			let first: string | undefined;
			try {
				for (const [index, piece] of (message.text.trim() ? splitMarkdown(message.text, LIMIT) : []).entries()) {
					const response = await post(link.externalChat, {
						text: piece,
						textFormat: "markdown",
						...(index === 0 && message.replyTo ? { replyToId: message.replyTo } : {}),
					});
					if (!response.ok) return refused("Teams", response, index > 0);
					first ??= ((await response.json().catch(() => ({}))) as { id?: string }).id;
				}
				for (const image of message.images ?? [])
					await post(link.externalChat, {
						text: image.alt,
						attachments: [
							{
								contentType: "image/png",
								contentUrl: `data:image/png;base64,${Buffer.from(image.png).toString("base64")}`,
								name: image.name,
							},
						],
					}).catch(() => undefined);
				let missed = 0;
				for (const audio of message.audio ?? []) {
					const said = await post(link.externalChat, { text: audio.fallback }).catch(() => undefined);
					if (!said?.ok) missed++;
				}
				if (missed && !message.text.trim() && !message.images?.length)
					return { ok: false, error: "the voice note did not get through", retryable: true };
			} catch (error) {
				return {
					ok: false,
					error: error instanceof Error ? error.message : String(error),
					retryable: true,
					posted: "maybe",
				};
			}
			return { ok: true, ...(first ? { messageId: first } : {}) };
		},
		typing: {
			everyMs: 2_000,
			open: async ({ link }) => {
				const address = await addressOf(link.externalChat);
				return (signal) => postTo(address, { type: "typing" }, signal);
			},
		},
	};

	const filesOf = (activity: Activity): InboundAttachment[] =>
		(activity.attachments ?? []).flatMap((attachment): InboundAttachment[] => {
			const download = attachment.content?.downloadUrl;
			if (attachment.contentType === "application/vnd.microsoft.teams.file.download.info" && download) {
				const name = attachment.name ?? "Teams file";
				return [
					{
						name,
						mime: mimeOf(name, attachment.content?.fileType),
						load: async () => {
							const response = await fetch(download, { signal: AbortSignal.timeout(60_000) });
							if (!response.ok) throw new Error(`Teams answered ${response.status}`);
							return new Uint8Array(await response.arrayBuffer());
						},
					},
				];
			}
			const url = attachment.contentUrl;
			if (!url || !/^(image|audio|video)\//.test(attachment.contentType)) return [];
			const sameService = (() => {
				try {
					return new URL(url).origin === new URL(activity.serviceUrl).origin;
				} catch {
					return false;
				}
			})();
			if (!sameService && !url.startsWith("https://")) return [];
			return [
				{
					name:
						attachment.name ??
						`Teams ${attachment.contentType.split("/")[0]}.${attachment.contentType.split("/")[1] ?? "bin"}`,
					mime: attachment.contentType,
					load: async () => {
						const response = await fetch(url, {
							...(sameService ? { headers: { authorization: `Bearer ${await token()}` } } : {}),
							signal: AbortSignal.timeout(60_000),
						});
						if (!response.ok) throw new Error(`Teams answered ${response.status}`);
						return new Uint8Array(await response.arrayBuffer());
					},
				},
			];
		});

	return {
		sender,
		notice: async (externalChat: string, text: string) => {
			await post(externalChat, { text });
		},
		async verify(request: Request): Promise<ChatAppMessage[] | undefined> {
			const raw = await request.text();
			const activity = JSON.parse(raw || "{}") as Activity;
			const claims = await verifyJwt(bearerToken(request.headers.get("authorization")), {
				jwksUrl: async () => (await discovery()).jwks_uri,
				issuers: [(await discovery()).issuer],
				audiences: [config.appId],
			});
			if (
				!claims ||
				(claims.serviceurl !== undefined &&
					String(claims.serviceurl).replace(/\/$/, "") !== activity.serviceUrl?.replace(/\/$/, ""))
			)
				return undefined;
			const files = filesOf(activity);
			if (activity.type !== "message" || (!activity.text && !files.length)) return [];
			const group =
				activity.conversation.conversationType !== undefined && activity.conversation.conversationType !== "personal";
			const person = `user:${activity.from.aadObjectId ?? activity.from.id}`;
			// A channel thread's replies share the channel's conversation.
			const conversationId = group ? activity.conversation.id.split(";")[0]! : activity.conversation.id;
			const mentioned = (activity.entities ?? []).some(
				(entity) => entity.type === "mention" && entity.mentioned?.id === activity.recipient.id,
			);
			return [
				{
					channel: "teams",
					externalChat: group ? conversationId : person,
					externalUser: person,
					text: (activity.text ?? "")
						.replace(/<at>[^<]*<\/at>/g, "")
						.replace(/<[^>]+>/g, "")
						.trim(),
					...(files.length ? { attachments: files } : {}),
					messageId: activity.id,
					group,
					directChat: person,
					address: { serviceUrl: activity.serviceUrl, conversationId },
					...(group
						? {
								mentioned,
								...(activity.conversation.name || activity.channelData?.channel?.name
									? { title: activity.conversation.name ?? activity.channelData!.channel!.name! }
									: {}),
							}
						: {}),
				},
			];
		},
	};
}

export type Teams = ReturnType<typeof teams>;
