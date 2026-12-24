import { sameSignature } from "@heygofer/core/auth";
import { type ChatAppMessage, type InboundAttachment, pollText } from "@heygofer/core/channels";

export const PHOTON_API = "https://api.photon.codes/v1";
export const PHOTON_CHAT = "photon:";
const VERSION = "2026-07-01";
const UPLOAD_WAIT_MS = 60_000;

export interface PhotonProject {
	projectId: string;
	apiKey: string;
	signingSecret: string;
	agentId?: string;
}

type PhotonEvent = {
	type?: string;
	data?: PhotonMessage & { object?: PhotonMessage };
};

type PhotonContent = {
	type?: string;
	format?: string;
	text?: string;
	attachmentId?: string;
	question?: string;
	options?: { text?: string }[];
	fallbackText?: string;
	layout?: { title?: string };
	url?: string;
	parts?: PhotonContent[];
};

type PhotonMessage = {
	id?: string;
	space?: { id?: string; kind?: string; name?: string | null };
	sentBy?: { handle?: string; kind?: string };
	receivedBy?: { id?: string };
	content?: PhotonContent;
};

const UNNAMED: Record<string, string> = { voice: "Voice note", sticker: "iMessage sticker" };
const XML_MARKS: Record<string, string> = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" };

const unescaped = (whole: string, mark?: string, decimal?: string, hex?: string): string => {
	if (mark) return XML_MARKS[mark.toLowerCase()]!;
	const code = decimal ? Number(decimal) : parseInt(hex!, 16);
	return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
};

const wordsOf = (content: PhotonContent): string => {
	if (content.type === "poll")
		return pollText(
			content.question,
			(content.options ?? []).map((option) => option.text),
		);
	if (content.type === "app")
		return [content.fallbackText ?? content.layout?.title, content.url].filter(Boolean).join(" ");
	if (content.type !== "text") return "";
	const text = content.text ?? "";
	return content.format === "xml"
		? text.replace(/<[^>]*>/g, "").replace(/&(?:(lt|gt|quot|apos|amp)|#(\d{1,7})|#x([\da-f]{1,6}));/gi, unescaped)
		: text;
};

export function photon(call: typeof fetch, base = PHOTON_API) {
	const request = (project: Pick<PhotonProject, "projectId" | "apiKey">, path: string, body: unknown) =>
		call(`${base}/projects/${encodeURIComponent(project.projectId)}${path}`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${project.apiKey}`,
				"content-type": "application/json",
				"photon-version": VERSION,
			},
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(15_000),
		});
	const read = async (project: PhotonProject, path: string, tryMs: number): Promise<Response> => {
		const until = Date.now() + UPLOAD_WAIT_MS;
		for (;;) {
			const response = await call(`${base}/projects/${encodeURIComponent(project.projectId)}${path}`, {
				headers: { authorization: `Bearer ${project.apiKey}`, "photon-version": VERSION },
				signal: AbortSignal.timeout(tryMs),
			});
			const wait = Number(response.headers.get("retry-after")) * 1000;
			if (response.ok || !(wait > 0) || Date.now() + wait > until) return response;
			await response.body?.cancel();
			await new Promise((resolve) => setTimeout(resolve, wait));
		}
	};
	return {
		async attachment(project: PhotonProject, content: PhotonContent): Promise<InboundAttachment> {
			const path = `/attachments/${encodeURIComponent(content.attachmentId!)}`;
			const about = (await read(project, path, 20_000)
				.then((response) =>
					response.ok ? response.json() : Promise.reject(new Error(`Photon answered ${response.status}`)),
				)
				.catch((error: unknown) => {
					console.error("imessage: Photon did not describe a file", error);
					return undefined;
				})) as { filename?: string; contentType?: string; sizeBytes?: number } | undefined;
			const mime = about?.contentType ?? "application/octet-stream";
			const ending = about?.contentType?.split("/")[1]?.replace(/^x-/, "");
			const unnamed = `${UNNAMED[content.type!] ?? "iMessage file"}${ending ? `.${ending}` : ""}`;
			return {
				name: about?.filename ?? unnamed,
				mime,
				...(about?.sizeBytes ? { size: about.sizeBytes } : {}),
				...(content.type === "voice" ? { voice: true } : {}),
				load: async () => {
					const response = await read(project, `${path}/content`, 60_000);
					if (!response.ok) throw new Error(`Photon answered ${response.status}`);
					return new Uint8Array(await response.arrayBuffer());
				},
			};
		},
		async addWebhook(project: Pick<PhotonProject, "projectId" | "apiKey">, url: string): Promise<string> {
			const response = await request(project, "/webhooks/destinations", {
				apiVersion: VERSION,
				enabledEvents: ["message.received"],
				name: "HeyGofer",
				url,
			}).catch(() => undefined);
			if (response?.status === 401 || response?.status === 403)
				throw new Error("Photon refused that project ID and key.");
			const body = (await response?.json().catch(() => ({}))) as { signingSecret?: string } | undefined;
			if (!response?.ok || !body?.signingSecret)
				throw new Error(`Photon would not add the webhook${response ? ` (${response.status})` : ""}.`);
			return body.signingSecret;
		},
		send(project: PhotonProject, spaceId: string, content: Record<string, unknown>, parentMessageId?: string) {
			if (!project.agentId) throw new Error("Text your Photon number once first, so HeyGofer learns its line.");
			return request(project, "/messages", {
				spaceId,
				senderId: project.agentId,
				content,
				...(parentMessageId ? { parentMessageId } : {}),
			});
		},
	};
}

export async function photonSigned(secret: string, headers: Headers, body: string, now = Date.now()): Promise<boolean> {
	const id = headers.get("webhook-id");
	const timestamp = headers.get("webhook-timestamp");
	const signatures = headers.get("webhook-signature");
	if (!id || !timestamp || !signatures || Math.abs(now / 1000 - Number(timestamp)) > 300) return false;
	const key = await crypto.subtle.importKey(
		"raw",
		Uint8Array.from(atob(secret.replace(/^whsec_/, "")), (char) => char.charCodeAt(0)),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const signed = new Uint8Array(
		await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${timestamp}.${body}`)),
	);
	const expected = btoa(String.fromCharCode(...signed));
	return signatures.split(" ").some((one) => {
		const [version, signature] = one.split(",");
		return version === "v1" && signature !== undefined && sameSignature(signature, expected);
	});
}

