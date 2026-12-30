import { jsonbText } from "@heygofer/protocol";
import type { Database, Sql } from "@heygofer/ports";
import { markOnboarding } from "../account/account.ts";
import { sha256 } from "../auth/util.ts";
import type { ChannelId, InboundMessage } from "./contract.ts";
import { consumeLinkCode, linkFor, ROOM_TAKEN } from "./linking.ts";
import { setChannelTitle } from "./settings.ts";
import { type ChannelRouting, linkedText, namedInRoom } from "./inbound.ts";
import { routeChat } from "./router.ts";

export const CHAT_APPS = {
	discord: "Discord",
	whatsapp: "WhatsApp",
	teams: "Microsoft Teams",
	googlechat: "Google Chat",
	imessage: "iMessage",
} as const;
export type ChatAppId = keyof typeof CHAT_APPS;

export const isChatApp = (channel: string): channel is ChatAppId => channel in CHAT_APPS;

export const CHAT_APP_HOW: Record<ChatAppId, string> = {
	discord:
		"Send it in a direct message to the HeyGofer app on Discord, or mention the app with it in a server channel.",
	whatsapp: "Send it on WhatsApp to the HeyGofer number.",
	teams: "Send it to the HeyGofer app in Microsoft Teams, or mention the app with it in a team channel or group chat.",
	googlechat: "Send it to the HeyGofer app in Google Chat, or mention the app with it in a space.",
	imessage:
		"Send it by iMessage to your line: the number Photon gave you, or the Apple ID your Mac's BlueBubbles server is signed in with.",
};

export type ChatAppRouting = Pick<ChannelRouting, "database" | "toBot" | "judge"> & {
	notice(channel: ChatAppId, externalChat: string, text: string): Promise<void>;
};

export interface ChatAppMessage extends InboundMessage {
	channel: ChatAppId;
	group: boolean;
	directChat: string;
	address?: Record<string, unknown>;
}

export async function chatAppMessages(
	routing: ChatAppRouting,
	messages: ChatAppMessage[],
	accountId?: string,
): Promise<void> {
	const { database } = routing;
	for (const message of messages) {
		if (message.address) await saveChatAddress(database, message.channel, message.externalChat, message.address);
		const code = message.text.replace(/<@!?\d+>|@\S+/g, "").trim();
		const linked = await database.system("chat app: link code", async (sql) => {
			if (accountId && !(await codeOfAccount(sql, code, accountId))) return undefined;
			return consumeLinkCode(sql, {
				channel: message.channel,
				code,
				externalChat: message.externalChat,
				group: message.group,
			});
		});
		if (linked === "taken") {
			await routing
				.notice(message.channel, message.externalChat, ROOM_TAKEN)
				.catch((error: unknown) => console.error(`${message.channel}: notice`, error));
			continue;
		}
		const found = linked
			? undefined
			: await database.system("chat app: route", (sql) => linkFor(sql, message.channel, message.externalChat));
		const stored = found && (!accountId || found.accountId === accountId) ? found : undefined;
		if (stored) {
			if (message.group && !(await namedInRoom(database, stored, message))) continue;
			const outside =
				message.group &&
				(await database.system("chat app: sender", (sql) => linkFor(sql, message.channel, message.directChat)))
					?.accountId !== stored.accountId;
			const link = await routeChat(database, routing.judge, stored, message.text, outside);
			if (!link) {
				if (message.fromBot) continue;
				await routing
					.notice(message.channel, message.externalChat, "Make a bot in HeyGofer first.")
					.catch((error: unknown) => console.error(`${message.channel}: notice`, error));
				continue;
			}
			await routing.toBot(link, message, { outside });
			continue;
		}
		if (!linked && message.group && (message.fromBot || message.mentioned === false)) continue;
		if (linked)
			await database.account(linked.accountId, async (sql) => {
				await markOnboarding(sql, linked.accountId, "chat-app");
				if (message.title)
					await setChannelTitle(sql, linked.accountId, `${message.channel}:${message.externalChat}`, message.title);
			});
		await routing
			.notice(
				message.channel,
				message.externalChat,
				!linked ? `Send the link code shown in HeyGofer, Settings, Chat apps.` : linkedText(linked),
			)
			.catch((error: unknown) => console.error(`${message.channel}: notice`, error));
	}
}

async function codeOfAccount(sql: Sql, code: string, accountId: string): Promise<boolean> {
	const { rows } = await sql.query("SELECT 1 FROM link_codes WHERE code_hash = $1 AND account_id = $2", [
		await sha256(code.trim().toUpperCase()),
		accountId,
	]);
	return rows.length > 0;
}

export async function saveChatAddress(
	database: Database,
	channel: ChannelId,
	externalChat: string,
	address: Record<string, unknown>,
): Promise<void> {
	await database.system("chat app: address", (sql) =>
		sql.query(
			"INSERT INTO chat_addresses (channel, external_chat, address, updated_at) VALUES ($1, $2, $3, $4) ON CONFLICT (channel, external_chat) DO UPDATE SET address = excluded.address, updated_at = excluded.updated_at",
			[channel, externalChat, jsonbText(address), Date.now()],
		),
	);
}

export async function chatAddress<T extends Record<string, unknown>>(
	database: Database,
	channel: ChannelId,
	externalChat: string,
): Promise<T | undefined> {
	const { rows } = await database.system("chat app: address read", (sql) =>
		sql.query<{ address: T }>("SELECT address FROM chat_addresses WHERE channel = $1 AND external_chat = $2", [
			channel,
			externalChat,
		]),
	);
	return rows[0]?.address;
}

export function toPlainText(markdown: string): string {
	return markdown
		.replace(/```[a-z]*\n?([\s\S]*?)```/g, "$1")
		.replace(/`([^`]+)`/g, "$1")
		.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, "$1 ($2)")
		.replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)")
		.replace(/\*\*([^*]+)\*\*/g, "$1")
		.replace(/__([^_]+)__/g, "$1")
		.replace(/(^|\W)\*([^*\n]+)\*(?=\W|$)/g, "$1$2")
		.replace(/(^|\W)_([^_\n]+)_(?=\W|$)/g, "$1$2")
		.replace(/~~([^~]+)~~/g, "$1")
		.replace(/^#{1,6}\s+/gm, "")
		.replace(/^\s*[-*]\s+/gm, "• ");
}
