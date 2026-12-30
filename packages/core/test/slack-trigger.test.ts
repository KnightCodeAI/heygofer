import { expect, it } from "vitest";
import { slackDescribe, slackEvent, slackMatches, type TriggerEvent } from "../src/routines/index.ts";

const event = (fields: Record<string, string>): TriggerEvent => ({
	kind: "slack",
	routeKey: "T1",
	title: "",
	text: "",
	fields: { type: "message", text: "T-deploy now", ...fields },
});
const trigger = (channel: string) => ({
	kind: "slack" as const,
	channel,
	match: "keyword" as const,
	keyword: "t-deploy",
});

it("matches a Slack channel by name or id", () => {
	const inDeploys = event({ channel: "C0DEPLOY", channelName: "kc-bots-test" });
	for (const typed of ["#kc-bots-test", "kc-bots-test", "#KC-Bots-Test", "C0DEPLOY"])
		expect(slackMatches(trigger(typed), inDeploys)).toBe(true);
	expect(slackMatches(trigger("#general"), inDeploys)).toBe(false);
	expect(slackMatches(trigger("#kc-bots-test"), event({ channel: "C0DEPLOY" }))).toBe(false);
});

it("names the channel and the person in a Slack run once they are known", () => {
	const ids = slackDescribe({ type: "message", channel: "C0DEPLOY", user: "U0OWNER", text: "T-deploy now" });
	expect(ids.title).toBe("Slack message in C0DEPLOY");
	const named = slackDescribe({
		type: "message",
		channel: "C0DEPLOY",
		channelName: "kc-bots-test",
		user: "U0OWNER",
		userName: "Raghav",
		text: "T-deploy now",
	});
	expect(named.title).toBe("Slack message in #kc-bots-test");
	expect(named.text).toContain("message by Raghav in #kc-bots-test\nT-deploy now");
	expect(named.text).not.toContain("U0OWNER");
	expect(slackDescribe({ type: "message", channel: "C1", author: "the bot CI", fromBot: "1" }).text).toContain(
		"message by the bot CI in C1",
	);
});

it("hears a post with a file, a reply also sent to the channel and a /me line, and no edit or join", () => {
	const post = (event: Record<string, unknown>) =>
		slackEvent(
			JSON.stringify({
				type: "event_callback",
				team_id: "T1",
				event: { type: "message", channel_type: "channel", channel: "C1", user: "U2", ts: "1.1", ...event },
			}),
		);
	for (const subtype of ["thread_broadcast", "me_message"])
		expect(slackMatches(trigger(""), post({ subtype, text: "t-deploy failed" })!)).toBe(true);
	const file = post({ subtype: "file_share", text: "", files: [{ name: "invoice.pdf" }, {}] })!;
	expect(slackMatches({ kind: "slack", match: "any" }, file)).toBe(true);
	expect(file.text).toContain("message by U2 in C1\n(files: invoice.pdf, a file)");
	for (const subtype of ["message_changed", "message_deleted", "channel_join"])
		expect(post({ subtype, text: "t-deploy" })).toBeUndefined();
});
