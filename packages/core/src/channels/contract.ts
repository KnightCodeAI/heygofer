export type ChannelId =
	"telegram" | "slack" | "email" | "api" | "discord" | "whatsapp" | "teams" | "googlechat" | "imessage";

export interface InboundMessage {
	channel: ChannelId;
	externalChat: string;
	externalUser: string;
	fromBot?: boolean;
	text: string;
	shared?: string[];
	forwarded?: boolean;
	messageId?: string;
	references?: string[];
	subject?: string;
	mentioned?: boolean;
	title?: string;
	movedTo?: string;
	attachments?: InboundAttachment[];
	acknowledged?(): boolean;
	tap?: CardTap | "bare";
}

export interface CardTap {
	card: string;
	choice: number;
}

export interface InboundAttachment {
	name: string;
	mime: string;
	size?: number;
	voice?: boolean;
	shared?: boolean;
	find?(accountId: string): Promise<InboundAttachment | undefined>;
	load(accountId: string): Promise<Uint8Array>;
}

export class FileWithheld extends Error {}

export interface ChannelLink {
	channel: ChannelId;
	externalChat: string;
	accountId: string;
	botId: string;
	mode: "direct" | "mentions" | "listen";
	routed?: boolean;
}

export interface AskedChat extends ChannelLink {
	called?: string;
	marks?: string[];
}

export interface StoredLink extends Omit<ChannelLink, "botId" | "routed"> {
	botId?: string;
	lastBotId?: string;
	lastRoutedAt?: number;
}

export interface OutboundImage {
	name: string;
	png: Uint8Array;
	alt: string;
	fallback: string;
}

export interface OutboundAudio {
	name: string;
	mime: string;
	bytes: Uint8Array;
	fallback: string;
}

export interface CardChoices {
	card: string;
	words: readonly string[];
}

export interface ChannelOutbound {
	text: string;
	images?: OutboundImage[];
	audio?: OutboundAudio[];
	replyTo?: string;
	references?: string[];
	subject?: string;
	purpose?: "reply" | "progress" | "waiting" | "refused";
	speaker?: string;
	choices?: CardChoices;
}

export type ChannelDelivery =
	| { ok: true; messageId?: string }
	| { ok: false; error: string; retryable: boolean; posted?: "partly" | "maybe"; waitMs?: number };

export interface ChannelSender {
	send(link: ChannelLink, message: ChannelOutbound): Promise<ChannelDelivery>;
	react?(link: ChannelLink, messageId: string, emoji: string): Promise<boolean>;
	typing?: { everyMs: number; open(chat: AnsweringChat): Promise<(signal: AbortSignal) => Promise<unknown>> };
}

export interface AnsweringChat {
	link: ChannelLink;
	messageId?: string;
}

export const isOwnersChat = (link: Pick<ChannelLink, "channel" | "mode">) =>
	link.mode === "direct" && link.channel !== "email" && link.channel !== "api";

export const DRAWS_BUTTONS: readonly ChannelId[] = ["telegram", "slack", "whatsapp"];

export type ChannelSenders = Record<ChannelId, ChannelSender>;

export const notSetUp = (error: string): ChannelSender => ({
	send: async () => ({ ok: false, error, retryable: false }),
});
