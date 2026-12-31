import http from "node:http";
import type { AddressInfo } from "node:net";
import { DockerComputerProvider } from "@heygofer/adapters/providers/computer/docker";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import { dockerEngine } from "../src/supervisor/engine.ts";
import { firewallAnswers } from "../src/supervisor/firewall.ts";
import { containerOf, createSupervisor } from "../src/supervisor/supervisor.ts";

const TOKEN = "supervisor-token-0123456789abcdef";
const BRIDGE_TOKEN = "bridge-token";
const COMPUTER = "acc_test:bot_1";
const ID = containerOf(COMPUTER);

const engineState = {
	containers: new Map<string, { running: boolean; config: Record<string, unknown> }>(),
	networks: new Map<string, Set<string>>(),
	bridges: new Map<string, string | undefined>(),
	calls: [] as string[],
};
let bridgeHealthy = true;
let inspection = 200;
let firewall: (gateway: string) => Promise<boolean> = async () => true;
const bridgeHeaders: http.IncomingHttpHeaders[] = [];

let engine: http.Server;
let bridge: http.Server;
let supervisor: http.Server;
let supervisorUrl: string;

beforeAll(async () => {
	engine = await listen(http.createServer(fakeEngine));
	bridge = await listen(http.createServer(fakeBridge));
	const sockets = new WebSocketServer({ server: bridge, path: "/env" });
	sockets.on("connection", (socket, request) => {
		bridgeHeaders.push(request.headers);
		socket.on("message", (data) => socket.send(`echo:${data.toString()}`));
	});
	supervisor = await listen(supervisorWith(engine, bridge));
	supervisorUrl = `http://127.0.0.1:${port(supervisor)}`;
});

afterAll(async () => {
	for (const server of [supervisor, bridge, engine]) await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
	engineState.containers.clear();
	engineState.networks.clear();
	engineState.bridges.clear();
	engineState.calls.length = 0;
	bridgeHeaders.length = 0;
	bridgeHealthy = true;
	inspection = 200;
	firewall = async () => true;
});

const supervisorWith = (engine: http.Server, bridge: http.Server) =>
	createSupervisor({
		engine: dockerEngine(`http://127.0.0.1:${port(engine)}`),
		token: TOKEN,
		image: "knightcode-computer:test",
		self: "supervisor-self",
		limits: { cpus: 2, memoryMb: 6144, pids: 4096 },
		bridgePort: port(bridge),
		firewallAnswers: (gateway) => firewall(gateway),
	});

const provider = (token = TOKEN, url = supervisorUrl) =>
	new DockerComputerProvider({
		supervisorUrl: url,
		supervisorToken: token,
		computer: COMPUTER,
		bridgeToken: async () => BRIDGE_TOKEN,
		env: async () => ({ TZ: "Europe/Berlin" }),
	});

