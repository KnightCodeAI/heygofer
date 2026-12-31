import {
	type ChannelId,
	type ChannelSender,
	type ChannelSenders,
	type ChatAppId,
	notSetUp,
	speakerLine,
	emailSender,
	type MailConfig,
} from "@heygofer/core/channels";
import { SettingsStore } from "@heygofer/core/bots";
import { accountCredentials } from "@heygofer/core/vault";
import type { Database, MailSender } from "@heygofer/ports";
import { apiSender } from "./api.ts";
import { cloudflareMail } from "../providers/email/cloudflare/index.ts";
import { type Slack, slack, type SlackConfig } from "../providers/messaging/slack/index.ts";
import { type Telegram, telegram, type TelegramConfig } from "../providers/messaging/telegram/index.ts";
import { type Discord, discord, type DiscordConfig } from "../providers/messaging/discord/index.ts";
import { type GoogleChat, googleChat, type GoogleChatConfig } from "../providers/messaging/googlechat/index.ts";
import { type IMessage, imessage } from "../providers/messaging/imessage/index.ts";
import { type Teams, teams, type TeamsConfig } from "../providers/messaging/teams/index.ts";
import { type WhatsApp, whatsapp, type WhatsAppConfig } from "../providers/messaging/whatsapp/index.ts";

export interface ChannelSettings {
	mailDomain?: string;
	mail?: MailSender;
	inboundMailSecret?: string;
	telegram?: TelegramConfig;
	slack: Pick<SlackConfig, "clientId" | "clientSecret" | "signingSecret" | "apiUrl" | "oauthUrl">;
	discord?: DiscordConfig;
	whatsapp?: WhatsAppConfig;
	teams?: TeamsConfig;
	googleChat?: GoogleChatConfig;
	photonApiUrl?: string;
}

export function channelSettingsFrom(env: Readonly<Record<string, string | undefined>>): ChannelSettings {
	const value = (name: string) => env[name]?.trim() || undefined;
	const telegramToken = value("TELEGRAM_BOT_TOKEN");
	const telegramSecret = value("TELEGRAM_WEBHOOK_SECRET");
	const provider = value("MAIL_PROVIDER") ?? "cloudflare";
	if (provider !== "cloudflare") throw new Error(`MAIL_PROVIDER=${provider} is not built yet; use cloudflare`);
	const mailAccount = value("CLOUDFLARE_ACCOUNT_ID");
	const mailToken = value("CLOUDFLARE_EMAIL_API_TOKEN");
	const mailApi = value("CLOUDFLARE_EMAIL_API_URL");
	const mailDomain = value("MAIL_DOMAIN")?.toLowerCase();
	if (mailAccount && mailToken && !mailDomain)
		throw new Error("MAIL_DOMAIN is needed to send mail: set it to the domain bots' addresses are on");
	const defined = <T extends object>(fields: T) =>
		Object.fromEntries(Object.entries(fields).filter(([, field]) => field !== undefined)) as T;
	return {
		...(mailDomain ? { mailDomain } : {}),
		...(mailAccount && mailToken
			? {
					mail: cloudflareMail({
						accountId: mailAccount,
						apiToken: mailToken,
						...(mailApi ? { apiUrl: mailApi } : {}),
					}),
				}
			: {}),
		...defined({ inboundMailSecret: value("INBOUND_MAIL_SECRET"), photonApiUrl: value("PHOTON_API_URL") }),
		...(telegramToken && telegramSecret
			? {
					telegram: {
						token: telegramToken,
						webhookSecret: telegramSecret,
						...defined({ apiUrl: value("TELEGRAM_API_URL") }),
					},
				}
			: {}),
		...chatAppSettings(value),
		slack: defined({
			clientId: value("SLACK_CLIENT_ID"),
			clientSecret: value("SLACK_CLIENT_SECRET"),
			signingSecret: value("SLACK_SIGNING_SECRET"),
			apiUrl: value("SLACK_API_URL"),
			oauthUrl: value("SLACK_OAUTH_URL"),
		}),
	};
}

function chatAppSettings(
	value: (name: string) => string | undefined,
): Pick<ChannelSettings, "discord" | "whatsapp" | "teams" | "googleChat"> {
	const out: Pick<ChannelSettings, "discord" | "whatsapp" | "teams" | "googleChat"> = {};
	const optional = (fields: Record<string, string | undefined>) =>
		Object.fromEntries(Object.entries(fields).filter(([, field]) => field !== undefined)) as Record<string, string>;
	const discordToken = value("DISCORD_BOT_TOKEN");
	if (discordToken)
		out.discord = {
			token: discordToken,
			...optional({ apiUrl: value("DISCORD_API_URL"), gatewayUrl: value("DISCORD_GATEWAY_URL") }),
		};
	const wa = ["WHATSAPP_ACCESS_TOKEN", "WHATSAPP_PHONE_NUMBER_ID", "WHATSAPP_APP_SECRET", "WHATSAPP_VERIFY_TOKEN"].map(
		value,
	);
	if (wa.every(Boolean))
		out.whatsapp = {
			accessToken: wa[0]!,
			phoneNumberId: wa[1]!,
			appSecret: wa[2]!,
			verifyToken: wa[3]!,
			...optional({ apiUrl: value("WHATSAPP_API_URL") }),
		};
	const teamsId = value("TEAMS_APP_ID");
	const teamsPassword = value("TEAMS_APP_PASSWORD");
	if (teamsId && teamsPassword)
		out.teams = {
			appId: teamsId,
			appPassword: teamsPassword,
			...optional({
				tenantId: value("TEAMS_TENANT_ID"),
				openIdUrl: value("TEAMS_OPENID_URL"),
				tokenUrl: value("TEAMS_TOKEN_URL"),
			}),
		};
	const audience = value("GOOGLE_CHAT_AUDIENCE");
	const account = value("GOOGLE_CHAT_SERVICE_ACCOUNT");
	if (audience && account) {
		const parsed = JSON.parse(account) as GoogleChatConfig["serviceAccount"];
		out.googleChat = {
			audiences: audience
				.split(",")
				.map((one) => one.trim())
				.filter(Boolean),
			serviceAccount: parsed,
			...optional({
				projectNumber: value("GOOGLE_CHAT_PROJECT_NUMBER"),
				jwksUrl: value("GOOGLE_CHAT_JWKS_URL"),
				googleJwksUrl: value("GOOGLE_CHAT_GOOGLE_JWKS_URL"),
				apiUrl: value("GOOGLE_CHAT_API_URL"),
				tokenUrl: value("GOOGLE_CHAT_TOKEN_URL"),
			}),
		};
	}
	return out;
}

