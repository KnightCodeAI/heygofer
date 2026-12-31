import { createHash, timingSafeEqual } from "node:crypto";
import http from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";
import { type Engine, expectStatus } from "./engine.ts";
import { firewallAnswers } from "./firewall.ts";

export interface SupervisorOptions {
	engine: Engine;
	token: string;
	image: string;
	self: string;
	limits: { cpus: number; memoryMb: number; pids: number };
	bridgePort?: number;
	firewallAnswers?: (gateway: string) => Promise<boolean>;
}

interface Supervising extends SupervisorOptions {
	joined: Set<string>;
}

export function createSupervisor(settings: SupervisorOptions): http.Server {
	const options: Supervising = { ...settings, joined: new Set() };
	const bridgePort = options.bridgePort ?? 8080;
	const server = http.createServer((request, response) => {
		void serve(options, bridgePort, request, response).catch((error: unknown) => {
			if (response.headersSent) response.destroy();
			else send(response, 500, { error: error instanceof Error ? error.message : String(error) });
		});
	});
	server.on("upgrade", (request: http.IncomingMessage, socket: Duplex, head: Buffer) => {
		void upgrade(options, bridgePort, request, socket, head).catch(() => socket.destroy());
	});
	return server;
}

const ROUTE = /^\/computers\/([^/]+)(?:\/bridge(\/.*))?$/;

async function serve(
	options: Supervising,
	bridgePort: number,
	request: http.IncomingMessage,
	response: http.ServerResponse,
): Promise<void> {
	const url = new URL(request.url ?? "/", "http://supervisor");
	if (url.pathname === "/health") return send(response, 200, { ok: true });
	if (!authorized(options, request)) return send(response, 401, { error: "unauthorized" });
	const route = ROUTE.exec(url.pathname);
	if (!route) return send(response, 404, { error: "not found" });
	const id = containerOf(decodeURIComponent(route[1]!));
	if (route[2] !== undefined) {
		const address = await bridgeAddress(options, id);
		if (!address) return send(response, 409, { error: "the computer is not running" });
		return proxy(request, response, address, bridgePort, `${route[2]}${url.search}`);
	}
	switch (request.method) {
		case "GET":
			return send(response, 200, { running: (await bridgeAddress(options, id)) !== undefined });
		case "PUT":
			await start(options, id, decodeURIComponent(route[1]!), environmentOf(await readJson(request)));
			return send(response, 200, { running: true });
		case "DELETE":
			await remove(options, id);
			return send(response, 200, { running: false });
		default:
			return send(response, 405, { error: "method not allowed" });
	}
}

function authorized(options: Supervising, request: http.IncomingMessage): boolean {
	const given = Buffer.from(request.headers.authorization ?? "");
	const expected = Buffer.from(`Bearer ${options.token}`);
	return given.length === expected.length && timingSafeEqual(given, expected);
}

export function containerOf(computer: string): string {
	return `kcb-${createHash("sha256").update(computer).digest("hex").slice(0, 20)}`;
}

/**
 * The host interface of a computer's network: `kcb-` and 11 hex digits, within Linux's 15 characters. The host firewall
 * (infra/computer-firewall.sh) matches every computer's traffic by this prefix.
 */
export const bridgeOf = (id: string) => id.slice(0, 15);

function environmentOf(body: unknown): string[] {
	const env = (body as { env?: unknown } | undefined)?.env ?? {};
	if (typeof env !== "object" || env === null) throw new Error("env must be an object");
	return Object.entries(env).map(([name, value]) => {
		if (!/^[A-Z_][A-Z0-9_]*$/.test(name) || typeof value !== "string") throw new Error(`bad environment entry ${name}`);
		return `${name}=${value}`;
	});
}

async function start(options: Supervising, id: string, computer: string, env: string[]): Promise<void> {
	const { engine } = options;
	const existing = await engine.call("GET", `/containers/${id}/json`);
	if (existing.status === 200 && (existing.body as { State?: { Running?: boolean } }).State?.Running) return;
	if (existing.status === 200)
		expectStatus(
			await engine.call("DELETE", `/containers/${id}?force=true`),
			"removing the stopped computer",
			204,
			404,
		);
	await ensureNetwork(options, id, computer);
	const created = await engine.call("POST", `/containers/create?name=${id}`, {
		Image: options.image,
		Env: env,
		Labels: { "dev.knightcode.bots.computer": computer },
		HostConfig: {
			NetworkMode: id,
			NanoCpus: Math.round(options.limits.cpus * 1e9),
			Memory: options.limits.memoryMb * 1024 * 1024,
			PidsLimit: options.limits.pids,
			// Chrome needs more shared memory than Docker's 64 MB.
			ShmSize: 1024 * 1024 * 1024,
			Init: true,
			CapDrop: ["NET_RAW", "MKNOD"],
			SecurityOpt: ["no-new-privileges"],
		},
	});
	expectStatus(created, "creating the computer", 201);
	expectStatus(await engine.call("POST", `/containers/${id}/start`), "starting the computer", 204, 304);
}