describe("starting and stopping a computer", () => {
	it("starts one container on a network of its own, limited, without raw sockets, holding the bridge token", async () => {
		await provider().provision(COMPUTER);
		const container = engineState.containers.get(ID);
		expect(container?.running).toBe(true);
		const config = container!.config as { Image: string; Env: string[]; HostConfig: Record<string, unknown> };
		expect(config.Image).toBe("knightcode-computer:test");
		expect(config.Env).toEqual(expect.arrayContaining(["TZ=Europe/Berlin", `BRIDGE_TOKEN=${BRIDGE_TOKEN}`]));
		expect(config.HostConfig).toMatchObject({
			NetworkMode: ID,
			NanoCpus: 2e9,
			Memory: 6144 * 1024 * 1024,
			PidsLimit: 4096,
			CapDrop: ["NET_RAW", "MKNOD"],
			SecurityOpt: ["no-new-privileges"],
		});
		expect([...engineState.networks.get(ID)!]).toEqual(["supervisor-self"]);
		expect(engineState.bridges.get(ID)).toMatch(/^kcb-[0-9a-f]{11}$/);
	});

	it("leaves a running computer as it is when asked to start it again", async () => {
		await provider().provision(COMPUTER);
		await provider().provision(COMPUTER);
		expect(engineState.calls.filter((call) => call.startsWith("POST /containers/create"))).toHaveLength(1);
	});

	it("reports a running computer, and a removed one as gone; a bridge not answering is an error, not a loss", async () => {
		await provider().provision(COMPUTER);
		expect(await provider().reconnect(COMPUTER)).toBe(true);
		bridgeHealthy = false;
		await expect(provider().reconnect(COMPUTER)).rejects.toThrow("bridge");
		await provider().stop(COMPUTER);
		expect(engineState.containers.has(ID)).toBe(false);
		expect(engineState.networks.has(ID)).toBe(false);
		expect(await provider().reconnect(COMPUTER)).toBe(false);
	});

	it("does not call a computer gone when Docker fails to look it up", async () => {
		await provider().provision(COMPUTER);
		inspection = 500;
		await expect(provider().reconnect(COMPUTER)).rejects.toThrow("supervisor is unavailable (500)");
		inspection = 200;
		expect(await provider().reconnect(COMPUTER)).toBe(true);
	});

	it("reaches a computer that stayed awake while the supervisor was replaced, as an upgrade does", async () => {
		await provider().provision(COMPUTER);
		engineState.networks.get(ID)!.delete("supervisor-self");
		const replaced = await listen(supervisorWith(engine, bridge));
		try {
			const url = `http://127.0.0.1:${port(replaced)}`;
			expect(await provider(TOKEN, url).reconnect(COMPUTER)).toBe(true);
			expect([...engineState.networks.get(ID)!]).toEqual(["supervisor-self"]);
			engineState.calls.length = 0;
			expect(await provider(TOKEN, url).reconnect(COMPUTER)).toBe(true);
			expect(engineState.calls.filter((call) => call.endsWith("/connect"))).toEqual([]);
		} finally {
			await new Promise((resolve) => replaced.close(resolve));
		}
	});

	it("says how to protect the server when a computer starts without the firewall, and nothing when it is there", async () => {
		const said = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const asked: string[] = [];
			firewall = async (gateway) => asked.push(gateway) > 0;
			await provider().provision(COMPUTER);
			await vi.waitFor(() => expect(asked).toEqual(["127.0.0.1"]));
			expect(said).not.toHaveBeenCalled();
			await provider().stop(COMPUTER);
			firewall = firewallAnswers;
			await provider().provision(COMPUTER);
			await vi.waitFor(() =>
				expect(said).toHaveBeenCalledWith(expect.stringContaining("Run computer-firewall.sh as root")),
			);
		} finally {
			said.mockRestore();
		}
	});

	it("says who can start the supervisor when it does not answer", async () => {
		await expect(provider(TOKEN, "http://127.0.0.1:1").reconnect(COMPUTER)).rejects.toThrow("--docker-computers");
	});

	it("has no snapshots, so a wake restores the save's archive", async () => {
		await expect(provider().snapshot(COMPUTER, 1)).rejects.toThrow("no snapshots");
	});
});

describe("reaching the bridge", () => {
	it("proxies bridge requests and the env WebSocket with the bridge's token and never the supervisor's", async () => {
		await provider().provision(COMPUTER);
		const socket = (await provider().bridgeSocket("/env?user=bot_a")) as unknown as WebSocket;
		const answer = await new Promise<string>((resolve, reject) => {
			socket.on("open", () => socket.send("ping"));
			socket.on("message", (data) => resolve(data.toString()));
			socket.on("error", reject);
		});
		socket.close();
		expect(answer).toBe("echo:ping");
		expect(bridgeHeaders[0]?.["x-bridge-token"]).toBe(BRIDGE_TOKEN);
		expect(bridgeHeaders[0]?.authorization).toBeUndefined();
	});

	it("refuses callers without its token, over HTTP and WebSocket", async () => {
		await provider().provision(COMPUTER);
		await expect(provider("wrong-token-0123456789abcdefgh").reconnect(COMPUTER)).rejects.toThrow("401");
		const socket = (await provider("wrong-token-0123456789abcdefgh").bridgeSocket("/env")) as unknown as WebSocket;
		await expect(
			new Promise((resolve, reject) => {
				socket.on("open", resolve);
				socket.on("error", reject);
			}),
		).rejects.toThrow("401");
	});

	it("answers 409 for the bridge of a computer that is not running", async () => {
		const answer = await fetch(`${supervisorUrl}/computers/${encodeURIComponent(COMPUTER)}/bridge/health`, {
			headers: { authorization: `Bearer ${TOKEN}` },
		});
		expect(answer.status).toBe(409);
	});

	it("refuses an environment entry that is not a variable name", async () => {
		const answer = await fetch(`${supervisorUrl}/computers/${encodeURIComponent(COMPUTER)}`, {
			method: "PUT",
			headers: { authorization: `Bearer ${TOKEN}` },
			body: JSON.stringify({ env: { "BAD NAME": "x" } }),
		});
		expect(answer.status).toBe(500);
		expect(engineState.containers.size).toBe(0);
	});
});

