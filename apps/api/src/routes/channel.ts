import { BotError, ownedBot } from "@heygofer/core/bots";
import {
	CHAT_APP_HOW,
	CHAT_APPS,
	type ChatAppId,
	channels,
	deleteChannelLink,
	linkCode,
	linkSlackDms,
	unlink,
	updateChannelLink,
} from "@heygofer/core/channels";
import { recordSecurityEvent } from "@heygofer/core/account";
import type { Sql } from "@heygofer/ports";
import type { Principal } from "@heygofer/core/auth";
import type { Handlers, RouteDependencies } from "./index.ts";
import { HttpError } from "./index.ts";
import { refusal } from "./refusal.ts";

export interface ChannelRoutes {
	mailDomain?: string;
	telegram: boolean;
	slackInstallUrl?(accountId: string): Promise<string>;
	chatApps: readonly ChatAppId[];
	imessage: {
		connect(
			accountId: string,
			input: { url: string; password: string } | { photonProjectId: string; photonApiKey: string },
		): Promise<{ webhookUrl: string }>;
		disconnect(accountId: string): Promise<void>;
		status(accountId: string): Promise<{ via: "photon" | "bluebubbles"; url: string } | undefined>;
	};
}

const inAccount = <T>(deps: RouteDependencies, principal: Principal, work: (sql: Sql) => Promise<T>): Promise<T> =>
	deps.database.account(principal.accountId, async (sql) => {
		try {
			return await work(sql);
		} catch (error) {
			if (error instanceof BotError) throw new HttpError(error.status, error.code, error.message);
			throw error;
		}
	});

export const CHANNEL_HANDLERS: Handlers = {
	getChannels: async (deps, principal) => {
		const listed = await inAccount(deps, principal, (sql) => channels(sql, principal.accountId, deps.channelRoutes.mailDomain));
		const imessage = await deps.channelRoutes.imessage.status(principal.accountId).catch(() => undefined);
		return {
			...listed,
			chatApps: [...new Set([...deps.channelRoutes.chatApps, "imessage" as const])].map((id) => ({ id, name: CHAT_APPS[id], how: CHAT_APP_HOW[id] })),
			...(imessage ? { imessage } : {}),
			...(deps.channelRoutes.telegram ? {} : { telegramOff: true as const }),
			...(deps.channelRoutes.slackInstallUrl ? {} : { slackOff: true as const }),
		};
	},
	createChatAppCode: async (deps, principal, { app }) => {
		if (app === "imessage" ? !(await deps.channelRoutes.imessage.status(principal.accountId)) : !deps.channelRoutes.chatApps.includes(app))
			throw new HttpError(503, "unavailable", app === "imessage" ? "Connect your iMessage server first." : `${CHAT_APPS[app]} is not set up here.`);
		return inAccount(deps, principal, async (sql) => linkCode(sql, principal.accountId, app));
	},
	connectIMessage: async (deps, principal, { photonProjectId, photonApiKey, url, password }) => {
		const input = photonProjectId && photonApiKey ? { photonProjectId, photonApiKey } : url && password ? { url, password } : undefined;
		if (!input) throw new HttpError(400, "imessage", "Give a Photon project ID and key, or a BlueBubbles address and password.");
		try {
			const connected = await deps.channelRoutes.imessage.connect(principal.accountId, input);
			const where = "photonProjectId" in input ? `iMessage through Photon project ${input.photonProjectId}` : `your iMessage server at ${new URL(url!).host}`;
			await inAccount(deps, principal, (sql) => recordSecurityEvent(sql, principal.accountId, { kind: "app", text: `Connected ${where}` }));
			return connected;
		} catch (error) {
			throw refusal(error, "imessage");
		}
	},
	disconnectIMessage: async (deps, principal) => {
		await deps.channelRoutes.imessage.disconnect(principal.accountId);
		await inAccount(deps, principal, async (sql) => {
			await unlink(sql, principal.accountId, "imessage");
			await recordSecurityEvent(sql, principal.accountId, { kind: "app", text: "Disconnected iMessage" });
		});
		return { ok: true };
	},
	createTelegramCode: async (deps, principal) => inAccount(deps, principal, async (sql) => linkCode(sql, principal.accountId, "telegram")),
	createSlackChannelCode: async (deps, principal) => inAccount(deps, principal, async (sql) => linkCode(sql, principal.accountId, "slack")),
	slackInstall: async (deps, principal) => {
		const installUrl = deps.channelRoutes.slackInstallUrl;
		if (!installUrl) throw new HttpError(503, "unavailable", "Slack is not set up");
		return { url: await installUrl(principal.accountId) };
	},
	linkSlackDms: async (deps, principal) => deps.database.system("slack: link direct messages", (sql) => linkSlackDms(sql, principal.accountId)),
	updateChannelLink: async (deps, principal, { id, botId, mode, rules }) => {
		const link = await inAccount(deps, principal, async (sql) => {
			if (botId) await ownedBot(sql, botId);
			return updateChannelLink(sql, principal.accountId, id, {
				...(botId !== undefined ? { botId } : {}),
				...(mode !== undefined ? { mode } : {}),
				...(rules !== undefined ? { rules } : {}),
			});
		});
		if (!link) throw new HttpError(404, "not_found", `no channel link ${id}`);
		return link;
	},
	deleteChannelLink: async (deps, principal, { id }) => {
		await inAccount(deps, principal, (sql) => deleteChannelLink(sql, principal.accountId, id));
		return { ok: true };
	},

};
