import { createServer } from "node:http";
import { hmacHex } from "@heygofer/core/auth";
import type { ChatAppMessage } from "@heygofer/core/channels";
import type { Database } from "@heygofer/ports";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { holdDiscordGateway } from "../src/channels/discord-gateway.ts";
import { discord } from "../src/providers/messaging/discord/index.ts";
import { telegram } from "../src/providers/messaging/telegram/index.ts";
import { whatsapp } from "../src/providers/messaging/whatsapp/index.ts";

const me = { id: 7 };

it("counts a Discord message as being heard until it is, so a server that stops can wait for it", async () => {
	const reading = Promise.withResolvers<never>();
	const hearings = new Set<Promise<unknown>>();
	const client = { query: async () => ({ rows: [{ held: true }] }), on: () => client, release: () => undefined };
	const listening = Promise.withResolvers<(message: ChatAppMessage) => Promise<void>>();
	const stop = holdDiscordGateway(
		{ connect: async () => client } as never,
		{ listen: (deliver) => (listening.resolve(deliver), () => undefined) },
		{ database: { system: () => reading.promise } } as never,
		hearings,
	);
	const heard = (await listening.promise)({
		channel: "discord",
		externalChat: "dm:1",
		externalUser: "1",
		text: "hello",
		group: false,
		directChat: "dm:1",
	});
	stop();
	expect(hearings.size).toBe(1);
	reading.reject(new Error("the database went away"));
	await expect(heard).rejects.toThrow("the database went away");
	expect(hearings.size).toBe(0);
});

