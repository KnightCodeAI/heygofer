import { createServer, type IncomingMessage } from "node:http";

export const TELEGRAM_TEST_TOKEN = "123456:test-token";
export const TELEGRAM_TEST_SECRET = "telegram-webhook-secret";
export const PHOTO_REFUSING_CHAT = 9999;

const readBytes = (request: IncomingMessage) =>
	new Promise<Buffer>((resolve) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => resolve(Buffer.concat(chunks)));
	});

const read = (request: IncomingMessage) =>
	new Promise<string>((resolve) => {
		let body = "";
		request.on("data", (chunk) => (body += chunk));
		request.on("end", () => resolve(body));
	});

export async function startTelegram(): Promise<{ url: string; close(): Promise<void> }> {
	const sent: { chat_id: string | number; text: string; reply_parameters?: { message_id: number } }[] = [];
	const photos: { chat_id: string; caption: string; name: string; bytes: number; png: boolean }[] = [];
	const voices: { chat_id: string; name: string; mime: string; body: string }[] = [];
	const reactions: { chat_id: string | number; message_id: number; reaction: { type: string; emoji: string }[] }[] = [];
	const typing: { chat_id: string; at: number }[] = [];
	let nextId = 1000;
	const refusals: number[] = [];
	const files = new Map<string, Buffer>();
	const transcriptions: { auth: string | undefined; bytes: number }[] = [];
	const server = createServer(async (request, response) => {
		const json = (status: number, body: unknown) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
		const url = new URL(request.url ?? "/", "http://telegram");
		if (request.method === "GET" && url.pathname === "/test/sent") return json(200, sent);
		if (request.method === "GET" && url.pathname === "/test/refuse") return json(200, refusals);
		if (request.method === "POST" && url.pathname === "/test/refuse") {
			refusals.push(...(JSON.parse(await read(request)) as number[]));
			return json(200, { ok: true });
		}
		if (url.pathname === `/bot${TELEGRAM_TEST_TOKEN}/sendMessage` && refusals.length) {
			await read(request);
			response.setHeader("retry-after", "0");
			const status = refusals.shift()!;
			return json(status, { ok: status === 200 });
		}
		if (request.method === "GET" && url.pathname === "/test/transcriptions") return json(200, transcriptions);
		if (request.method === "POST" && url.pathname === "/test/file") {
			const { id, base64 } = JSON.parse(await read(request)) as { id: string; base64: string };
			files.set(id, Buffer.from(base64, "base64"));
			return json(200, { ok: true });
		}
		if (url.pathname === `/bot${TELEGRAM_TEST_TOKEN}/getFile`) {
			const id = url.searchParams.get("file_id") ?? "";
			return files.has(id) ? json(200, { ok: true, result: { file_id: id, file_path: `files/${id}` } }) : json(400, { ok: false, description: "Bad Request: wrong file_id" });
		}
		const download = new RegExp(`^/file/bot${TELEGRAM_TEST_TOKEN}/files/(.+)$`).exec(url.pathname);
		if (request.method === "GET" && download) {
			const bytes = files.get(decodeURIComponent(download[1]!));
			return bytes ? response.writeHead(200, { "content-type": "application/octet-stream" }).end(bytes) : json(404, { ok: false });
		}
		if (request.method === "POST" && url.pathname === "/audio/transcriptions") {
			transcriptions.push({ auth: request.headers.authorization, bytes: (await readBytes(request)).length });
			return json(200, { text: "Remind me to call Dana at five." });
		}
		if (request.method === "POST" && url.pathname === "/audio/speech") {
			await readBytes(request);
			return void response.writeHead(200, { "content-type": "audio/mpeg" }).end(Buffer.from("ID3 fake mp3"));
		}
		if (request.method === "GET" && url.pathname === "/test/voices") return json(200, voices);
		if (request.method === "GET" && url.pathname === "/test/typing") return json(200, typing);
		if (request.method === "POST" && url.pathname === `/bot${TELEGRAM_TEST_TOKEN}/sendChatAction`) {
			const body = JSON.parse(await read(request)) as { chat_id: string; action: string };
			if (body.action === "typing") typing.push({ chat_id: String(body.chat_id), at: Date.now() });
			return json(200, { ok: true, result: true });
		}
		if (request.method === "GET" && url.pathname === "/test/reactions") return json(200, reactions);
		if (request.method === "POST" && url.pathname === `/bot${TELEGRAM_TEST_TOKEN}/setMessageReaction`) {
			const body = JSON.parse(await read(request)) as (typeof reactions)[number];
			if (!body.reaction.every((one) => ["❤", "👍", "🤣"].includes(one.emoji))) return json(400, { ok: false, description: "Bad Request: REACTION_INVALID" });
			reactions.push(body);
			return json(200, { ok: true, result: true });
		}
		if (request.method === "POST" && url.pathname === `/bot${TELEGRAM_TEST_TOKEN}/sendVoice`) {
			const text = new TextDecoder("latin1").decode(await readBytes(request));
			const chat = /name="chat_id"\r\n\r\n([^\r]*)/.exec(text)?.[1] ?? "";
			const part = /name="voice"; filename="([^"]*)"\r\nContent-Type: ([^\r]*)\r\n\r\n([\s\S]*?)\r\n--/.exec(text);
			voices.push({ chat_id: chat, name: part?.[1] ?? "", mime: part?.[2] ?? "", body: part?.[3] ?? "" });
			return json(200, { ok: true, result: { message_id: nextId++, chat: { id: chat } } });
		}
		if (request.method === "GET" && url.pathname === "/test/photos") return json(200, photos);
		if (url.pathname === `/bot${TELEGRAM_TEST_TOKEN}/getMe`) return json(200, { ok: true, result: { id: 123456, is_bot: true, username: "KC_Test_Bot" } });
		if (request.method === "POST" && url.pathname === `/bot${TELEGRAM_TEST_TOKEN}/sendPhoto`) {
			const body = await readBytes(request);
			const text = new TextDecoder("latin1").decode(body);
			const boundary = /boundary=(.+)$/.exec(request.headers["content-type"] ?? "")?.[1] ?? "";
			const field = (name: string) => new RegExp(`name="${name}"\\r\\n\\r\\n([\\s\\S]*?)\\r\\n--`).exec(text)?.[1] ?? "";
			const head = /name="photo"; filename="([^"]*)"[\s\S]*?\r\n\r\n/.exec(text);
			const start = head ? head.index + head[0].length : -1;
			const end = start < 0 ? -1 : text.indexOf(`\r\n--${boundary}`, start);
			const photo = start < 0 || end < 0 ? Buffer.alloc(0) : body.subarray(start, end);
			if (field("chat_id") === String(PHOTO_REFUSING_CHAT)) return json(400, { ok: false, description: "Bad Request: PHOTO_INVALID_DIMENSIONS" });
			photos.push({ chat_id: field("chat_id"), caption: field("caption"), name: head?.[1] ?? "", bytes: photo.length, png: photo[0] === 0x89 && photo[1] === 0x50 && photo[2] === 0x4e && photo[3] === 0x47 });
			return json(200, { ok: true, result: { message_id: nextId++, chat: { id: field("chat_id") } } });
		}
		if (request.method === "POST" && url.pathname === `/bot${TELEGRAM_TEST_TOKEN}/sendMessage`) {
			const body = JSON.parse(await read(request)) as (typeof sent)[number];
			sent.push(body);
			return json(200, { ok: true, result: { message_id: nextId++, chat: { id: body.chat_id }, text: body.text } });
		}
		return json(404, { ok: false, description: "Not Found" });
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as { port: number };
	return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}
