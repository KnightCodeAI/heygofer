import { encodeFrame } from "@heygofer/protocol";
import { appendFrame, type Fanout, openFanout } from "@heygofer/db";
import { createTestDatabase, type TestDatabase, testServerUrl } from "@heygofer/db/testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { botSocket } from "../src/sockets/bot-socket.ts";
import { SocketHub } from "../src/sockets/hub.ts";

const ACCOUNT = "acct-live";
const opsFrame = (botId: string, version: number) => encodeFrame({ type: "ops", botId, version, ops: [["replace", ["running"], version % 2 === 0]] as never });
const viewFrame = (botId: string, version: number) =>
	encodeFrame({ type: "view", botId, version, view: { entries: [], running: false, hasEarlier: false } });

describe.skipIf(!testServerUrl)("bot socket", () => {
	let database: TestDatabase;
	let writerPool: pg.Pool;
	let readerPool: pg.Pool;
	let readerFanout: Fanout;
	let hub: SocketHub;

	beforeAll(async () => {
		database = await createTestDatabase();
		writerPool = new pg.Pool({ connectionString: database.runtimeUrl, max: 2 });
		readerPool = new pg.Pool({ connectionString: database.runtimeUrl, max: 2 });
		readerFanout = await openFanout({ connectionString: database.runtimeUrl });
		hub = new SocketHub(readerFanout);
	}, 120_000);

	afterAll(async () => {
		hub?.close();
		await readerFanout?.close();
		await writerPool?.end();
		await readerPool?.end();
		await database?.drop();
	});

	function connect(botId: string) {
		const received: string[] = [];
		const closes: number[] = [];
		const socket = botSocket(
			{ send: (text) => received.push(text), close: (code) => closes.push(code) },
			botId,
			{
				pool: readerPool,
				hub,
				verifyTicket: async (ticket) => (ticket === "good" ? { accountId: ACCOUNT, sessionId: "s1" } : undefined),
				handle: async () => true,
			},
		);
		return { socket, received, closes };
	}

	it("closes a socket whose first frame is not a good ticket", async () => {
		const client = connect("b0");
		await client.socket.message(JSON.stringify({ type: "auth", ticket: "forged" }));
		expect(client.closes).toEqual([4401]);
		expect(JSON.parse(client.received[0]!)).toMatchObject({ type: "error", code: "unauthorized" });
	});

	it("sends a frame written by another process to a subscribed socket", async () => {
		const client = connect("b1");
		await client.socket.message(JSON.stringify({ type: "auth", ticket: "good" }));
		await client.socket.message(JSON.stringify({ type: "subscribe", botId: "b1" }));
		await appendFrame(writerPool, ACCOUNT, "b1", { version: 100, kind: "view", frame: viewFrame("b1", 100) });
		await appendFrame(writerPool, ACCOUNT, "b1", { version: 101, kind: "ops", frame: opsFrame("b1", 101) });
		await expect.poll(() => client.received.map((text) => JSON.parse(text).version).filter(Boolean)).toEqual([100, 101]);
		client.socket.closed();
		expect(hub.topics()).not.toContain("bot:b1");
	});

	it("gives a socket resuming with `since` exactly the frames it missed", async () => {
		for (let version = 200; version <= 205; version++)
			await appendFrame(writerPool, ACCOUNT, "b2", version === 200 ? { version, kind: "view", frame: viewFrame("b2", version) } : { version, kind: "ops", frame: opsFrame("b2", version) });
		const client = connect("b2");
		await client.socket.message(JSON.stringify({ type: "auth", ticket: "good" }));
		await client.socket.message(JSON.stringify({ type: "subscribe", botId: "b2", since: 202 }));
		await expect.poll(() => client.received.map((text) => JSON.parse(text).version).filter(Boolean)).toEqual([203, 204, 205]);
		await Promise.all([206, 207].map((version) => appendFrame(writerPool, ACCOUNT, "b2", { version, kind: "ops", frame: opsFrame("b2", version) })));
		await expect.poll(() => client.received.map((text) => JSON.parse(text).version).filter(Boolean)).toEqual([203, 204, 205, 206, 207]);
		client.socket.closed();
	});

	it("gives a socket that holds a version no longer kept the newest view and what follows it", async () => {
		await appendFrame(writerPool, ACCOUNT, "b3", { version: 10, kind: "view", frame: viewFrame("b3", 10) });
		await appendFrame(writerPool, ACCOUNT, "b3", { version: 11, kind: "ops", frame: opsFrame("b3", 11) });
		const client = connect("b3");
		await client.socket.message(JSON.stringify({ type: "auth", ticket: "good" }));
		await client.socket.message(JSON.stringify({ type: "subscribe", botId: "b3", since: 3 }));
		await expect.poll(() => client.received.map((text) => JSON.parse(text).version).filter(Boolean)).toEqual([10, 11]);
		client.socket.closed();
	});

	it("keeps an account's frames from another account's socket", async () => {
		await appendFrame(writerPool, "acct-other", "b4", { version: 1, kind: "view", frame: viewFrame("b4", 1) });
		const client = connect("b4");
		await client.socket.message(JSON.stringify({ type: "auth", ticket: "good" }));
		await client.socket.message(JSON.stringify({ type: "subscribe", botId: "b4" }));
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(client.received.filter((text) => JSON.parse(text).type !== "ready")).toEqual([]);
		client.socket.closed();
	});
});