function fakeEngine(request: http.IncomingMessage, response: http.ServerResponse): void {
	const url = new URL(request.url ?? "/", "http://engine");
	const path = url.pathname.replace(/^\/v1\.43/, "");
	const answer = (status: number, body?: unknown) => {
		response.writeHead(status, { "content-type": "application/json" });
		response.end(body === undefined ? "" : JSON.stringify(body));
	};
	if (path === "/version") return answer(200, { ApiVersion: "1.51", MinAPIVersion: "1.24" });
	engineState.calls.push(`${request.method} ${path}`);
	let raw = "";
	request.on("data", (chunk: Buffer) => (raw += chunk.toString()));
	request.on("end", () => {
		const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
		let match: RegExpExecArray | null;
		if (request.method === "POST" && path === "/containers/create") {
			engineState.containers.set(url.searchParams.get("name")!, { running: false, config: body });
			return answer(201, { Id: url.searchParams.get("name") });
		}
		if ((match = /^\/containers\/([^/]+)\/json$/.exec(path))) {
			const container = engineState.containers.get(match[1]!);
			if (inspection !== 200) return answer(inspection, { message: "the daemon is busy" });
			if (!container) return answer(404, { message: "No such container" });
			return answer(200, {
				State: { Running: container.running },
				NetworkSettings: { Networks: { [match[1]!]: { IPAddress: "127.0.0.1" } } },
			});
		}
		if ((match = /^\/containers\/([^/]+)\/start$/.exec(path))) {
			engineState.containers.get(match[1]!)!.running = true;
			return answer(204);
		}
		if (request.method === "DELETE" && (match = /^\/containers\/([^/]+)$/.exec(path)))
			return answer(engineState.containers.delete(match[1]!) ? 204 : 404);
		if (request.method === "GET" && (match = /^\/networks\/([^/]+)$/.exec(path)))
			return engineState.networks.has(match[1]!)
				? answer(200, { IPAM: { Config: [{ Subnet: "127.0.0.0/8", Gateway: "127.0.0.1" }] } })
				: answer(404, { message: "not found" });
		if (path === "/networks/create") {
			engineState.networks.set(body.Name as string, new Set());
			engineState.bridges.set(
				body.Name as string,
				(body.Options as Record<string, string> | undefined)?.["com.docker.network.bridge.name"],
			);
			return answer(201, { Id: body.Name });
		}
		if ((match = /^\/networks\/([^/]+)\/(connect|disconnect)$/.exec(path))) {
			const members = engineState.networks.get(match[1]!);
			if (!members) return answer(404, { message: "no such network" });
			if (match[2] === "connect") {
				if (members.has(body.Container as string))
					return answer(403, { message: "endpoint already exists in network" });
				members.add(body.Container as string);
			} else members.delete(body.Container as string);
			return answer(200);
		}
		if (request.method === "DELETE" && (match = /^\/networks\/([^/]+)$/.exec(path)))
			return answer(engineState.networks.delete(match[1]!) ? 204 : 404);
		answer(500, { message: `unexpected ${request.method} ${path}` });
	});
}

function fakeBridge(request: http.IncomingMessage, response: http.ServerResponse): void {
	const joined = engineState.networks.get(ID)?.has("supervisor-self");
	const ok = joined && request.url === "/health" && bridgeHealthy && request.headers["x-bridge-token"] === BRIDGE_TOKEN;
	response.writeHead(ok ? 200 : 503);
	response.end();
}

async function listen(server: http.Server): Promise<http.Server> {
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return server;
}

function port(server: http.Server): number {
	return (server.address() as AddressInfo).port;
}
