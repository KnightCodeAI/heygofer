import { createServer, type Server } from "node:http";
import { hmacHex } from "@heygofer/core/auth";
import { slackChoice } from "@heygofer/core/channels";
import { afterEach, describe, expect, it } from "vitest";
import { slack } from "../src/providers/messaging/slack/index.ts";
import { whatsapp } from "../src/providers/messaging/whatsapp/index.ts";

let server: Server | undefined;
afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

async function recorder(): Promise<{ origin: string; calls: { path: string; body: Record<string, unknown> }[] }> {
	const calls: { path: string; body: Record<string, unknown> }[] = [];
	server = createServer((request, response) => {
		let raw = "";
		request.on("data", (chunk) => (raw += chunk));
		request.on("end", () => {
			calls.push({ path: request.url ?? "", body: JSON.parse(raw || "{}") as Record<string, unknown> });
			response.setHeader("content-type", "application/json");
			response.end(JSON.stringify({ ok: true, ts: "1.1", messages: [{ id: "wamid.1" }] }));
		});
	});
	await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
	return { origin: `http://127.0.0.1:${(server.address() as { port: number }).port}`, calls };
}

const link = (channel: "slack" | "whatsapp", externalChat: string) => ({
	channel,
	externalChat,
	accountId: "acct",
	botId: "b",
	mode: "direct" as const,
});

const CARD = `card-${crypto.randomUUID()}`;

describe("Slack choice buttons", () => {
	it("puts a question's choices on buttons under the text, and a tap turns into the owner's answer with the buttons gone", async () => {
		const { origin, calls } = await recorder();
		const app = slack({
			apiUrl: `${origin}/api`,
			sessionSecret: "unused",
			appOrigin: "https://bots.example",
			token: async () => "xoxb-test",
		});
		expect(
			await app.sender.send(link("slack", "T1:U1"), {
				text: "Which city?",
				choices: { card: CARD, words: ["Paris", "Rome"] },
			}),
		).toEqual({
			ok: true,
			messageId: "1.1",
		});
		expect(calls[0]).toMatchObject({
			path: "/api/chat.postMessage",
			body: {
				channel: "U1",
				text: "Which city?",
				blocks: [
					{ type: "section", text: { type: "mrkdwn", text: "Which city?" } },
					{
						type: "actions",
						elements: [
							{
								type: "button",
								action_id: "choice-0",
								text: { type: "plain_text", text: "Paris" },
								value: `0:${CARD}`,
							},
							{ type: "button", action_id: "choice-1", text: { type: "plain_text", text: "Rome" }, value: `1:${CARD}` },
						],
					},
				],
			},
		});
		await app.sender.send(link("slack", "T1:U1"), { text: "Done." });
		expect(calls[1]!.body).not.toHaveProperty("blocks");
		await app.sender.send(link("slack", "T1:U1"), {
			text: `${"R&D ".repeat(700)}end`,
			choices: { card: CARD, words: ["Yes", "No"] },
		});
		const long = calls.splice(2);
		expect(long.map((call) => [String(call.body.text).length, "blocks" in call.body])).toEqual([
			[5_603, false],
			[14, true],
		]);
		expect(long[0]!.body.text).toMatch(/R&amp;D end$/);
		expect(long[1]!.body).toMatchObject({
			text: "Tap an answer.",
			blocks: [{ text: { text: "Tap an answer." } }, { type: "actions" }],
		});

		const payload = {
			type: "block_actions",
			user: { id: "U1", team_id: "T1" },
			team: { id: "T1" },
			channel: { id: "D9" },
			container: { message_ts: "1.1", channel_id: "D9" },
			message: { ts: "1.1", text: "Which city?", blocks: calls[0]!.body.blocks as unknown[] },
			response_url: `${origin}/api/response/1`,
			actions: [{ action_id: "choice-1", value: `1:${CARD}` }],
		};
		const tapped = slackChoice(new URLSearchParams({ payload: JSON.stringify(payload) }).toString());
		expect(tapped?.message).toEqual({
			channel: "slack",
			externalChat: "T1:U1",
			externalUser: "U1",
			text: "",
			tap: { card: CARD, choice: 1 },
			messageId: "D9:1.1",
		});
		const before = { ...payload, actions: [{ value: "Rome" }] };
		expect(slackChoice(new URLSearchParams({ payload: JSON.stringify(before) }).toString())?.message).toMatchObject({
			text: "Rome",
			tap: "bare",
		});
		await app.clearChoices(tapped!);
		expect(calls[2]).toEqual({
			path: "/api/response/1",
			body: {
				replace_original: true,
				text: "Which city?",
				blocks: [{ type: "section", text: { type: "mrkdwn", text: "Which city?" } }],
			},
		});
		await app.clearChoices({ ...tapped!, responseUrl: "https://attacker.example/x" });
		expect(calls).toHaveLength(3);
		expect(
			slackChoice(
				new URLSearchParams({
					payload: JSON.stringify({
						...payload,
						channel: { id: "C9" },
						container: { message_ts: "1.1", channel_id: "C9" },
					}),
				}).toString(),
			),
		).toBeUndefined();
		expect(
			slackChoice(new URLSearchParams({ payload: JSON.stringify({ ...payload, type: "view_submission" }) }).toString()),
		).toBeUndefined();
	});
});

