import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";

export interface Sent {
	app: "discord" | "whatsapp" | "teams" | "googlechat" | "imessage";
	to: string;
	text: string;
	body: Record<string, unknown>;
}

const read = (request: IncomingMessage) =>
	new Promise<string>((resolve) => {
		let body = "";
		request.on("data", (chunk) => (body += chunk));
		request.on("end", () => resolve(body));
	});

export const BOT_APP_ID = "test-teams-app";
export const CHAT_AUDIENCE = "123456789012";
export const ADDON_AUDIENCE = "https://bots.test/hooks/googlechat";
export const DISCORD_BOT_ID = "900000000000000001";
export const BLUEBUBBLES_PASSWORD = "bb-test-password";
export const PHOTON_KEY = "pho_sk_test";
const PHOTON_SECRET = `whsec_${Buffer.from("photon-test-signing-key").toString("base64")}`;

export async function photonSigned(body: string): Promise<Record<string, string>> {
	const id = `msg_${crypto.randomUUID()}`;
	const timestamp = String(Math.floor(Date.now() / 1000));
	const key = await crypto.subtle.importKey("raw", Buffer.from("photon-test-signing-key"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	const signature = Buffer.from(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${timestamp}.${body}`))).toString("base64");
	return { "content-type": "application/json", "webhook-id": id, "webhook-timestamp": timestamp, "webhook-signature": `v1,${signature}` };
}

export async function startChatApps() {
	const uploaded = new Set<string>();
	const keys = (await crypto.subtle.generateKey(
		{ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
		true,
		["sign", "verify"],
	)) as CryptoKeyPair;
	const jwk = { ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid: "test-key", alg: "RS256", use: "sig" };
	const account = (await crypto.subtle.generateKey(
		{ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
		true,
		["sign", "verify"],
	)) as CryptoKeyPair;
	const pkcs8 = Buffer.from(await crypto.subtle.exportKey("pkcs8", account.privateKey)).toString("base64");
	const sent: Sent[] = [];
	const typing: Pick<Sent, "app" | "to">[] = [];
	const webhooks: string[] = [];
	const tokens: string[] = [];
	let origin = "";
	const json = (response: import("node:http").ServerResponse, status: number, body: unknown) =>
		response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

	const server = createServer(async (request, response) => {
		const url = new URL(request.url ?? "/", origin);
		const path = url.pathname;
		const body = request.method === "POST" ? await read(request) : "";
		const parsed = () => (body ? (JSON.parse(body) as Record<string, unknown>) : {});
		if (path === "/jwks") return json(response, 200, { keys: [jwk] });
		if (path === "/openid") return json(response, 200, { issuer: "https://api.botframework.com", jwks_uri: `${origin}/jwks` });
		if (path === "/token") {
			tokens.push(body);
			return json(response, 200, { access_token: `token-${tokens.length}`, expires_in: 3600 });
		}
		if (path === "/discord/users/@me/channels") return json(response, 200, { id: `dmchan-${(parsed() as { recipient_id: string }).recipient_id}` });
		const discordPost = /^\/discord\/channels\/([^/]+)\/messages$/.exec(path);
		if (discordPost) {
			const message = parsed() as { content?: string };
			sent.push({ app: "discord", to: discordPost[1]!, text: message.content ?? "", body: message });
			return json(response, 200, { id: `dmsg-${sent.length}` });
		}
		const discordTyping = /^\/discord\/channels\/([^/]+)\/typing$/.exec(path);
		if (discordTyping) {
			typing.push({ app: "discord", to: discordTyping[1]! });
			return void response.writeHead(204).end();
		}
		const media = /^\/graph\/(media-[^/]+)$/.exec(path);
		if (media) return request.headers.authorization === "Bearer wa-token" ? json(response, 200, { url: `${origin}/graph-files/${media[1]}` }) : json(response, 401, {});
		if (path.startsWith("/teams/v3/attachments/") || path.startsWith("/chat/v1/media/")) {
			if (!request.headers.authorization?.startsWith("Bearer token-")) return json(response, 401, {});
			return void response.writeHead(200, { "content-type": "application/octet-stream" }).end(Buffer.from(`bytes of ${path}`));
		}
		if (path.startsWith("/teams-files/")) return void response.writeHead(200).end(Buffer.from(`bytes of ${path}`));
		if (path.startsWith("/graph-files/") || path.startsWith("/discord-files/")) {
			if (path.startsWith("/graph-files/") && request.headers.authorization !== "Bearer wa-token") return json(response, 401, {});
			return void response.writeHead(200, { "content-type": "application/octet-stream" }).end(Buffer.from(`bytes of ${path}`));
		}
		const wa = /^\/graph\/([^/]+)\/messages$/.exec(path);
		if (wa) {
			const message = parsed() as { to: string; text?: { body?: string }; interactive?: { body?: { text?: string } }; typing_indicator?: { type: string }; status?: string; message_id?: string };
			if (message.typing_indicator) {
				if (message.status !== "read" || message.typing_indicator.type !== "text") return json(response, 400, {});
				typing.push({ app: "whatsapp", to: message.message_id ?? "" });
				return json(response, 200, { success: true });
			}
			sent.push({ app: "whatsapp", to: message.to, text: message.text?.body ?? message.interactive?.body?.text ?? "", body: message });
			return json(response, 200, { messages: [{ id: `wamid.${sent.length}` }] });
		}
		const teams = /^\/teams\/v3\/conversations\/([^/]+)\/activities$/.exec(path);
		if (teams) {
			if (!request.headers.authorization?.startsWith("Bearer token-")) return json(response, 401, {});
			const activity = parsed() as { type?: string; text?: string };
			if (activity.type === "typing") {
				typing.push({ app: "teams", to: decodeURIComponent(teams[1]!) });
				return json(response, 200, { id: "typing" });
			}
			sent.push({ app: "teams", to: decodeURIComponent(teams[1]!), text: activity.text ?? "", body: activity });
			return json(response, 200, { id: `act-${sent.length}` });
		}
		const chat = /^\/chat\/v1\/(spaces\/[^/]+)\/messages$/.exec(path);
		if (chat) {
			if (!request.headers.authorization?.startsWith("Bearer token-")) return json(response, 401, {});
			const message = parsed() as { text?: string };
			sent.push({ app: "googlechat", to: chat[1]!, text: message.text ?? "", body: message });
			return json(response, 200, { name: `${chat[1]}/messages/m${sent.length}` });
		}
		const photonFile = /^\/photon\/v1\/projects\/[^/]+\/attachments\/([^/]+)(\/content)?$/.exec(path);
		if (photonFile) {
			if (request.headers.authorization !== `Bearer ${PHOTON_KEY}`) return json(response, 401, { title: "Unauthorized" });
			if (photonFile[1]!.includes("photo") && !uploaded.has(path)) {
				uploaded.add(path);
				return void response.writeHead(409, { "retry-after": "1" }).end(JSON.stringify({ code: "ATTACHMENT_NOT_READY" }));
			}
			if (photonFile[2]) return void response.writeHead(200, { "content-type": "image/jpeg" }).end(Buffer.from(`bytes of ${path}`));
			const voice = photonFile[1]!.includes("voice");
			return json(response, 200, { id: photonFile[1], contentType: voice ? "audio/x-caf" : "image/jpeg", sizeBytes: 40, ...(voice ? {} : { filename: "IMG_1.jpeg" }) });
		}
		const photonPath = /^\/photon\/v1\/projects\/([^/]+)\/(webhooks\/destinations|messages)$/.exec(path);
		if (photonPath) {
			if (request.headers.authorization !== `Bearer ${PHOTON_KEY}`) return json(response, 401, { title: "Unauthorized" });
			if (photonPath[2] === "webhooks/destinations") {
				webhooks.push((parsed() as { url: string }).url);
				return json(response, 201, { id: "pho_whd_1", signingSecret: PHOTON_SECRET });
			}
			const message = parsed() as { spaceId: string; content: { text?: string; reaction?: string } };
			sent.push({ app: "imessage", to: message.spaceId, text: message.content.text ?? message.content.reaction ?? "", body: message });
			return json(response, 202, { id: `pho_msg_${sent.length}`, status: "accepted" });
		}
		if (path.startsWith("/bb/api/v1/")) {
			if (url.searchParams.get("password") !== BLUEBUBBLES_PASSWORD) return json(response, 401, { message: "Unauthorized" });
			if (path === "/bb/api/v1/ping") return json(response, 200, { status: 200, message: "pong" });
			if (/^\/bb\/api\/v1\/attachment\/[^/]+\/download$/.test(path))
				return void response.writeHead(200).end(Buffer.from(`bytes of ${path}`));
			if (path === "/bb/api/v1/webhook") {
				webhooks.push((parsed() as { url: string }).url);
				return json(response, 200, { status: 200 });
			}
			if (path === "/bb/api/v1/message/text") {
				const message = parsed() as { chatGuid: string; message: string };
				sent.push({ app: "imessage", to: message.chatGuid, text: message.message, body: message });
				return json(response, 200, { status: 200 });
			}
		}
		return json(response, 404, { error: "not found" });
	});
	const gateway = new WebSocketServer({ noServer: true });
	const sockets = new Set<WebSocket>();
	let sequence = 0;
	server.on("upgrade", (request, socket, head) =>
		gateway.handleUpgrade(request, socket, head, (ws) => {
			sockets.add(ws);
			ws.on("close", () => sockets.delete(ws));
			ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 }, s: null, t: null }));
			ws.on("message", (raw) => {
				const payload = JSON.parse(String(raw)) as { op: number };
				if (payload.op === 1) ws.send(JSON.stringify({ op: 11, d: null, s: null, t: null }));
				if (payload.op === 2)
					ws.send(
						JSON.stringify({
							op: 0,
							t: "READY",
							s: ++sequence,
							d: { session_id: "s1", resume_gateway_url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`, user: { id: DISCORD_BOT_ID } },
						}),
					);
			});
		}),
	);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

	const sign = async (claims: Record<string, unknown>) => {
		const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
		const now = Math.floor(Date.now() / 1000);
		const unsigned = `${part({ alg: "RS256", kid: "test-key", typ: "JWT" })}.${part({ iat: now, nbf: now - 5, exp: now + 600, ...claims })}`;
		const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keys.privateKey, new TextEncoder().encode(unsigned));
		return `${unsigned}.${Buffer.from(signature).toString("base64url")}`;
	};

	return {
		url: origin,
		sent,
		typing,
		webhooks,
		sign,
		settings: {
			photonApiUrl: `${origin}/photon/v1`,
			discord: { token: "discord-test-token", apiUrl: `${origin}/discord`, gatewayUrl: `ws://127.0.0.1:${(server.address() as AddressInfo).port}` },
			whatsapp: { accessToken: "wa-token", phoneNumberId: "15550001", appSecret: "wa-secret", verifyToken: "wa-verify", apiUrl: `${origin}/graph` },
			teams: { appId: BOT_APP_ID, appPassword: "teams-password", openIdUrl: `${origin}/openid`, tokenUrl: `${origin}/token` },
			googleChat: {
				audiences: [CHAT_AUDIENCE, ADDON_AUDIENCE],
				projectNumber: CHAT_AUDIENCE,
				googleJwksUrl: `${origin}/jwks`,
				serviceAccount: { client_email: "bots@test.iam.gserviceaccount.com", private_key: `-----BEGIN PRIVATE KEY-----\n${pkcs8}\n-----END PRIVATE KEY-----\n` },
				jwksUrl: `${origin}/jwks`,
				apiUrl: `${origin}/chat/v1`,
				tokenUrl: `${origin}/token`,
			},
		},
		discordMessage(message: Record<string, unknown>) {
			for (const socket of sockets) socket.send(JSON.stringify({ op: 0, t: "MESSAGE_CREATE", s: ++sequence, d: message }));
		},
		gatewayConnections: () => sockets.size,
		async close() {
			for (const socket of sockets) socket.terminate();
			gateway.close();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}
