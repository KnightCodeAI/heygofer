import { describe, expect, it } from "vitest";
import { slackChannelMessages, slackDirectMessages, type SlackFiles } from "../src/channels/slack-events.ts";

const body = (event: Record<string, unknown>) =>
	JSON.stringify({
		type: "event_callback",
		team_id: "T1",
		api_app_id: "A1",
		authorizations: [{ user_id: "UAPP" }],
		event: { type: "message", ts: "1.2", ...event },
	});

const slack = (download: SlackFiles["download"]): SlackFiles => ({ download, fileInfo: async () => undefined });

describe("files shared with the Slack app", () => {
	it("carries a DM's files and voice clip, fetched with the workspace's token for the account the message reached", async () => {
		const fetched: string[] = [];
		const download = async (accountId: string, team: string, url: string) => {
			fetched.push(`${accountId} ${team} ${url}`);
			return new Uint8Array([1, 2, 3]);
		};
		const [message] = slackDirectMessages(
			body({
				channel_type: "im",
				channel: "D1",
				user: "U1",
				subtype: "file_share",
				text: "",
				files: [
					{
						name: "audio_message.webm",
						mimetype: "audio/webm",
						size: 3,
						url_private_download: "https://files.slack.com/a",
						subtype: "slack_audio",
					},
					{ name: "plan.pdf", mimetype: "application/pdf", size: 3, url_private_download: "https://files.slack.com/b" },
				],
			}),
			slack(download),
		);
		expect(message).toMatchObject({
			text: "",
			attachments: [
				{ name: "audio_message.webm", voice: true },
				{ name: "plan.pdf", mime: "application/pdf" },
			],
		});
		expect(await message!.attachments![1]!.load("acct-1")).toEqual(new Uint8Array([1, 2, 3]));
		expect(fetched).toEqual(["acct-1 T1 https://files.slack.com/b"]);
	});

	it("keeps a channel post's caption with its file, and drops a share with nothing it could fetch", () => {
		const download = async () => new Uint8Array();
		const [post] = slackChannelMessages(
			body({
				channel_type: "channel",
				channel: "C1",
				user: "U1",
				subtype: "file_share",
				text: "<@UAPP> look",
				files: [{ name: "a.png", mimetype: "image/png", url_private_download: "https://files.slack.com/c" }],
			}),
			slack(download),
		);
		expect(post).toMatchObject({ text: "look", mentioned: true, attachments: [{ name: "a.png" }] });
		const [inPrivate] = slackChannelMessages(
			body({ channel_type: "group", channel: "C2", user: "U1", text: "<@UAPP> plan?" }),
		);
		expect(inPrivate).toMatchObject({ externalChat: "T1:C2", text: "plan?", mentioned: true });
		expect(
			slackDirectMessages(
				body({
					channel_type: "im",
					channel: "D1",
					user: "U1",
					subtype: "file_share",
					text: "",
					files: [{ name: "x" }],
				}),
				slack(download),
			),
		).toEqual([]);
		expect(
			slackDirectMessages(
				body({
					channel_type: "im",
					channel: "D1",
					user: "U1",
					subtype: "file_share",
					text: "hi",
					files: [{ name: "x", url_private_download: "https://files.slack.com/d" }],
				}),
			),
		).toMatchObject([{ text: "hi" }]);
	});
});