describe("WhatsApp choice buttons", () => {
	it("sends up to three short choices as reply buttons and more or longer ones as a list, and reads a tap as the owner's answer", async () => {
		const { origin, calls } = await recorder();
		const app = whatsapp({
			accessToken: "t",
			phoneNumberId: "15550001",
			appSecret: "wa-secret",
			verifyToken: "v",
			apiUrl: `${origin}/graph`,
		});
		await app.sender.send(link("whatsapp", "15551234567"), {
			text: "Which city?",
			choices: { card: CARD, words: ["Paris", "Rome"] },
			replyTo: "w1",
		});
		expect(calls[0]!.body).toMatchObject({
			to: "15551234567",
			type: "interactive",
			context: { message_id: "w1" },
			interactive: {
				type: "button",
				body: { text: "Which city?" },
				action: {
					buttons: [
						{ type: "reply", reply: { id: `0:${CARD}`, title: "Paris" } },
						{ type: "reply", reply: { id: `1:${CARD}`, title: "Rome" } },
					],
				},
			},
		});
		const long = "The second-floor meeting room by the kitchen";
		await app.sender.send(link("whatsapp", "15551234567"), {
			text: "Where?",
			choices: { card: CARD, words: ["Lobby", long] },
		});
		expect(calls[1]!.body).toMatchObject({
			type: "interactive",
			interactive: {
				type: "list",
				body: { text: "Where?" },
				action: {
					button: "Choose",
					sections: [
						{
							rows: [
								{ id: `0:${CARD}`, title: "Lobby" },
								{ id: `1:${CARD}`, title: "The second-floor meetin…", description: long },
							],
						},
					],
				},
			},
		});
		await app.sender.send(link("whatsapp", "15551234567"), {
			text: `${"a".repeat(1_100)}`,
			choices: { card: CARD, words: ["Yes", "No"] },
		});
		expect(calls.slice(2).map((call) => call.body.type)).toEqual(["text", "interactive"]);
		expect(calls[3]!.body).toMatchObject({ interactive: { body: { text: "Tap an answer." } } });

		const raw = JSON.stringify({
			entry: [
				{
					changes: [
						{
							value: {
								messages: [
									{
										from: "15551234567",
										id: "w2",
										type: "interactive",
										interactive: { type: "button_reply", button_reply: { id: "Rome", title: "Rome" } },
									},
									{
										from: "15551234567",
										id: "w3",
										type: "interactive",
										interactive: {
											type: "list_reply",
											list_reply: { id: `1:${CARD}`, title: "The second-floor meetin…" },
										},
									},
								],
							},
						},
					],
				},
			],
		});
		const request = new Request("https://bots.example/hooks/whatsapp", {
			method: "POST",
			headers: { "x-hub-signature-256": `sha256=${await hmacHex("wa-secret", raw)}` },
			body: raw,
		});
		expect((await app.verify(request))?.map((message) => [message.messageId, message.text, message.tap])).toEqual([
			["w2", "Rome", "bare"],
			["w3", "", { card: CARD, choice: 1 }],
		]);
	});
});
