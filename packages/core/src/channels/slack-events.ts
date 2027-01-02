import { hmacHex, sameSignature } from "../auth/util.ts";
import type { InboundAttachment, InboundMessage } from "./contract.ts";
import { readTap } from "./taps.ts";

export interface SlackFiles {
	download(accountId: string, team: string, url: string): Promise<Uint8Array>;
	fileInfo(accountId: string, team: string, id: string): Promise<SlackFile | undefined>;
}
type SlackShare = {
	is_share?: boolean;
	is_msg_unfurl?: boolean;
	text?: string;
	author_name?: string;
	files?: SlackFile[];
};
export type SlackFile = {
	id?: string;
	name?: string;
	mimetype?: string;
	size?: number;
	url_private_download?: string;
	subtype?: string;
	file_access?: string;
};

function slackFile(file: SlackFile, team: string, slack: SlackFiles): InboundAttachment {
	const { id, url_private_download: url } = file;
	return {
		name: file.name ?? "File",
		mime: file.mimetype ?? "application/octet-stream",
		...(file.size ? { size: file.size } : {}),
		...(file.subtype === "slack_audio" ? { voice: true } : {}),
		load: async (accountId) => {
			if (!url) throw new Error("Slack gave no address for the file");
			return slack.download(accountId, team, url);
		},
		...(!url && id
			? {
					find: async (accountId) => {
						const found = await slack.fileInfo(accountId, team, id);
						return found && slackFile(found, team, slack);
					},
				}
			: {}),
	};
}

const slackFiles = (files: SlackFile[] | undefined, team: string, slack?: SlackFiles): InboundAttachment[] =>
	slack
		? (files ?? [])
				.filter((file) => file.url_private_download || (file.id && file.file_access === "check_file_info"))
				.map((file) => slackFile(file, team, slack))
		: [];

function slackContent(
	event: { files?: SlackFile[]; attachments?: SlackShare[] },
	team: string,
	slack?: SlackFiles,
): { files: InboundAttachment[]; shared?: string[] } {
	const shares = (event.attachments ?? []).filter((one) => one.is_share || one.is_msg_unfurl);
	return {
		files: [
			...slackFiles(event.files, team, slack),
			...shares.flatMap((one) => slackFiles(one.files, team, slack)).map((file) => ({ ...file, shared: true })),
		],
		...(shares.length
			? {
					shared: shares.flatMap((one) =>
						one.text?.trim() ? [`${one.author_name ? `${one.author_name}: ` : ""}${one.text}`] : [],
					),
				}
			: {}),
	};
}

export const SLACK_POSTS: ReadonlySet<string> = new Set([
	"bot_message",
	"file_share",
	"me_message",
	"thread_broadcast",
]);

const WINDOW_SECONDS = 5 * 60;

type SlackEventBody = {
	type?: string;
	team_id?: string;
	api_app_id?: string;
	authorizations?: { user_id?: string }[];
	event?: {
		type?: string;
		channel_type?: string;
		channel?: string;
		user?: string;
		text?: string;
		ts?: string;
		bot_id?: string;
		subtype?: string;
		username?: string;
		app_id?: string;
		bot_profile?: { name?: string; app_id?: string };
		files?: SlackFile[];
		attachments?: SlackShare[];
	};
};

export async function verifySlack(
	request: Request,
	secret: string | undefined,
	now = Date.now(),
): Promise<string | undefined> {
	const timestamp = request.headers.get("x-slack-request-timestamp") ?? "";
	const signature = request.headers.get("x-slack-signature") ?? "";
	if (!secret || !signature.startsWith("v0=") || !/^\d+$/.test(timestamp)) return undefined;
	if (Math.abs(now / 1000 - Number(timestamp)) > WINDOW_SECONDS) return undefined;
	const body = await request.text();
	return sameSignature(signature.slice(3), await hmacHex(secret, `v0:${timestamp}:${body}`)) ? body : undefined;
}