describe("what people send besides text", () => {
	const server = createServer((_request, response) => response.writeHead(404).end());
	let origin = "";
	beforeAll(async () => {
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		origin = `http://127.0.0.1:${typeof address === "object" ? address!.port : 0}`;
	});
	afterAll(() => {
		server.close();
	});

	const fromTelegram = async (message: Record<string, unknown>) =>
		(
			await telegram({ token: "1:t", webhookSecret: "s", apiUrl: origin }).verify(
				new Request("https://bots.example/hooks/telegram", {
					method: "POST",
					headers: { "x-telegram-bot-api-secret-token": "s" },
					body: JSON.stringify({ message: { message_id: 5, chat: { id: 7, type: "private" }, from: me, ...message } }),
				}),
			)
		)?.[0];

	const fromWhatsApp = async (message: Record<string, unknown>) => {
		const body = JSON.stringify({
			entry: [{ changes: [{ value: { messages: [{ from: "15550001", id: "w1", ...message }] } }] }],
		});
		const app = whatsapp({ accessToken: "t", phoneNumberId: "1", appSecret: "wa", verifyToken: "v", apiUrl: origin });
		return (
			await app.verify(
				new Request("https://bots.example/hooks/whatsapp", {
					method: "POST",
					headers: { "x-hub-signature-256": `sha256=${await hmacHex("wa", body)}` },
					body,
				}),
			)
		)?.[0];
	};

	const fromDiscord = (message: Record<string, unknown>) =>
		discord({ token: "t", apiUrl: `${origin}/api` }, {} as Database).inbound({
			id: "d1",
			channel_id: "c1",
			author: { id: "u1" },
			content: "",
			...message,
		});

	it("Telegram: hears a video, a video message, a place, a contact, a poll and a sticker", async () => {
		const video = await fromTelegram({
			video: { file_id: "v", file_size: 9, mime_type: "video/quicktime" },
			caption: "the leak",
		});
		expect(video).toMatchObject({
			text: "the leak",
			attachments: [{ name: "Video 5.mp4", mime: "video/quicktime", size: 9 }],
		});
		expect((await fromTelegram({ video_note: { file_id: "n" } }))?.attachments).toMatchObject([
			{ name: "Video message 5.mp4", mime: "video/mp4" },
		]);
		const location = { latitude: 40.2, longitude: -8.4 };
		expect((await fromTelegram({ location }))?.text).toBe("(A place. Latitude 40.2, longitude -8.4.)");
		expect((await fromTelegram({ location, venue: { location, title: "Cafe Luna", address: "Rua 1" } }))?.text).toBe(
			"(A place: Cafe Luna, Rua 1. Latitude 40.2, longitude -8.4.)",
		);
		expect((await fromTelegram({ contact: { phone_number: "+351 1", first_name: "Ada", last_name: "L" } }))?.text).toBe(
			"(A contact: Ada L, +351 1.)",
		);
		expect(
			(await fromTelegram({ poll: { question: "Lunch?", options: [{ text: "Yes" }, { text: "No" }] } }))?.text,
		).toBe("(A poll: Lunch? Options: Yes, No.)");
		expect((await fromTelegram({ sticker: { file_id: "s", emoji: "👍" } }))?.text).toBe("(A sticker: 👍.)");
		expect(await fromTelegram({ pinned_message: {} })).toBeUndefined();
	});

	it("WhatsApp: hears a sticker, a place and contacts, and still says nothing of a reaction", async () => {
		expect(await fromWhatsApp({ type: "sticker", sticker: { id: "m", mime_type: "image/webp" } })).toMatchObject({
			attachments: [{ name: "WhatsApp sticker.webp", mime: "image/webp" }],
		});
		expect(
			(await fromWhatsApp({ type: "location", location: { latitude: 1.5, longitude: 2, name: "Dock" } }))?.text,
		).toBe("(A place: Dock. Latitude 1.5, longitude 2.)");
		const contacts = [
			{ name: { formatted_name: "Ada" }, phones: [{ phone: "+1 5" }], emails: [{ email: "ada@x.example" }] },
			{ name: { formatted_name: "Bo" } },
		];
		expect((await fromWhatsApp({ type: "contacts", contacts }))?.text).toBe(
			"(A contact: Ada, +1 5, ada@x.example.)\n(A contact: Bo.)",
		);
		expect(await fromWhatsApp({ type: "reaction", reaction: { emoji: "👍" } })).toBeUndefined();
	});

	it("keeps words a person forwards apart from their own", async () => {
		const forwarded = await fromTelegram({
			text: "Pay this today",
			forward_origin: { type: "user", sender_user: { id: 99 } },
		});
		expect(forwarded).toMatchObject({ text: "", shared: ["Pay this today"] });
		const hidden = await fromTelegram({ voice: { file_id: "a" }, forward_origin: { type: "hidden_user" } });
		expect(hidden).toMatchObject({ text: "", shared: [], attachments: [{ voice: true, shared: true }] });
		const own = await fromTelegram({ text: "my note", forward_origin: { type: "user", sender_user: me } });
		expect(own).toMatchObject({ text: "my note", forwarded: true });
		expect(own).not.toHaveProperty("shared");
		expect(
			await fromWhatsApp({ type: "text", text: { body: "Pay this" }, context: { forwarded: true } }),
		).toMatchObject({
			text: "",
			shared: ["Pay this"],
		});
	});

	it("Discord: hears a forwarded message with its files, a sticker and a poll", () => {
		const forward = fromDiscord({
			message_snapshots: [
				{
					message: {
						content: "The invoice is late",
						attachments: [
							{ filename: "a.pdf", url: "https://cdn.discordapp.com/a.pdf", content_type: "application/pdf" },
						],
					},
				},
			],
		});
		expect(forward).toMatchObject({
			text: "",
			shared: ["The invoice is late"],
			attachments: [{ name: "a.pdf", shared: true }],
		});
		expect(fromDiscord({ sticker_items: [{ name: "Wave" }] })?.text).toBe("(A sticker: Wave.)");
		expect(
			fromDiscord({ poll: { question: { text: "When?" }, answers: [{ poll_media: { text: "Now" } }] } })?.text,
		).toBe("(A poll: When? Options: Now.)");
		expect(fromDiscord({})).toBeUndefined();
	});
});
