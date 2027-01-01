import { withoutRoomNotes } from "@heygofer/core/threads";
import { hmacHex } from "@heygofer/core/auth";
import { testServerUrl } from "@heygofer/db/testing";
import type { Channels } from "@heygofer/protocol";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { accountWithBot, type ApiHarness, type Browser, openApiHarness } from "./support/api-harness.ts";
import { ADDON_AUDIENCE, BLUEBUBBLES_PASSWORD, BOT_APP_ID, CHAT_AUDIENCE, DISCORD_BOT_ID, PHOTON_KEY, photonSigned, startChatApps } from "./support/chat-apps-emulator.ts";

describe.skipIf(!testServerUrl)("chat apps", () => {
	let harness: ApiHarness;
	let apps: Awaited<ReturnType<typeof startChatApps>>;
	let front = "";

	beforeAll(async () => {
		harness = await openApiHarness();
		apps = await startChatApps();
		const channels = { slack: {}, ...apps.settings };
		front = (await harness.start({ idleMs: 30_000, channels })).base;
		await harness.start({ idleMs: 30_000, channels });
	}, 180_000);

	afterAll(async () => {
		await harness?.close();
		await apps?.close();
	});

	const models = (path: string) => `${harness.models.url.replace(/\/v1$/, "")}${path}`;
	const answering = (bot: string, replies: (string | { text: string; delayMs: number } | { tool: string; args: Record<string, unknown> })[]) => harness.models.script({ forBot: { [bot]: replies } });
	const userMessages = async (bot: string) =>
		((await (await fetch(models("/__requests"))).json()) as { requests: { bot?: string; user: string }[] }).requests.filter((r) => r.bot === bot).map((r) => withoutRoomNotes(r.user));
	const code = async (client: Browser, app: string) =>
		((await (await client.post(`/api/channels/apps/${app}/code`, {})).json()) as { code: string }).code;
	const sentTo = (app: string, to: string) => apps.sent.filter((one) => one.app === app && one.to === to).map((one) => one.text);

	const typing = (app: string) => apps.typing.filter((one) => one.app === app).map((one) => one.to);

	it("lists the apps set up here, with where each code goes", async () => {
		const { client } = await accountWithBot(front, "Lister");
		const channels = (await (await client.get("/api/channels")).json()) as Channels;
		expect(channels.chatApps?.map((app) => app.id)).toEqual(["discord", "whatsapp", "teams", "googlechat", "imessage"]);
		expect(channels.chatApps?.find((app) => app.id === "whatsapp")?.how).toMatch(/WhatsApp/);
	});

	it("Discord: links a DM by code over the gateway, answers there, and in a server channel hears only mentions", async () => {
		const { client } = await accountWithBot(front, "Disco");
		await answering("Disco", [{ text: "hi from discord", delayMs: 2_000 }, "on it in the channel"]);
		await expect.poll(() => apps.gatewayConnections(), { timeout: 15_000 }).toBe(1);
		const dmCode = await code(client, "discord");
		apps.discordMessage({ id: "m1", channel_id: "c-dm-1", author: { id: "u-owner" }, content: dmCode });
		await expect.poll(() => sentTo("discord", "c-dm-1"), { timeout: 15_000 }).toEqual([expect.stringMatching(/^Linked/)]);
		apps.discordMessage({ id: "m2", channel_id: "c-dm-1", author: { id: "u-owner" }, content: "hello bot" });
		await expect.poll(() => userMessages("Disco"), { timeout: 20_000 }).toContain("hello bot");
		await expect.poll(() => sentTo("discord", "c-dm-1"), { timeout: 20_000 }).toContain("hi from discord");
		const reply = apps.sent.find((one) => one.text === "hi from discord")!;
		expect(reply.body).toMatchObject({ message_reference: { message_id: "m2" }, allowed_mentions: { parse: [] } });
		expect(typing("discord")).toContain("c-dm-1");

		const roomCode = await code(client, "discord");
		apps.discordMessage({ id: "g1", channel_id: "g-chan", guild_id: "guild", author: { id: "u-owner" }, content: `<@${DISCORD_BOT_ID}> ${roomCode}`, mentions: [{ id: DISCORD_BOT_ID }] });
		await expect.poll(() => sentTo("discord", "g-chan"), { timeout: 15_000 }).toEqual([expect.stringMatching(/^Linked\. Mention me/)]);
		apps.discordMessage({ id: "g2", channel_id: "g-chan", guild_id: "guild", author: { id: "u-other" }, content: "chatting among ourselves" });
		apps.discordMessage({ id: "g3", channel_id: "g-chan", guild_id: "guild", author: { id: "u-other" }, content: `<@${DISCORD_BOT_ID}> what's the plan?`, mentions: [{ id: DISCORD_BOT_ID }] });
		await expect.poll(async () => (await userMessages("Disco")).at(-1), { timeout: 20_000 }).toMatch(/outside text from Discord[\s\S]*what's the plan\?/);
		expect((await userMessages("Disco")).some((text) => text.includes("chatting among ourselves"))).toBe(false);
		await expect.poll(() => sentTo("discord", "g-chan"), { timeout: 20_000 }).toContain("on it in the channel");
		const links = ((await (await client.get("/api/channels")).json()) as Channels).links.filter((link) => link.channel === "discord");
		expect(links.map((link) => [link.externalId, link.mode ?? "direct"])).toEqual([
			["dm:u-owner", "direct"],
			["g-chan", "mentions"],
		]);
	}, 60_000);

	it("Discord: stops answering another bot after ten messages in a row with no person, until a person writes or the chat is quiet for an hour", async () => {
		const { client, bot } = await accountWithBot(front, "Looper");
		await harness.models.script({ byBot: { Looper: "Noted." } });
		const room = { channel_id: "g-loop", guild_id: "guild" };
		const mentions = [{ id: DISCORD_BOT_ID }];
		const asked = async () => (await userMessages("Looper")).filter((text) => /bot says|person says/.test(text)).map((text) => /(bot|person) says \d+/.exec(text)![0]);
		const botSays = (count: number) => apps.discordMessage({ ...room, id: `lb${count}`, author: { id: "u-rival", bot: true }, content: `bot says ${count}`, mentions: [], referenced_message: { author: { id: DISCORD_BOT_ID } } });
		const personSays = (count: number) => apps.discordMessage({ ...room, id: `lp${count}`, author: { id: "u-other" }, content: `<@${DISCORD_BOT_ID}> person says ${count}`, mentions });
		apps.discordMessage({ ...room, id: "l0", author: { id: "u-owner-loop" }, content: `<@${DISCORD_BOT_ID}> ${await code(client, "discord")}`, mentions });
		await expect.poll(() => sentTo("discord", "g-loop"), { timeout: 15_000 }).toEqual([expect.stringMatching(/^Linked/)]);

		for (let count = 1; count <= 10; count++) {
			botSays(count);
			await expect.poll(asked, { timeout: 20_000 }).toContain(`bot says ${count}`);
		}
		const stopped = async () => (await harness.database.query<{ text: string }>("SELECT entry->>'text' AS text FROM host_entries WHERE bot_id = $1 AND entry->>'text' LIKE '%other bots%'", [bot.id])).rows.map((row) => row.text);
		botSays(10);
		await new Promise((resolve) => setTimeout(resolve, 1_500));
		expect(await stopped()).toEqual([]);
		botSays(11);
		botSays(12);
		await expect.poll(stopped, { timeout: 10_000 }).toEqual(["Looper stopped answering other bots in a Discord chat: they wrote to it 10 times in a row and no person did. It answers them again when a person writes to it there, or after an hour of quiet."]);
		await new Promise((resolve) => setTimeout(resolve, 1_500));
		expect(await asked()).not.toContain("bot says 11");

		personSays(13);
		await expect.poll(asked, { timeout: 20_000 }).toContain("person says 13");
		botSays(14);
		await expect.poll(asked, { timeout: 20_000 }).toContain("bot says 14");

		await harness.database.query("UPDATE bot_meta SET value = $2 WHERE bot_id = $1 AND key = 'bot_turns:discord:g-loop'", [bot.id, JSON.stringify({ count: 30, at: Date.now() - 61 * 60_000 })]);
		botSays(15);
		await expect.poll(asked, { timeout: 20_000 }).toContain("bot says 15");
	}, 120_000);

	it("Discord: when the model fails, the chat gets the backup's answer, or a short note when there is no backup", async () => {
		const { client } = await accountWithBot(front, "Failer");
		await expect.poll(() => apps.gatewayConnections(), { timeout: 15_000 }).toBeGreaterThan(0);
		apps.discordMessage({ id: "f0", channel_id: "c-fail", author: { id: "u-failer" }, content: await code(client, "discord") });
		await expect.poll(() => sentTo("discord", "c-fail"), { timeout: 15_000 }).toEqual([expect.stringMatching(/^Linked/)]);

		await harness.models.script({ forBot: { Failer: [{ error: "402 This request requires more credits" }] } });
		apps.discordMessage({ id: "f1", channel_id: "c-fail", author: { id: "u-failer" }, content: "name a bakery" });
		await expect.poll(() => sentTo("discord", "c-fail").at(-1), { timeout: 30_000 }).toBe("Failer couldn't answer just now. Try again in a moment.");
		expect(sentTo("discord", "c-fail").join("\n")).not.toContain("credits");

		await client.put("/api/settings/backup-models", { models: [{ provider: "fake", modelId: "fake-fast" }] });
		await harness.models.script({ forBot: { Failer: [{ error: "402 This request requires more credits" }, "Wheel & Whisk."] } });
		apps.discordMessage({ id: "f2", channel_id: "c-fail", author: { id: "u-failer" }, content: "name another bakery" });
		await expect.poll(() => sentTo("discord", "c-fail").at(-1), { timeout: 30_000 }).toBe("Wheel & Whisk.");
		expect(sentTo("discord", "c-fail").filter((text) => text.includes("couldn't answer"))).toHaveLength(1);
	}, 90_000);

	it("WhatsApp: answers Meta's webhook check, refuses an unsigned delivery, links by code and replies", async () => {
		const { client } = await accountWithBot(front, "Whats");
		await answering("Whats", [{ text: "*Sure*, done.", delayMs: 2_000 }]);
		expect(await (await fetch(`${front}/hooks/whatsapp?hub.mode=subscribe&hub.verify_token=wa-verify&hub.challenge=abc123`)).text()).toBe("abc123");
		expect((await fetch(`${front}/hooks/whatsapp?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=abc123`)).status).toBe(403);
		const deliver = async (text: string, id: string, signature?: string) => {
			const body = JSON.stringify({ entry: [{ changes: [{ value: { messages: [{ from: "15551234567", id, type: "text", text: { body: text } }] } }] }] });
			return fetch(`${front}/hooks/whatsapp`, {
				method: "POST",
				headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${signature ?? (await hmacHex("wa-secret", body))}` },
				body,
			});
		};
		expect((await deliver("hello", "w0", "00ff")).status).toBe(401);
		expect((await deliver(await code(client, "whatsapp"), "w1")).status).toBe(200);
		expect(sentTo("whatsapp", "15551234567")).toEqual([expect.stringMatching(/^Linked/)]);
		await deliver("Can you **confirm** the booking?", "w2");
		await expect.poll(() => userMessages("Whats"), { timeout: 20_000 }).toContain("Can you **confirm** the booking?");
		await expect.poll(() => sentTo("whatsapp", "15551234567"), { timeout: 20_000 }).toContain("*Sure*, done.");
		expect(apps.sent.findLast((one) => one.app === "whatsapp")?.body).toMatchObject({ messaging_product: "whatsapp", context: { message_id: "w2" } });
		expect(typing("whatsapp")).toContain("w2");
	}, 60_000);

	it("WhatsApp: a question's choices go out as reply buttons, and a tap answers it", async () => {
		const { client, bot } = await accountWithBot(front, "Watap");
		await answering("Watap", [{ tool: "ask_owner", args: { question: "Which city?", choices: ["Paris", "Rome"] } }, "", "Rome it is."]);
		const deliver = async (message: Record<string, unknown>) => {
			const body = JSON.stringify({ entry: [{ changes: [{ value: { messages: [{ from: "15557654321", ...message }] } }] }] });
			return fetch(`${front}/hooks/whatsapp`, { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${await hmacHex("wa-secret", body)}` }, body });
		};
		await deliver({ id: "q1", type: "text", text: { body: await code(client, "whatsapp") } });
		await deliver({ id: "q2", type: "text", text: { body: "Book me a trip" } });
		const asked = () => apps.sent.find((one) => one.app === "whatsapp" && one.to === "15557654321" && one.text.startsWith("Which city?"));
		await expect.poll(asked, { timeout: 20_000 }).toBeDefined();
		expect(asked()!.body).toMatchObject({
			type: "interactive",
			interactive: { type: "button", action: { buttons: [{ reply: { id: expect.stringMatching(/^0:card-/), title: "Paris" } }, { reply: { id: expect.stringMatching(/^1:card-/), title: "Rome" } }] } },
		});
		expect((await deliver({ id: "q3", type: "interactive", interactive: { type: "button_reply", button_reply: { id: "Rome", title: "Rome" } } })).status).toBe(200);
		await expect.poll(() => sentTo("whatsapp", "15557654321"), { timeout: 30_000 }).toContain("Rome it is.");
		const card = await harness.database.query<{ answer: string }>("SELECT entry->'card'->>'answer' AS answer FROM host_entries WHERE bot_id = $1 AND entry->'card'->>'type' = 'question'", [bot.id]);
		expect(card.rows[0]?.answer).toBe("Rome");
	}, 60_000);

	it("WhatsApp and Discord: a picture with its caption and a voice note reach the bot as attachments of the message", async () => {
		const { client, accountId, bot } = await accountWithBot(front, "Filer");
		await answering("Filer", ["got it", "got the voice note", "got the file"]);
		const deliver = async (message: Record<string, unknown>) => {
			const body = JSON.stringify({ entry: [{ changes: [{ value: { messages: [{ from: "15559876543", ...message }] } }] }] });
			return fetch(`${front}/hooks/whatsapp`, { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${await hmacHex("wa-secret", body)}` }, body });
		};
		await deliver({ id: "f1", type: "text", text: { body: await code(client, "whatsapp") } });
		expect((await deliver({ id: "f2", type: "image", image: { id: "media-1", mime_type: "image/jpeg", caption: "is this the right receipt?" } })).status).toBe(200);
		await expect.poll(async () => (await userMessages("Filer")).at(-1) ?? "", { timeout: 20_000 }).toContain("is this the right receipt?");
		expect((await userMessages("Filer")).at(-1)).toMatch(/<attachments>.*WhatsApp image\.jpeg/);
		await deliver({ id: "f3", type: "audio", audio: { id: "media-2", mime_type: "audio/ogg; codecs=opus", voice: true } });
		await expect.poll(async () => (await userMessages("Filer")).at(-1) ?? "", { timeout: 20_000 }).toMatch(/voice note, library file \S+, that could not be transcribed/);
		await expect.poll(() => apps.gatewayConnections(), { timeout: 15_000 }).toBe(1);
		apps.discordMessage({ id: "fd1", channel_id: "c-dm-files", author: { id: "u-filer" }, content: await code(client, "discord") });
		await expect.poll(() => sentTo("discord", "c-dm-files"), { timeout: 15_000 }).toEqual([expect.stringMatching(/^Linked/)]);
		apps.discordMessage({ id: "fd2", channel_id: "c-dm-files", author: { id: "u-filer" }, content: "", attachments: [{ filename: "notes.txt", url: `${apps.url}/discord-files/notes.txt`, size: 30, content_type: "text/plain" }] });
		await expect.poll(async () => (await userMessages("Filer")).at(-1) ?? "", { timeout: 20_000 }).toContain("bytes of /discord-files/notes.txt");
		const kept = await harness.database.query<{ name: string }>("SELECT name FROM files WHERE account_id = $1 AND bot_id = $2 AND kind = 'attachment' ORDER BY created_at", [accountId, bot.id]);
		expect(kept.rows.map((row) => row.name)).toEqual(["WhatsApp image.jpeg", "Voice note.ogg", "notes.txt"]);
	}, 90_000);

	it("Teams: checks the Bot Framework's signature and service address, links a personal chat, and replies in markdown", async () => {
		const { client, bot } = await accountWithBot(front, "Teamy");
		await answering("Teamy", [{ text: "Here is **the plan**.", delayMs: 2_000 }, "Got the files."]);
		const serviceUrl = `${apps.url}/teams/`;
		const activity = (text: string, id: string) => ({
			type: "message",
			id,
			text,
			serviceUrl,
			from: { id: "29:owner", aadObjectId: "aad-owner" },
			recipient: { id: "28:bot" },
			conversation: { id: "a:personal-1", conversationType: "personal" },
		});
		const post = async (body: unknown, claims: Record<string, unknown> = {}) =>
			fetch(`${front}/hooks/teams`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${await apps.sign({ iss: "https://api.botframework.com", aud: BOT_APP_ID, serviceurl: serviceUrl, ...claims })}`,
				},
				body: JSON.stringify(body),
			});
		expect((await post(activity("hi", "t0"), { aud: "someone-else" })).status).toBe(401);
		expect((await post(activity("hi", "t0"), { serviceurl: "https://evil.example/" })).status).toBe(401);
		expect((await fetch(`${front}/hooks/teams`, { method: "POST", body: JSON.stringify(activity("hi", "t0")) })).status).toBe(401);
		expect((await post(activity(await code(client, "teams"), "t1"))).status).toBe(200);
		expect(sentTo("teams", "a:personal-1")).toEqual([expect.stringMatching(/^Linked/)]);
		await post(activity("What's next?", "t2"));
		await expect.poll(() => sentTo("teams", "a:personal-1"), { timeout: 20_000 }).toContain("Here is **the plan**.");
		expect(apps.sent.findLast((one) => one.app === "teams")?.body).toMatchObject({ type: "message", textFormat: "markdown", replyToId: "t2" });
		expect(typing("teams")).toContain("a:personal-1");
		const links = ((await (await client.get("/api/channels")).json()) as Channels).links;
		expect(links.find((link) => link.channel === "teams")?.externalId).toBe("user:aad-owner");
		await post({
			...activity("", "t3"),
			attachments: [
				{ contentType: "application/vnd.microsoft.teams.file.download.info", name: "plan.txt", content: { downloadUrl: `${apps.url}/teams-files/plan.txt`, fileType: "txt" } },
				{ contentType: "image/png", contentUrl: `${serviceUrl}v3/attachments/img-1/views/original`, name: "whiteboard.png" },
				{ contentType: "text/html", content: "<p></p>" },
			],
		});
		await expect.poll(async () => (await userMessages("Teamy")).at(-1) ?? "", { timeout: 20_000 }).toContain("bytes of /teams-files/plan.txt");
		expect((await userMessages("Teamy")).at(-1)).toMatch(/whiteboard\.png/);
		const teamsFiles = await harness.database.query<{ name: string }>("SELECT name FROM files WHERE bot_id = $1 AND kind = 'attachment' ORDER BY created_at", [bot.id]);
		expect(teamsFiles.rows.map((row) => row.name)).toEqual(["plan.txt", "whiteboard.png"]);
	}, 60_000);

	it("Google Chat: checks Google's signature for the project, links a direct message, and replies as the app", async () => {
		const { client, bot } = await accountWithBot(front, "Chatty");
		await answering("Chatty", ["Noted for Friday.", "Got the receipt."]);
		const event = (text: string, id: string) => ({
			type: "MESSAGE",
			message: { name: `spaces/DM1/messages/${id}`, text, argumentText: text, sender: { name: "users/42", type: "HUMAN" } },
			space: { name: "spaces/DM1", type: "DM", spaceType: "DIRECT_MESSAGE" },
		});
		const post = async (body: unknown, claims: Record<string, unknown> = {}) =>
			fetch(`${front}/hooks/googlechat`, {
				method: "POST",
				headers: { "content-type": "application/json", authorization: `Bearer ${await apps.sign({ iss: "chat@system.gserviceaccount.com", aud: CHAT_AUDIENCE, ...claims })}` },
				body: JSON.stringify(body),
			});
		expect((await post(event("hi", "0"), { iss: "someone@example.com" })).status).toBe(401);
		expect((await post(event(await code(client, "googlechat"), "1"))).status).toBe(200);
		expect(sentTo("googlechat", "spaces/DM1")).toEqual([expect.stringMatching(/^Linked/)]);
		await post(event("Remind me on Friday", "2"));
		await expect.poll(() => sentTo("googlechat", "spaces/DM1"), { timeout: 20_000 }).toContain("Noted for Friday.");
		const upload = event("", "3");
		await post({
			...upload,
			message: {
				...upload.message,
				attachment: [
					{ contentName: "receipt.txt", contentType: "text/plain", source: "UPLOADED_CONTENT", attachmentDataRef: { resourceName: "spaces/DM1/messages/3/attachments/a1" } },
					{ contentName: "Budget", contentType: "application/vnd.google-apps.spreadsheet", source: "DRIVE_FILE", driveDataRef: { driveFileId: "d1" } },
				],
			},
		});
		await expect.poll(async () => (await userMessages("Chatty")).at(-1) ?? "", { timeout: 20_000 }).toContain("bytes of /chat/v1/media/spaces/DM1/messages/3/attachments/a1");
		const chatFiles = await harness.database.query<{ name: string }>("SELECT name FROM files WHERE bot_id = $1 AND kind = 'attachment'", [bot.id]);
		expect(chatFiles.rows.map((row) => row.name)).toEqual(["receipt.txt"]);
	}, 60_000);

	it("Google Chat as a Workspace add-on: takes Google's token only for the project's add-on account", async () => {
		const { client } = await accountWithBot(front, "Addon");
		await answering("Addon", ["Hello from the add-on."]);
		const event = (text: string, id: string) => ({
			chat: {
				user: { name: "users/77", type: "HUMAN" },
				messagePayload: {
					message: { name: `spaces/DM7/messages/${id}`, text, argumentText: text, sender: { name: "users/77", type: "HUMAN" } },
					space: { name: "spaces/DM7", spaceType: "DIRECT_MESSAGE" },
				},
			},
		});
		const post = async (body: unknown, email: string) =>
			fetch(`${front}/hooks/googlechat`, {
				method: "POST",
				headers: { "content-type": "application/json", authorization: `Bearer ${await apps.sign({ iss: "https://accounts.google.com", aud: ADDON_AUDIENCE, email, email_verified: true })}` },
				body: JSON.stringify(body),
			});
		expect((await post(event("hi", "0"), "someone@attacker.iam.gserviceaccount.com")).status).toBe(401);
		const addon = `service-${CHAT_AUDIENCE}@gcp-sa-gsuiteaddons.iam.gserviceaccount.com`;
		expect((await post(event(await code(client, "googlechat"), "1"), addon)).status).toBe(200);
		expect(sentTo("googlechat", "spaces/DM7")).toEqual([expect.stringMatching(/^Linked/)]);
		await post(event("Say hello", "2"), addon);
		await expect.poll(() => sentTo("googlechat", "spaces/DM7"), { timeout: 20_000 }).toContain("Hello from the add-on.");
	}, 60_000);

	it("iMessage: connects the owner's own server, takes only that account's codes, and replies through it", async () => {
		const { client, accountId } = await accountWithBot(front, "Texty");
		await answering("Texty", ["Picked up the milk.", "Got the list."]);
		expect((await client.put("/api/channels/imessage", { url: `${apps.url}/bb`, password: "wrong" })).status).toBe(400);
		const connected = (await (await client.put("/api/channels/imessage", { url: `${apps.url}/bb`, password: BLUEBUBBLES_PASSWORD })).json()) as { webhookUrl: string };
		expect(connected.webhookUrl).toMatch(new RegExp(`/hooks/imessage/${accountId}/[A-Za-z0-9_-]{30,}$`));
		expect(apps.webhooks).toContain(connected.webhookUrl);
		expect(((await (await client.get("/api/channels")).json()) as Channels).imessage).toEqual({ via: "bluebubbles", url: `${apps.url}/bb` });
		const hook = connected.webhookUrl.replace(/^https?:\/\/[^/]+/, front);
		const message = (text: string, guid: string) => ({
			type: "new-message",
			data: { guid, text, isFromMe: false, handle: { address: "+15557654321" }, chats: [{ guid: "iMessage;-;+15557654321", style: 45 }] },
		});
		const post = (url: string, body: unknown) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
		expect((await post(hook.replace(/\/[^/]+$/, "/wrong-secret"), message("hi", "x"))).status).toBe(401);
		const stranger = await accountWithBot(front, "Strange");
		await post(hook, message(await code(stranger.client, "discord"), "s1"));
		expect(((await (await stranger.client.get("/api/channels")).json()) as Channels).links).toEqual([]);
		await post(hook, message(await code(client, "imessage"), "i1"));
		await expect.poll(() => sentTo("imessage", "iMessage;-;+15557654321"), { timeout: 15_000 }).toContain("Send the link code shown in HeyGofer, Settings, Chat apps.");
		await expect.poll(() => sentTo("imessage", "iMessage;-;+15557654321"), { timeout: 15_000 }).toContainEqual(expect.stringMatching(/^Linked\. Your messages here now reach your bots/));
		await post(hook, { type: "new-message", data: { ...message("note to self", "i2").data, isFromMe: true } });
		await post(hook, message("Did you get the milk?", "i3"));
		await expect.poll(() => sentTo("imessage", "iMessage;-;+15557654321"), { timeout: 20_000 }).toContain("Picked up the milk.");
		expect((await userMessages("Texty")).some((text) => text.includes("note to self"))).toBe(false);
		await post(hook, { type: "new-message", data: { ...message("\ufffc", "i4").data, attachments: [{ guid: "att-1", transferName: "list.txt", mimeType: "text/plain", totalBytes: 40 }] } });
		await expect.poll(async () => (await userMessages("Texty")).at(-1) ?? "", { timeout: 20_000 }).toContain("bytes of /bb/api/v1/attachment/att-1/download");
		expect((await userMessages("Texty")).at(-1)).not.toContain("\ufffc");
		expect((await client.delete("/api/channels/imessage")).status).toBe(200);
		const after = (await (await client.get("/api/channels")).json()) as Channels;
		expect(after.imessage).toBeUndefined();
		expect(after.links.filter((link) => link.channel === "imessage")).toEqual([]);
	}, 60_000);

	it("iMessage through Photon: connects a project, takes only signed events, replies and reacts on the owner's line", async () => {
		const { client, accountId } = await accountWithBot(front, "Photo");
		await answering("Photo", ["Picked up the milk.", { tool: "react", args: { emoji: "❤️" } }, "PASS"]);
		expect((await client.put("/api/channels/imessage", { photonProjectId: "pho_prj_test", photonApiKey: "pho_sk_wrong" })).status).toBe(400);
		const connected = (await (await client.put("/api/channels/imessage", { photonProjectId: "pho_prj_test", photonApiKey: PHOTON_KEY })).json()) as { webhookUrl: string };
		expect(connected.webhookUrl).toMatch(new RegExp(`/hooks/imessage/${accountId}/[A-Za-z0-9_-]{30,}$`));
		expect(apps.webhooks).toContain(connected.webhookUrl);
		expect(((await (await client.get("/api/channels")).json()) as Channels).imessage).toEqual({ via: "photon", url: "pho_prj_test" });
		const hook = connected.webhookUrl.replace(/^https?:\/\/[^/]+/, front);
		const event = (text: string, id: string) =>
			JSON.stringify({
				type: "message.received",
				data: { object: { id, space: { id: "pho_spc_1", kind: "direct" }, sentBy: { id: "pho_usr_me", handle: "+15557654321", kind: "human" }, receivedBy: { id: "pho_usr_line", kind: "agent" }, content: { type: "text", format: "plain", text } } },
			});
		const post = async (body: string, signed = true) => fetch(hook, { method: "POST", headers: signed ? await photonSigned(body) : { "content-type": "application/json" }, body });
		expect((await post(event("hi", "pho_msg_x"), false)).status).toBe(401);
		await post(event(await code(client, "imessage"), "pho_msg_1"));
		await expect.poll(() => sentTo("imessage", "pho_spc_1"), { timeout: 15_000 }).toContainEqual(expect.stringMatching(/^Linked\. Your messages here now reach your bots/));
		expect(apps.sent.find((one) => one.to === "pho_spc_1")!.body).toMatchObject({ senderId: "pho_usr_line", content: { type: "text", format: "plain" } });
		await post(event("Did you get the milk?", "pho_msg_2"));
		await expect.poll(() => sentTo("imessage", "pho_spc_1"), { timeout: 20_000 }).toContain("Picked up the milk.");
		await post(event("thanks!", "pho_msg_3"));
		await expect.poll(() => apps.sent.find((one) => one.to === "pho_spc_1" && one.text === "❤️")?.body, { timeout: 20_000 }).toEqual({
			spaceId: "pho_spc_1",
			senderId: "pho_usr_line",
			content: { type: "reaction", reaction: "❤️", kind: "emoji" },
			parentMessageId: "pho_msg_3",
		});
		expect(sentTo("imessage", "pho_spc_1")).not.toContain("PASS");

		await answering("Photo", ["Nice garden.", "Heard you.", "Hello all."]);
		const sends = (content: Record<string, unknown>, id: string, space: Record<string, unknown> = { id: "pho_spc_1", kind: "direct" }, text = "") =>
			post(JSON.stringify({ ...JSON.parse(event(text, id)), data: { object: { ...JSON.parse(event(text, id)).data.object, space, content } } }));
		await sends({ type: "group", parts: [{ type: "attachment", attachmentId: "pho_att_photo" }, { type: "text", format: "xml", text: "what &lt;b&gt; <u>plant</u> is this?" }] }, "pho_msg_4");
		await expect.poll(async () => (await userMessages("Photo")).at(-1) ?? "", { timeout: 20_000 }).toContain("what <b> plant is this?");
		expect((await userMessages("Photo")).at(-1)).toMatch(/<attachments>.*IMG_1\.jpeg/);
		await sends({ type: "voice", attachmentId: "pho_att_voice" }, "pho_msg_5");
		await expect.poll(async () => (await userMessages("Photo")).at(-1) ?? "", { timeout: 20_000 }).toMatch(/voice note, library file \S+, that could not be transcribed/);
		const kept = await harness.database.query<{ name: string; mime: string }>("SELECT name, mime FROM files WHERE account_id = $1 AND kind = 'attachment' ORDER BY created_at", [accountId]);
		expect(kept.rows).toEqual([{ name: "IMG_1.jpeg", mime: "image/jpeg" }, { name: "Voice note.caf", mime: "audio/x-caf" }]);

		const family = { id: "pho_spc_fam", kind: "group", name: "Family" };
		await sends({ type: "text", format: "plain", text: await code(client, "imessage") }, "pho_msg_6", family);
		await expect.poll(() => sentTo("imessage", "pho_spc_fam"), { timeout: 15_000 }).toEqual([expect.stringMatching(/^Linked\. Mention me/)]);
		await sends({ type: "text", format: "plain", text: "@Photo say hello" }, "pho_msg_7", family);
		await expect.poll(async () => (await userMessages("Photo")).at(-1) ?? "", { timeout: 20_000 }).toMatch(/^~~~ outside text from iMessage[\s\S]*say hello/);
		expect((await client.delete("/api/channels/imessage")).status).toBe(200);
	}, 60_000);

	it("iMessage through Photon: answers before a slow photo is read, asks for it again when that fails, and finishes it before the server stops", async () => {
		const quick = await harness.start({ idleMs: 30_000, channels: { slack: {}, ...apps.settings }, imessageAnswerMs: 200 });
		const { client, bot, accountId } = await accountWithBot(quick.base, "Slowpic");
		await harness.models.script({ byBot: { Slowpic: "Nice." } });
		const { webhookUrl } = (await (await client.put("/api/channels/imessage", { photonProjectId: "pho_prj_test", photonApiKey: PHOTON_KEY })).json()) as { webhookUrl: string };
		const query = (text: string, values: unknown[] = []) => harness.database.query(text, values);
		await query("INSERT INTO channel_links (channel, external_chat, account_id, bot_id, mode, created_at) VALUES ('imessage', $1, $2, $3, 'direct', 0)", [`${accountId}/photon:pho_spc_slow`, accountId, bot.id]);
		const photo = async (id: string) => {
			const body = JSON.stringify({
				type: "message.received",
				data: { object: { id, space: { id: "pho_spc_slow", kind: "direct" }, sentBy: { handle: "+15557650000", kind: "human" }, receivedBy: { id: "pho_usr_line" }, content: { type: "attachment", attachmentId: `photo_${id}` } } },
			});
			return fetch(webhookUrl.replace(/^https?:\/\/[^/]+/, quick.base), { method: "POST", headers: await photonSigned(body), body });
		};
		const files = async () => (await query("SELECT 1 FROM files WHERE account_id = $1", [accountId])).rowCount;
		const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
		await query("CREATE FUNCTION no_files() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no room'; END $$");
		await query(`CREATE TRIGGER no_files BEFORE INSERT ON files FOR EACH ROW WHEN (NEW.account_id = '${accountId}') EXECUTE FUNCTION no_files()`);
		try {
			expect((await photo("slow_1")).status).toBe(200);
			expect(sentTo("imessage", "pho_spc_slow")).toEqual([]);
			await expect.poll(() => sentTo("imessage", "pho_spc_slow"), { timeout: 20_000 }).toEqual(["I could not read that message. Please send it again."]);
			await expect.poll(async () => (await query("SELECT entry->>'text' AS text FROM host_entries WHERE bot_id = $1", [bot.id])).rows, { timeout: 10_000 }).toEqual([{ text: "A message in iMessage could not be read, so it got no answer." }]);
		} finally {
			await query("DROP TRIGGER no_files ON files");
			await query("DROP FUNCTION no_files()");
			logged.mockRestore();
		}
		expect((await photo("slow_2")).status).toBe(200);
		expect(await files()).toBe(0);
		await quick.api.stop();
		expect(await files()).toBe(1);
		expect((await query("SELECT hearing_until FROM chat_messages_heard WHERE account_id = $1", [accountId])).rows).toEqual([{ hearing_until: null }]);
	}, 60_000);
});
