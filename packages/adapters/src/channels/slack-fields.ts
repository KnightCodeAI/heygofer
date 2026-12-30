import { linkFor, slackInstaller } from "@heygofer/core/channels";
import type { TriggerEvent } from "@heygofer/core/routines";
import type { Database } from "@heygofer/ports";
import type { Slack, SlackUnanswered } from "../providers/messaging/slack/index.ts";

export async function slackFields(
	{ database, slack }: { database: Database; slack: Pick<Slack, "channelName" | "userName" | "isPublic" | "isMember"> },
	{ routeKey: team, fields }: Pick<TriggerEvent, "routeKey" | "fields">,
	accountId: string,
	unanswered: SlackUnanswered,
): Promise<Record<string, string | undefined>> {
	const { channel, channelType, user } = fields;
	const chat = channel ? `${team}:${channel}` : undefined;
	const direct = channel?.startsWith("D") ?? false;
	const { owner, linked } = await database.system("slack: who hears this chat", async (sql) => ({
		owner: (await slackInstaller(sql, team, accountId))?.ownerUserId,
		linked: (await linkFor(sql, "slack", direct ? `${team}:${user}` : `${team}:${channel}`))?.accountId === accountId,
	}));
	const heard =
		linked ||
		(owner !== undefined && owner === user && !fields.fromBot) ||
		(!direct &&
			!!chat &&
			((channelType ? channelType === "channel" : await slack.isPublic(accountId, chat, unanswered)) ||
				(!!owner && (await slack.isMember(accountId, chat, owner, unanswered)))));
	if (!heard) return { hidden: "1" };
	return {
		owner,
		channelName: chat && !direct ? await slack.channelName(accountId, chat, unanswered) : undefined,
		userName: user && !fields.fromBot ? await slack.userName(accountId, team, user, unanswered) : undefined,
	};
}