export function slackDirectMessages(raw: string, slack?: SlackFiles): InboundMessage[] {
	const body = JSON.parse(raw) as SlackEventBody;
	const event = body.event;
	if (body.type !== "event_callback" || !body.team_id || event?.type !== "message" || event.channel_type !== "im")
		return [];
	if (event.bot_id || (event.subtype && !SLACK_POSTS.has(event.subtype)) || !event.user) return [];
	const { files, shared } = slackContent(event, body.team_id, slack);
	if (!event.text && !files.length && !shared?.length) return [];
	return [
		{
			channel: "slack",
			externalChat: `${body.team_id}:${event.user}`,
			externalUser: event.user,
			text: event.text ?? "",
			...(shared ? { shared } : {}),
			...(files.length ? { attachments: files } : {}),
			messageId: `${event.channel}:${event.ts}`,
		},
	];
}

export function slackChannelMessages(raw: string, slack?: SlackFiles): InboundMessage[] {
	const body = JSON.parse(raw) as SlackEventBody;
	const event = body.event;
	if (body.type !== "event_callback" || !body.team_id || event?.type !== "message") return [];
	if (event.channel_type !== "channel" && event.channel_type !== "group") return [];
	if ((event.subtype && !SLACK_POSTS.has(event.subtype)) || !event.channel) return [];
	const { files, shared } = slackContent(event, body.team_id, slack);
	if (!event.text && !files.length && !shared?.length) return [];
	const said = event.text ?? "";
	const self = body.authorizations?.[0]?.user_id;
	if (self && event.user === self) return [];
	const app = event.app_id ?? event.bot_profile?.app_id;
	if (app && app === body.api_app_id) return [];
	const fromBot = !!event.bot_id || event.subtype === "bot_message";
	const author = fromBot ? `bot:${event.bot_profile?.name ?? event.username ?? event.bot_id}` : (event.user ?? "");
	const mentioned = !!self && said.includes(`<@${self}>`);
	const text = self
		? said
				.replaceAll(`<@${self}>`, "")
				.replace(/\s{2,}/g, " ")
				.trim()
		: said;
	return [
		{
			channel: "slack",
			externalChat: `${body.team_id}:${event.channel}`,
			externalUser: author,
			...(fromBot ? { fromBot } : {}),
			text,
			...(shared ? { shared } : {}),
			messageId: `${event.channel}:${event.ts}`,
			mentioned,
			...(files.length ? { attachments: files } : {}),
		},
	];
}
type SlackBlock = { type?: string };

type SlackTap = {
	type?: string;
	user?: { id?: string; team_id?: string };
	team?: { id?: string };
	channel?: { id?: string };
	container?: { message_ts?: string; channel_id?: string };
	message?: { ts?: string; text?: string; blocks?: SlackBlock[] };
	response_url?: string;
	actions?: { value?: string }[];
};

export type SlackChoice = {
	message: InboundMessage;
	responseUrl?: string;
	shown: { text: string; blocks: SlackBlock[] };
};

export function slackChoice(raw: string): SlackChoice | undefined {
	const payload = new URLSearchParams(raw).get("payload");
	if (!payload) return undefined;
	const body = JSON.parse(payload) as SlackTap;
	const value = body.actions?.[0]?.value;
	const team = body.team?.id ?? body.user?.team_id;
	const user = body.user?.id;
	const channel = body.channel?.id ?? body.container?.channel_id;
	const ts = body.container?.message_ts ?? body.message?.ts;
	if (body.type !== "block_actions" || !value || !team || !user || !channel?.startsWith("D") || !ts) return undefined;
	return {
		message: {
			channel: "slack",
			externalChat: `${team}:${user}`,
			externalUser: user,
			...readTap(value),
			messageId: `${channel}:${ts}`,
		},
		...(body.response_url ? { responseUrl: body.response_url } : {}),
		shown: {
			text: body.message?.text ?? "",
			blocks: (body.message?.blocks ?? []).filter((block) => block.type !== "actions"),
		},
	};
}