export interface Channels {
	senders: ChannelSenders;
	telegram?: Telegram;
	slack: Slack;
	mail?: MailConfig;
	inboundMailSecret?: string;
	discord?: Discord;
	whatsapp?: WhatsApp;
	teams?: Teams;
	googleChat?: GoogleChat;
	imessage: IMessage;
	chatNotice(channel: ChatAppId, externalChat: string, text: string): Promise<void>;
	chatApps: ChatAppId[];
}

export function openChannels(
	settings: ChannelSettings,
	edges: { database: Database; kek: CryptoKey; sessionSecret: string; appOrigin: string },
): Channels {
	const tg = settings.telegram ? telegram(settings.telegram) : undefined;
	const sl = slack({
		...settings.slack,
		sessionSecret: edges.sessionSecret,
		appOrigin: edges.appOrigin,
		token: async (accountId, team) =>
			(
				(await accountCredentials(edges.database, edges.kek, accountId).read(`slack:${team}`)) as
					{ key?: string } | undefined
			)?.key,
		canRename: async (accountId, team) =>
			(
				(
					(await accountCredentials(edges.database, edges.kek, accountId).read(`slack:${team}`)) as
						{ scope?: string } | undefined
				)?.scope ?? ""
			)
				.split(",")
				.includes("chat:write.customize"),
	});
	const mail: MailConfig | undefined = settings.mailDomain
		? { database: edges.database, sender: settings.mail, domain: settings.mailDomain }
		: undefined;
	const dc = settings.discord ? discord(settings.discord, edges.database) : undefined;
	const wa = settings.whatsapp ? whatsapp(settings.whatsapp) : undefined;
	const ms = settings.teams ? teams(settings.teams, edges.database) : undefined;
	const gc = settings.googleChat ? googleChat(settings.googleChat, edges.database) : undefined;
	const im = imessage({
		credentials: (accountId) => accountCredentials(edges.database, edges.kek, accountId),
		appOrigin: edges.appOrigin,
		...(settings.photonApiUrl ? { photonApi: settings.photonApiUrl } : {}),
	});
	const apps = { discord: dc, whatsapp: wa, teams: ms, googlechat: gc, imessage: im } as const;
	const said = (channel: ChannelId, sender: ChannelSender) => speaking(edges.database, channel, sender);
	return {
		senders: {
			telegram: said("telegram", tg?.sender ?? notSetUp("Telegram is not set up")),
			slack: said("slack", sl.sender),
			email: mail ? emailSender(mail) : notSetUp("Email is not set up"),
			api: apiSender(edges.database),
			discord: said("discord", dc?.sender ?? notSetUp("Discord is not set up")),
			whatsapp: said("whatsapp", wa?.sender ?? notSetUp("WhatsApp is not set up")),
			teams: said("teams", ms?.sender ?? notSetUp("Microsoft Teams is not set up")),
			googlechat: said("googlechat", gc?.sender ?? notSetUp("Google Chat is not set up")),
			imessage: said("imessage", im.sender),
		},
		...(dc ? { discord: dc } : {}),
		...(wa ? { whatsapp: wa } : {}),
		...(ms ? { teams: ms } : {}),
		...(gc ? { googleChat: gc } : {}),
		imessage: im,
		chatNotice: async (channel, externalChat, text) => {
			const app = apps[channel];
			if (!app) throw new Error(`${channel} is not set up`);
			await app.notice(externalChat, text);
		},
		chatApps: (Object.keys(apps) as ChatAppId[]).filter((id) => apps[id] !== undefined),
		...(tg ? { telegram: tg } : {}),
		slack: sl,
		...(mail ? { mail } : {}),
		...(settings.inboundMailSecret ? { inboundMailSecret: settings.inboundMailSecret } : {}),
	};
}

function speaking(database: Database, channel: ChannelId, sender: ChannelSender): ChannelSender {
	return {
		...sender,
		async send(link, message) {
			if (!link.routed || !link.botId) return sender.send(link, message);
			const name = await database
				.account(link.accountId, async (sql) => (await new SettingsStore(sql, link.accountId, link.botId).read()).name)
				.catch(() => undefined);
			if (!name) return sender.send(link, message);
			return sender.send(
				link,
				channel === "slack" ? { ...message, speaker: name } : { ...message, text: speakerLine(name, message.text) },
			);
		},
	};
}