export async function photonInbound(
	accountId: string,
	body: string,
	fileOf: (content: PhotonContent) => Promise<InboundAttachment>,
): Promise<{ messages: ChatAppMessage[]; agentId?: string }> {
	let event: PhotonEvent;
	try {
		event = JSON.parse(body) as PhotonEvent;
	} catch {
		return { messages: [] };
	}
	const message = event.data?.object ?? event.data;
	const content = message?.content;
	const parts = content?.type === "group" ? (content.parts ?? []) : content ? [content] : [];
	const text = parts
		.map((part) => wordsOf(part).trim())
		.filter(Boolean)
		.join("\n");
	const sentFiles = parts.filter((part) => part.attachmentId && /^(attachment|voice|sticker)$/.test(part.type ?? ""));
	const handle = message?.sentBy?.handle;
	if (
		event.type !== "message.received" ||
		(!text && !sentFiles.length) ||
		message?.sentBy?.kind === "agent" ||
		!handle ||
		!message.space?.id
	)
		return { messages: [] };
	const chat = `${accountId}/${PHOTON_CHAT}${message.space.id}`;
	const files = await Promise.all(sentFiles.map(fileOf));
	const group = message.space.kind !== "direct";
	return {
		messages: [
			{
				channel: "imessage",
				externalChat: chat,
				externalUser: handle,
				text,
				...(files.length ? { attachments: files } : {}),
				...(message.id ? { messageId: message.id } : {}),
				group,
				directChat: group ? `${accountId}/${PHOTON_CHAT}with:${handle}` : chat,
				...(group
					? { mentioned: /(^|\s)@\S/.test(text), ...(message.space.name ? { title: message.space.name } : {}) }
					: {}),
			},
		],
		...(message.receivedBy?.id ? { agentId: message.receivedBy.id } : {}),
	};
}
