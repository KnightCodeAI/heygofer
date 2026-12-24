import { scopedDatabase } from "@heygofer/db";
import { testServerUrl } from "@heygofer/db/testing";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { desktopOnline } from "@heygofer/adapters";
import { signOutDevices } from "@heygofer/core/auth";
import { accountWithBot, type ApiHarness, openApiHarness, socketTicket, uiSocket } from "./support/api-harness.ts";

const readBody = (request: IncomingMessage) =>
	new Promise<string>((resolve) => {
		let body = "";
		request.on("data", (chunk) => (body += chunk));
		request.on("end", () => resolve(body));
	});

describe.skipIf(!testServerUrl)("live calls", () => {
	let harness: ApiHarness;
	let front = "";
	const sessions: { auth?: string; body: { session: Record<string, unknown>; transport: { sdp: string } } }[] = [];
	const sidebands: { auth?: string; socket: WebSocket; got: Record<string, unknown>[] }[] = [];
	const live = createServer(async (request, response) => {
		if (request.method === "POST" && request.url === "/live/sessions") {
			sessions.push({ auth: request.headers.authorization, body: JSON.parse(await readBody(request)) });
			return void response
				.writeHead(201, { "content-type": "application/json" })
				.end(JSON.stringify({ session: { id: `sess_${sessions.length}` }, transport: { sdp: "v=0 answer" } }));
		}
		response.writeHead(404).end();
	});
	const sockets = new WebSocketServer({ noServer: true });
	live.on("upgrade", (request, socket, head) => {
		if (!/^\/live\/sessions\/sess_\d+\/attach$/.test(request.url ?? "")) return socket.destroy();
		sockets.handleUpgrade(request, socket, head, (ws) => {
			const side = { auth: request.headers.authorization, socket: ws, got: [] as Record<string, unknown>[] };
			ws.on("message", (data) => side.got.push(JSON.parse(String(data)) as Record<string, unknown>));
			sidebands.push(side);
		});
	});

	beforeAll(async () => {
		await new Promise<void>((resolve) => live.listen(0, "127.0.0.1", resolve));
		harness = await openApiHarness();
		front = (await harness.start({ idleMs: 30_000, transcribeUrl: `http://127.0.0.1:${(live.address() as AddressInfo).port}` })).base;
	}, 180_000);

	afterAll(async () => {
		for (const client of sockets.clients) client.terminate();
		live.closeAllConnections();
		await harness?.close();
		sockets.close();
		await new Promise<void>((resolve) => live.close(() => resolve()));
	});

	it("starts with the owner's key on the server, hands spoken requests to the bot, says its answer, and hangs up when asked", async () => {
		const { client, bot } = await accountWithBot(front, "Caller");
		const start = () => client.post(`/api/bots/${bot.id}/live-call`, { sdp: "v=0 offer", voice: "cedar" });
		const refused = await start();
		expect(refused.status).toBe(409);
		expect(((await refused.json()) as { message: string }).message).toMatch(/your own OpenAI key/);

		expect((await client.post("/api/providers/openai", { apiKey: "sk-live-test" })).status).toBe(200);
		const started = await start();
		expect(started.status).toBe(200);
		const call = (await started.json()) as { callId: string; sdp: string };
		expect(call.sdp).toBe("v=0 answer");
		expect(JSON.stringify(call)).not.toContain("sk-live-test");
		const session = sessions.at(-1)!;
		expect(session.auth).toBe("Bearer sk-live-test");
		expect(session.body.transport.sdp).toBe("v=0 offer");
		expect(session.body.session).toMatchObject({
			model: "gpt-live-1",
			delegation: { type: "client" },
			audio: { output: { voice: "cedar" } },
			client: { data_channel: { allowed_client_events: ["session.close"] } },
		});
		expect(String(session.body.session.instructions)).toContain("You are Caller");
		expect((await start()).status).toBe(409);

		await expect.poll(() => sidebands.length, { timeout: 10_000 }).toBe(1);
		const side = sidebands[0]!;
		expect(side.auth).toBe("Bearer sk-live-test");
		const say = (event: Record<string, unknown>) => side.socket.send(JSON.stringify(event));
		await harness.models.script({ forBot: { Caller: ["You have **two** meetings today."] } });
		say({ type: "session.started" });
		say({ type: "session.input_transcript.delta", delta: "What's on ", start_ms: 1000, end_ms: 1400 });
		say({ type: "session.delegation.created", offset_ms: 2100, delegation: { id: "d1", type: "delegation", target: "client" } });
		say({ type: "session.input_transcript.delta", delta: "my plate today?", start_ms: 1400, end_ms: 1900 });
		say({ type: "session.input_transcript.delta", delta: " Thanks.", start_ms: 2300, end_ms: 2600 });
		await expect.poll(() => side.got.map((event) => event.type), { timeout: 30_000 }).toContain("session.commentary.append");
		expect(side.got[0]).toMatchObject({ type: "session.thinking.append", delegation_id: "d1" });
		expect(side.got.find((event) => event.type === "session.commentary.append")).toMatchObject({ delegation_id: "d1", content: "You have two meetings today." });
		const asked = ((await (await fetch(`${harness.models.url.replace(/\/v1$/, "")}/__requests`)).json()) as { requests: { bot?: string; user: string }[] }).requests;
		expect(asked.some((request) => request.bot === "Caller" && request.user.includes("What's on my plate today?"))).toBe(true);
		expect(asked.some((request) => request.user.includes("Thanks."))).toBe(false);

		say({ type: "session.input_transcript.delta", delta: " Okay, bye, hang up." });
		say({ type: "session.delegation.created", delegation: { id: "d2", target: "client" } });
		await expect.poll(() => side.got.find((event) => event.type === "session.instructions.append" && event.delegation_id === "d2"), { timeout: 10_000 }).toMatchObject({ content: expect.stringMatching(/goodbye/) });
		await expect.poll(() => side.got.some((event) => event.type === "session.close"), { timeout: 10_000 }).toBe(true);
		say({ type: "session.closed", reason: "client" });
		let next: Response | undefined;
		await expect.poll(async () => (next = await start()).status, { timeout: 10_000 }).toBe(200);
		const { callId } = (await next!.json()) as { callId: string };
		await expect.poll(() => sidebands.length, { timeout: 10_000 }).toBe(2);
		expect(await (await client.post("/api/live-call/end", { callId })).json()).toEqual({ ended: true });
		await expect.poll(() => sidebands[1]!.got.some((event) => event.type === "session.close"), { timeout: 10_000 }).toBe(true);
		sidebands[1]!.socket.send(JSON.stringify({ type: "session.closed" }));
		expect(await (await client.post("/api/live-call/end", { callId: "call_unknown" })).json()).toEqual({ ended: false });
	}, 120_000);

	it("hangs up the call and closes the chat and the desktop link of a device the owner signs out, and leaves another account's open", async () => {
		const { base, composition } = await harness.start({ sessionRecheckMs: 100, transcribeUrl: `http://127.0.0.1:${(live.address() as AddressInfo).port}` });
		const { client, accountId, bot } = await accountWithBot(base, "Signedout");
		const other = await accountWithBot(base, "Stayer");
		expect((await client.post("/api/providers/openai", { apiKey: "sk-live-test" })).status).toBe(200);
		const before = sidebands.length;
		expect((await client.post(`/api/bots/${bot.id}/live-call`, { sdp: "v=0 offer" })).status).toBe(200);
		await expect.poll(() => sidebands.length, { timeout: 10_000 }).toBe(before + 1);
		const codes: Record<string, number> = {};
		for (const [name, device] of Object.entries({ client, other: other.client }))
			(await uiSocket(base, await socketTicket(device))).ws.on("close", (code) => (codes[name] = code));
		const desktop = new WebSocket(`${base.replace(/^http/, "ws")}/api/desktop/${accountId}/link`);
		desktop.on("close", (code) => (codes.desktop = code));
		await new Promise((resolve) => desktop.once("open", resolve));
		desktop.send(JSON.stringify({ kind: "auth", ticket: await socketTicket(client) }));
		await expect.poll(() => desktopOnline(composition.database.pool, accountId), { timeout: 10_000 }).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 500));
		expect(codes).toEqual({});
		expect(sidebands[before]!.got).toEqual([]);

		await scopedDatabase(composition.database.pool).account(accountId, (sql) => signOutDevices(sql, undefined));
		await expect.poll(() => codes, { timeout: 10_000 }).toEqual({ client: 4401, desktop: 4401 });
		await expect.poll(() => sidebands[before]!.got.map((event) => event.type), { timeout: 10_000 }).toContain("session.close");
		await new Promise((resolve) => setTimeout(resolve, 500));
		expect(codes).toEqual({ client: 4401, desktop: 4401 });
	}, 120_000);
});