async function ensureNetwork(options: Supervising, id: string, computer: string): Promise<void> {
	const { engine } = options;
	if ((await engine.call("GET", `/networks/${id}`)).status === 404) {
		const created = await engine.call("POST", "/networks/create", {
			Name: id,
			Driver: "bridge",
			Options: { "com.docker.network.bridge.name": bridgeOf(id) },
			Labels: { "dev.knightcode.bots.computer": computer },
		});
		expectStatus(created, "creating the computer's network", 201, 409);
	}
	await join(options, id);
}

async function join(options: Supervising, id: string): Promise<void> {
	const joined = await options.engine.call("POST", `/networks/${id}/connect`, { Container: options.self });
	const already = /already exists|already attached/i.test(
		(joined.body as { message?: string } | undefined)?.message ?? "",
	);
	if (!already) expectStatus(joined, "joining the computer's network", 200);
	options.joined.add(id);
	void reportMissingFirewall(options, id).catch((error: unknown) =>
		console.error(`could not check the computer firewall for ${id}:`, error),
	);
}

async function reportMissingFirewall(options: Supervising, id: string): Promise<void> {
	const network = await options.engine.call("GET", `/networks/${id}`);
	expectStatus(network, "looking up the computer's network", 200);
	const { IPAM } = network.body as { IPAM?: { Config?: { Gateway?: string }[] } };
	const gateway = IPAM?.Config?.find((config) => config.Gateway && net.isIPv4(config.Gateway))?.Gateway;
	if (gateway && (await (options.firewallAnswers ?? firewallAnswers)(gateway))) return;
	console.error(
		`The computer firewall is not in place: the computer ${id} can reach this server, its network and mail ports. ` +
			'Run computer-firewall.sh as root on this server, and after each reboot (infra/README.md, "Computers").',
	);
}

async function remove(options: Supervising, id: string): Promise<void> {
	const { engine } = options;
	options.joined.delete(id);
	expectStatus(await engine.call("DELETE", `/containers/${id}?force=true`), "removing the computer", 204, 404);
	await engine.call("POST", `/networks/${id}/disconnect`, { Container: options.self, Force: true });
	expectStatus(await engine.call("DELETE", `/networks/${id}`), "removing the computer's network", 204, 404);
}

async function bridgeAddress(options: Supervising, id: string): Promise<string | undefined> {
	const inspected = await options.engine.call("GET", `/containers/${id}/json`);
	if (inspected.status === 404) return undefined;
	expectStatus(inspected, "looking up the computer", 200);
	const container = inspected.body as {
		State?: { Running?: boolean };
		NetworkSettings?: { Networks?: Record<string, { IPAddress?: string }> };
	};
	if (!container.State?.Running) return undefined;
	const address = container.NetworkSettings?.Networks?.[id]?.IPAddress || undefined;
	if (address && !options.joined.has(id)) await join(options, id);
	return address;
}

const DROPPED = new Set(["authorization", "host", "connection", "keep-alive", "transfer-encoding", "upgrade"]);

function proxy(
	request: http.IncomingMessage,
	response: http.ServerResponse,
	address: string,
	port: number,
	path: string,
): void {
	const headers = Object.fromEntries(Object.entries(request.headers).filter(([name]) => !DROPPED.has(name)));
	const upstream = http.request({ host: address, port, method: request.method, path, headers }, (answer) => {
		response.writeHead(answer.statusCode ?? 502, answer.headers);
		answer.pipe(response);
	});
	upstream.on("error", () => {
		if (response.headersSent) response.destroy();
		else send(response, 502, { error: "the computer's bridge is unreachable" });
	});
	request.pipe(upstream);
}

async function upgrade(
	options: Supervising,
	bridgePort: number,
	request: http.IncomingMessage,
	socket: Duplex,
	head: Buffer,
): Promise<void> {
	if (!authorized(options, request)) return void socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
	const url = new URL(request.url ?? "/", "http://supervisor");
	const route = ROUTE.exec(url.pathname);
	if (!route || route[2] === undefined) return void socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
	const address = await bridgeAddress(options, containerOf(decodeURIComponent(route[1]!)));
	if (!address) return void socket.end("HTTP/1.1 409 Conflict\r\n\r\n");
	const upstream = net.connect(bridgePort, address, () => {
		const lines = [`${request.method} ${route[2]}${url.search} HTTP/1.1`, `Host: ${address}:${bridgePort}`];
		for (let i = 0; i < request.rawHeaders.length; i += 2) {
			const name = request.rawHeaders[i]!;
			if (!/^(authorization|host)$/i.test(name)) lines.push(`${name}: ${request.rawHeaders[i + 1]}`);
		}
		upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
		if (head.length) upstream.write(head);
		upstream.pipe(socket);
		socket.pipe(upstream);
	});
	upstream.on("error", () => socket.destroy());
	socket.on("error", () => upstream.destroy());
}

async function readJson(request: http.IncomingMessage): Promise<unknown> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request as AsyncIterable<Buffer>) {
		size += chunk.length;
		if (size > 64 * 1024) throw new Error("request too large");
		chunks.push(chunk);
	}
	return size ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

function send(response: http.ServerResponse, status: number, body: unknown): void {
	response.writeHead(status, { "content-type": "application/json" });
	response.end(JSON.stringify(body));
}
