import { createServer, type Server } from "node:http";
import { type AddressInfo, connect as connectTcp } from "node:net";
import type { Duplex } from "node:stream";
import { appendAccountEvent, appendFrame, type Fanout, openFanout } from "@heygofer/db";
import { createTestDatabase, type TestDatabase, testServerUrl } from "@heygofer/db/testing";
import { type ConversationView, encodeFrame } from "@heygofer/protocol";
import type { Op } from "@knightcode/chord/delta";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import type { Screens } from "@heygofer/adapters";
import { SocketHub } from "../src/sockets/hub.ts";
import { serveSockets } from "../src/sockets/serve.ts";

describe.skipIf(!testServerUrl)("socket endpoints", () => {
	let database: TestDatabase;
	let pool: pg.Pool;
	let fanout: Fanout;
	let hub: SocketHub;
	let server: Server;
	let closeSockets: () => void;
	let base: string;
	const ended = new Set<string>();
	const looked: string[][] = [];
	const screensShut = new Set<string>();
	const callsEnded = new Set<string>();
	const handled: string[] = [];
	let lookup: (() => Promise<void>) | undefined;
	let busy: Promise<void> | undefined;
	let opening: (() => Promise<void>) | undefined;
	let checking: Promise<void> | undefined;

	beforeAll(async () => {
		database = await createTestDatabase();
		pool = new pg.Pool({ connectionString: database.runtimeUrl, max: 3 });
		fanout = await openFanout({ connectionString: database.runtimeUrl });
		hub = new SocketHub(fanout);
		server = createServer((_request, response) => response.end("http"));
		closeSockets = serveSockets(server, {
			screens: {
				...noScreens,
				open: async (token) => {
					await opening?.();
					if (token.startsWith("refused")) return { status: 403, reason: "expired" };
					return { sessionId: token, attach: () => ({ message: () => undefined, closed: () => void screensShut.add(token) }), release: () => void screensShut.add(`${token} let go`) };
				},
			},
			calls: () => (callsEnded.size ? [] : [{ sessionId: () => "good-old", end: () => void callsEnded.add("good-old") }]),
			liveSessions: async (sessionIds) => {
				looked.push(sessionIds);
				await lookup?.();
				return new Set(sessionIds.filter((id) => !ended.has(id)));
			},
			desktop: { pool, relay: { hold: () => () => undefined } as never, verifyTicket: async (ticket) => ({ accountId: "acct-ws", sessionId: ticket }), sessionLive: async () => true },
			sessionRecheckMs: 50,
			signInMs: 1_000,
			pingMs: 200,
			bot: {
				pool,
				hub,
				verifyTicket: async (ticket) => (await checking, ticket.startsWith("good") ? { accountId: "acct-ws", sessionId: ticket } : undefined),
				handle: async () => true,
			},
			ui: {
				pool,
				hub,
				verifyTicket: async (ticket) => (ticket.startsWith("good") ? { accountId: "acct-ws", sessionId: ticket } : undefined),
				handle: async (_principal, _botId, frame) => {
					await busy;
					handled.push(frame.type);
					return true;
				},
				isNotFound: () => false,
				open: async () => undefined,
			},
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		base = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
	}, 120_000);

	afterAll(async () => {
		closeSockets?.();
		hub?.close();
		await new Promise((resolve) => server?.close(resolve));
		await fanout?.close();
		await pool?.end();
		await database?.drop();
	});

	it("serves a bot socket: ticket, subscribe, then the bot's frames", async () => {
		const ws = new WebSocket(`${base}/api/bots/wsbot/socket`);
		const received: { type: string; version?: number }[] = [];
		ws.on("message", (data) => received.push(JSON.parse(data.toString())));
		await new Promise((resolve) => ws.once("open", resolve));
		ws.send(JSON.stringify({ type: "auth", ticket: "good" }));
		await expect.poll(() => received.map((frame) => frame.type)).toEqual(["ready"]);
		ws.send(JSON.stringify({ type: "subscribe", botId: "wsbot" }));
		await expect.poll(() => hub.topics()).toContain("bot:wsbot");
		await appendFrame(pool, "acct-ws", "wsbot", {
			version: 1,
			kind: "view",
			frame: encodeFrame({ type: "view", botId: "wsbot", version: 1, view: { entries: [], running: false, hasEarlier: false } }),
		});
		await expect.poll(() => received.map((frame) => frame.version).filter(Boolean)).toEqual([1]);
		ws.close();
		await expect.poll(() => hub.topics()).not.toContain("bot:wsbot");
	});

	const connect = async (path: string, ticket?: string) => {
		const ws = new WebSocket(`${base}${path}`);
		const received: string[] = [];
		const closes: number[] = [];
		ws.on("message", (data) => received.push(data.toString()));
		ws.on("close", (code) => closes.push(code));
		await new Promise((resolve) => ws.once("open", resolve));
		if (ticket) {
			ws.send(JSON.stringify({ type: "auth", ticket }));
			await expect.poll(() => received.length).toBe(1);
		}
		return { ws, received, closes };
	};

	it("closes all that a sign-in opened when it ends: chats, screens, the desktop link and a call, and nothing of another", async () => {
		const gone = [await connect("/api/socket", "good-old"), await connect("/api/bots/endbot/socket", "good-old"), await connect("/api/computer/screen/good-old"), await connect("/api/desktop/acct-ws/link")];
		gone[3]!.ws.send(JSON.stringify({ kind: "auth", ticket: "good-old" }));
		const kept = [await connect("/api/socket", "good-new"), await connect("/api/computer/screen/good-new")];
		gone[1]!.ws.send(JSON.stringify({ type: "subscribe", botId: "endbot" }));
		await expect.poll(() => hub.topics()).toContain("bot:endbot");
		looked.length = 0;
		await expect.poll(() => looked.length).toBeGreaterThan(2);
		expect([...looked.at(-1)!].sort()).toEqual(["good-new", "good-old"]);
		expect([...gone.flatMap((one) => one.closes), ...callsEnded]).toEqual([]);

		lookup = () => Promise.reject(new Error("no database"));
		ended.add("good-old");
		looked.length = 0;
		await expect.poll(() => looked.length).toBeGreaterThan(2);
		expect(gone.flatMap((one) => one.closes)).toEqual([]);

		let release = () => {};
		const stuck = new Promise<void>((resolve) => (release = resolve));
		lookup = () => {
			lookup = undefined;
			return stuck;
		};
		await expect.poll(() => gone.map((one) => one.closes)).toEqual([[4401], [4401], [4401], [4401]]);
		release();
		expect(hub.topics()).not.toContain("bot:endbot");
		expect([[...screensShut], [...callsEnded]]).toEqual([["good-old"], ["good-old"]]);
		expect(kept.flatMap((one) => one.closes)).toEqual([]);
		for (const one of kept) one.ws.close();
	});

	it("takes the frames a closed connection had sent, but none that wait when its sign-in ends, and names a Stop or Retry it drops", async () => {
		let release = () => {};
		const behindASlowOne = async (ticket: string, ...types: ("submit" | "stop" | "retry" | "subscribe")[]) => {
			handled.length = 0;
			busy = new Promise<void>((resolve) => (release = resolve));
			const socket = await connect("/api/socket", ticket);
			const more = { submit: { text: "go", requestId: crypto.randomUUID() }, retry: { entryId: "e1" }, stop: {}, subscribe: {} };
			for (const type of ["submit", ...types] as const) socket.ws.send(JSON.stringify({ type, botId: "stopbot", ...more[type] }));
			const arrived = new Promise((resolve) => socket.ws.once("pong", resolve));
			socket.ws.ping();
			await arrived;
			return socket;
		};
		const sent = vi.spyOn(WebSocket.prototype, "send");
		const errors = () => sent.mock.calls.map(([data]) => String(data)).filter((text) => text.includes('"error"'));
		try {
			const left = await behindASlowOne("good-left", "stop", "subscribe");
			left.ws.close();
			await expect.poll(() => left.closes.length).toBe(1);
			release();
			await expect.poll(() => handled).toEqual(["submit", "stop"]);
			expect(errors()).toEqual([]);
			await expect.poll(() => hub.topics()).toEqual([]);

			const dropped = (type: string) => ({ type: "error", code: `dropped_${type}`, message: "the sign-in ended first" });
			for (const [ticket, waits, told] of [
				["good-out", ["stop", "retry", "stop", "subscribe"], [dropped("stop"), dropped("retry")]],
				["good-sent", ["submit", "subscribe"], []],
			] as const) {
				const out = await behindASlowOne(ticket, ...waits);
				ended.add(ticket);
				await expect.poll(() => out.closes).toEqual([4401]);
				expect(out.received.slice(1).map((text) => JSON.parse(text))).toEqual(told);
				release();
				await expect.poll(() => handled).toEqual(["submit"]);
				await new Promise((resolve) => setTimeout(resolve, 100));
				expect(handled).toEqual(["submit"]);
				expect(hub.topics()).toEqual([]);
			}
		} finally {
			sent.mockRestore();
			busy = undefined;
		}
	});

	it("serves the UI socket: ticket, then a subscribed bot's frames and the account's events", async () => {
		const ws = new WebSocket(`${base}/api/socket`);
		const received: { type: string; version?: number; event?: { kind: string } }[] = [];
		ws.on("message", (data) => received.push(JSON.parse(data.toString())));
		await new Promise((resolve) => ws.once("open", resolve));
		ws.send(JSON.stringify({ type: "auth", ticket: "good" }));
		await expect.poll(() => received.map((frame) => frame.type)).toEqual(["ready"]);
		ws.send(JSON.stringify({ type: "subscribe", botId: "uibot" }));
		await appendFrame(pool, "acct-ws", "uibot", {
			version: 7,
			kind: "view",
			frame: encodeFrame({ type: "view", botId: "uibot", version: 7, view: { entries: [], running: false, hasEarlier: false } }),
		});
		await expect.poll(() => received.map((frame) => frame.version).filter(Boolean)).toEqual([7]);
		await appendAccountEvent(pool, "acct-ws", { kind: "bot-status", botId: "uibot", status: "working" });
		await expect.poll(() => received.filter((frame) => frame.type === "event").map((frame) => frame.event?.kind)).toEqual(["bot-status"]);
		ws.send(JSON.stringify({ type: "submit", botId: "uibot", text: "hi", requestId: "r-acked" }));
		await expect.poll(() => received.filter((frame) => frame.type === "ack")).toEqual([{ type: "ack", requestId: "r-acked" }]);
		ws.close();
		await expect.poll(() => hub.topics()).toEqual([]);
	});

	it("answers a new subscription with the chat as it is now, not with its older view and every change since", async () => {
		const entry = (id: string) => ({ kind: "event", id, text: id, createdAt: 1 });
		const add = (id: string, at: number) => [["p", ["entries"], at, 0, [entry(id)]]] as Op[];
		const store = (version: number, frame: { view: ConversationView } | { ops: Op[] }) =>
			appendFrame(pool, "acct-ws", "nowbot", { version, kind: "view" in frame ? "view" : "ops", frame: JSON.stringify({ type: "view" in frame ? "view" : "ops", botId: "nowbot", version, ...frame }) });
		await store(1, { view: { entries: [], running: false, hasEarlier: false } });
		await store(2, { ops: add("first", 0) });
		await store(3, { ops: add("second", 1) });
		const ws = new WebSocket(`${base}/api/socket`);
		const received: { type: string; version?: number; view?: ConversationView }[] = [];
		ws.on("message", (data) => received.push(JSON.parse(data.toString())));
		await new Promise((resolve) => ws.once("open", resolve));
		ws.send(JSON.stringify({ type: "auth", ticket: "good" }));
		await expect.poll(() => received.map((frame) => frame.type)).toEqual(["ready"]);
		ws.send(JSON.stringify({ type: "subscribe", botId: "nowbot" }));
		await expect.poll(() => received.length).toBe(2);
		expect(received[1]).toMatchObject({ type: "view", version: 3, view: { entries: [{ id: "first" }, { id: "second" }] } });
		await store(4, { ops: add("third", 2) });
		await expect.poll(() => received.slice(2).map((frame) => [frame.type, frame.version])).toEqual([["ops", 4]]);
		ws.send(JSON.stringify({ type: "subscribe", botId: "nowbot", since: 2 }));
		await expect.poll(() => received.slice(3).map((frame) => [frame.type, frame.version])).toEqual([["ops", 3], ["ops", 4]]);
		ws.close();
		await expect.poll(() => hub.topics()).toEqual([]);
	});

	it("lets a dropped socket go: its subscription is released and the next socket is served", async () => {
		const open = async () => {
			const ws = new WebSocket(`${base}/api/socket`);
			const types: string[] = [];
			ws.on("message", (data) => types.push((JSON.parse(data.toString()) as { type: string }).type));
			await new Promise((resolve) => ws.once("open", resolve));
			ws.send(JSON.stringify({ type: "auth", ticket: "good" }));
			await expect.poll(() => types).toEqual(["ready"]);
			return ws;
		};
		const dropped = await open();
		dropped.send(JSON.stringify({ type: "subscribe", botId: "dropbot" }));
		await expect.poll(() => hub.topics().length).toBeGreaterThan(0);
		const code = new Promise<number>((resolve) => dropped.once("close", resolve));
		dropped.terminate();
		expect(await code).toBe(1006);
		await expect.poll(() => hub.topics()).toEqual([]);
		(await open()).close();
	});

	const upgrade = (path: string, key = "dGhlIHNhbXBsZSBub25jZQ==", allowHalfOpen = false) => {
		const { port } = server.address() as AddressInfo;
		const client = connectTcp({ port, host: "127.0.0.1", allowHalfOpen });
		client.on("error", () => undefined);
		client.write(
			`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${key}\r\n\r\n`,
		);
		return client;
	};
	const serverSide = () => new Promise<Duplex>((resolve) => server.once("upgrade", (_request, socket: Duplex) => resolve(socket)));
	const masked = (text: string) => {
		const payload = Buffer.from(text);
		return Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), Buffer.alloc(4), payload]);
	};
	const closing = (ws: WebSocket) => new Promise<number>((resolve) => ws.once("close", resolve));

	it("closes a socket that does not sign in in time, but waits for a sign-in it already got", async () => {
		const silent = await connect("/api/socket");
		const slow = await connect("/api/bots/slowbot/socket");
		const screen = await connect("/api/computer/screen/good-slow");
		const checked = Promise.withResolvers<void>();
		checking = checked.promise;
		try {
			slow.ws.send(JSON.stringify({ type: "auth", ticket: "good-slow" }));
			await expect.poll(() => silent.closes, { timeout: 3_000 }).toEqual([4408]);
			await new Promise((resolve) => setTimeout(resolve, 500));
			expect([slow.closes, screen.closes]).toEqual([[], []]);
		} finally {
			checking = undefined;
			checked.resolve();
		}
		await expect.poll(() => slow.received.map((text) => JSON.parse(text).type)).toEqual(["ready"]);
		slow.ws.close();
		screen.ws.close();
	});

	it("closes a socket that sends over a megabyte before its sign-in is answered, and one whose sign-in cannot be checked", async () => {
		const flood = await connect("/api/bots/floodbot/socket");
		const failing = await connect("/api/bots/failbot/socket");
		const auth = JSON.stringify({ type: "auth", ticket: "good" });
		const checked = Promise.withResolvers<void>();
		checking = checked.promise;
		try {
			const codes = [closing(flood.ws), closing(failing.ws)];
			for (const text of [auth, ...Array.from({ length: 3 }, () => "x".repeat(400_000))]) flood.ws.send(text);
			failing.ws.send(auth);
			expect(await codes[0]).toBe(1008);
			checked.reject(new Error("the database is away"));
			expect(await codes[1]).toBe(1011);
		} finally {
			checking = undefined;
			checked.resolve();
		}
	});

	it("closes an unsigned socket on its first frame that is not a sign-in, and reads no more of it", async () => {
		const firsts: [string | Buffer, number][] = [
			["{", 4401],
			[JSON.stringify({ type: "subscribe", botId: "x" }), 4401],
			[JSON.stringify({ type: "auth", ticket: "bad" }), 4401],
			["x".repeat(100_000), 1009],
			[Buffer.from("auth"), 1003],
		];
		for (const [first, expected] of firsts) {
			const socket = await connect("/api/socket");
			const code = closing(socket.ws);
			socket.ws.send(first);
			expect(await code).toBe(expected);
			expect(socket.received.length).toBeLessThanOrEqual(1);
		}
		const side = serverSide();
		const flood = upgrade("/api/socket");
		const socket = await side;
		let answered = "";
		flood.on("data", (data: Buffer) => (answered += data.toString("latin1")));
		await expect.poll(() => answered).toMatch(/^HTTP\/1.1 101/);
		flood.write(Buffer.concat(Array.from({ length: 10_000 }, () => masked("{"))));
		await expect.poll(() => socket.destroyed, { timeout: 5_000 }).toBe(true);
		expect(answered.split("bad_frame").length - 1).toBeLessThanOrEqual(1);
		flood.destroy();
		const link = await connect("/api/desktop/acct-ws/link");
		const code = closing(link.ws);
		link.ws.send(JSON.stringify({ kind: "exec-result", id: "x" }));
		expect(await code).toBe(4401);
	});

	it("serves a client that sends more frames right after its sign-in, before the answer", async () => {
		const ws = new WebSocket(`${base}/api/socket`);
		const received: { type: string }[] = [];
		ws.on("message", (data) => received.push(JSON.parse(data.toString())));
		await new Promise((resolve) => ws.once("open", resolve));
		ws.send(JSON.stringify({ type: "auth", ticket: "good" }));
		ws.send(JSON.stringify({ type: "subscribe", botId: "eagerbot" }));
		ws.send(JSON.stringify({ type: "submit", botId: "eagerbot", text: "hi", requestId: "r-eager" }));
		await expect.poll(() => received.filter((frame) => frame.type !== "view").map((frame) => frame.type)).toEqual(["ready", "ack"]);
		ws.close();
	});

	it("ends a signed-in socket that stops answering pings", async () => {
		const side = serverSide();
		const client = upgrade("/api/bots/pingbot/socket");
		const socket = await side;
		await new Promise((resolve) => client.once("data", resolve));
		client.write(masked(JSON.stringify({ type: "auth", ticket: "good-ping" })));
		await new Promise((resolve) => client.once("data", resolve));
		await expect.poll(() => socket.destroyed, { timeout: 3_000 }).toBe(true);
		client.destroy();
	});

	it("keeps a socket that takes long to read what was sent, or to send a long message, without answering pings", async () => {
		const open = async () => {
			const side = serverSide();
			const client = upgrade("/api/bots/slowlink/socket");
			const socket = await side;
			await new Promise((resolve) => client.once("data", resolve));
			client.write(masked(JSON.stringify({ type: "auth", ticket: "good-slowlink" })));
			await new Promise((resolve) => client.once("data", resolve));
			return { client, socket };
		};
		const reader = await open();
		const sender = await open();
		let read = 0;
		reader.client.on("data", (data: Buffer) => (read += data.length) > 512 * 1024 && reader.client.pause());
		reader.client.pause();
		reader.socket.write(Buffer.alloc(24 * 1024 * 1024));
		const long = Buffer.alloc(14);
		long.set([0x81, 0x80 | 127]);
		long.writeBigUInt64BE(1_000_000n, 2);
		sender.client.write(long);
		for (let tries = 0; tries < 25; tries++) {
			await new Promise((resolve) => setTimeout(resolve, 100));
			read = 0;
			reader.client.resume();
			sender.client.write("x");
		}
		expect([reader.socket.destroyed, sender.socket.destroyed]).toEqual([false, false]);
		reader.client.pause();
		await expect.poll(() => [reader.socket.destroyed, sender.socket.destroyed], { timeout: 8_000 }).toEqual([true, true]);
		reader.client.destroy();
		sender.client.destroy();
	});

	it("lets the socket of a refused screen go once the refusal is sent", async () => {
		const side = serverSide();
		const client = upgrade("/api/computer/screen/refused-here", undefined, true);
		const socket = await side;
		const answer = await new Promise<string>((resolve) => client.once("data", (data) => resolve(data.toString())));
		expect(answer).toMatch(/^HTTP\/1.1 403/);
		await expect.poll(() => socket.destroyed).toBe(true);
		client.destroy();
	});

	it("lets a screen go that was opened for a handshake that then failed", async () => {
		const client = upgrade("/api/computer/screen/good-bad-key", "not a key");
		const answer = await new Promise<string>((resolve) => client.once("data", (data) => resolve(data.toString())));
		expect(answer).toMatch(/^HTTP\/1.1 400/);
		await expect.poll(() => screensShut.has("good-bad-key let go")).toBe(true);
		client.destroy();
	});

	it("drops an upgrade whose address cannot be read, and goes on serving", async () => {
		for (const path of ["/api/bots/%ZZ/socket", "/api/desktop/%E0%A4%A/link"]) {
			const client = upgrade(path);
			await new Promise((resolve) => client.once("close", resolve));
			expect(client.bytesRead, path).toBe(0);
		}
		const ws = new WebSocket(`${base}/api/bots/ws%62ot/socket`);
		await new Promise((resolve) => ws.once("open", resolve));
		ws.close();
	});

	it("goes on serving when a client resets its connection while its screen is looked up", async () => {
		const reached = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<void>();
		opening = () => (reached.resolve(), answer.promise);
		const broken: string[] = [];
		server.once("upgrade", (_request, socket) => socket.once("close", () => broken.push("closed")));
		const client = upgrade("/api/computer/screen/good-reset");
		await reached.promise;
		client.resetAndDestroy();
		await expect.poll(() => broken).toEqual(["closed"]);
		opening = undefined;
		answer.resolve();
		await expect.poll(() => screensShut.has("good-reset let go")).toBe(true);
		const ws = new WebSocket(`${base}/api/bots/wsbot/socket`);
		await new Promise((resolve) => ws.once("open", resolve));
		ws.close();
	});

	it("refuses an upgrade to any other path", async () => {
		const ws = new WebSocket(`${base}/api/elsewhere`);
		const outcome = await new Promise<string>((resolve) => {
			ws.once("open", () => resolve("open"));
			ws.once("error", () => resolve("refused"));
		});
		expect(outcome).toBe("refused");
	});
});

const noScreen = () => Promise.reject(new Error("no screens here"));
const noScreens: Screens = {
	issue: noScreen,
	check: async () => undefined,
	page: noScreen,
	asset: noScreen,
	open: async () => ({ status: 403, reason: "expired" }),
};
