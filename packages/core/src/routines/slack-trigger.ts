import type { Trigger } from "@heygofer/protocol";
import { SLACK_POSTS } from "../channels/slack-events.ts";
import { asOutsideText, type TriggerEvent, type TriggerMatch } from "./triggers.ts";

type SlackBody = {
	type: string;
	team_id?: string;
	event_id?: string;
	api_app_id?: string;
	authorizations?: { user_id?: string }[];
	event?: {
		type: string;
		text?: string;
		channel?: string;
		channel_type?: string;
		ts?: string;
		user?: string;
		reaction?: string;
		item?: { channel?: string };
		bot_id?: string;
		subtype?: string;
		files?: { name?: string }[];
		username?: string;
		app_id?: string;
		bot_profile?: { name?: string; app_id?: string };
	};
};

export function slackDescribe(fields: Record<string, string | undefined>): { title: string; text: string } {
	const where = fields.channelName ? `#${fields.channelName}` : (fields.channel ?? "");
	const who = fields.author ?? fields.userName ?? fields.user ?? "someone";
	const said = [
		fields.text || (fields.reaction ? `:${fields.reaction}:` : ""),
		fields.files && `(files: ${fields.files})`,
	];
	return {
		title: `Slack ${fields.type} in ${where}`,
		text: asOutsideText("Slack", [`${fields.type} by ${who} in ${where}`, ...said.filter(Boolean)].join("\n")),
	};
}

export function slackEvent(raw: string): TriggerEvent | undefined {
	const body = JSON.parse(raw) as SlackBody;
	const event = body.event;
	if (body.type !== "event_callback" || !event || !body.team_id) return undefined;
	const channel = event.channel ?? event.item?.channel ?? "";
	const kind =
		event.type === "app_mention"
			? "mention"
			: event.type === "reaction_added"
				? "reaction"
				: event.type === "message"
					? "message"
					: undefined;
	if (!kind) return undefined;
	const ownUsers = new Set((body.authorizations ?? []).map((authorization) => authorization.user_id).filter(Boolean));
	if (event.user && ownUsers.has(event.user)) return undefined;
	const app = event.app_id ?? event.bot_profile?.app_id;
	if (app && app === body.api_app_id) return undefined;
	if (event.subtype && !SLACK_POSTS.has(event.subtype)) return undefined;
	const fromBot = !!event.bot_id || event.subtype === "bot_message";
	const author = `the bot ${event.bot_profile?.name ?? event.username ?? event.bot_id ?? "unknown"}`;
	const files = event.files?.map(({ name }) => name ?? "a file").join(", ");
	const delivery = kind !== "reaction" && event.ts ? `${channel}:${event.ts}` : body.event_id;
	const fields = {
		type: kind,
		channel,
		...(event.channel_type ? { channelType: event.channel_type } : {}),
		user: event.user,
		text: event.text,
		...(files ? { files } : {}),
		reaction: event.reaction,
		...(delivery ? { delivery } : {}),
		...(fromBot ? { fromBot: "1", author } : {}),
	};
	return { kind: "slack", routeKey: body.team_id, ...slackDescribe(fields), fields };
}

export const slackMatches: TriggerMatch<"slack"> = (trigger: Extract<Trigger, { kind: "slack" }>, event) => {
	const { type, channel, channelName, text, reaction, user, owner, fromBot, hidden } = event.fields;
	if (hidden) return false;
	const wanted = trigger.channel?.trim().replace(/^#/, "").toLowerCase();
	if (wanted && wanted !== channel?.toLowerCase() && wanted !== channelName?.toLowerCase()) return false;
	if (fromBot && (trigger.bots ?? "ignore") === "ignore") return false;
	switch (trigger.match) {
		case "mention":
			return type === "mention";
		case "keyword":
			return (
				type === "message" && !!trigger.keyword && !!text && text.toLowerCase().includes(trigger.keyword.toLowerCase())
			);
		case "reaction":
			if (type !== "reaction" || (trigger.emoji && trigger.emoji.replace(/:/g, "") !== reaction)) return false;
			return !trigger.ownReactionsOnly || (!!owner && owner === user);
		case "any":
			return type === "message" || type === "mention";
	}
};
