import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { type DesktopLinkDeps, desktopLink, type Screens } from "@heygofer/adapters";
import { WebSocketServer, type WebSocket } from "ws";
import { type BotSocketDependencies, botSocket, type ServerSocket, type SocketPrincipal } from "./bot-socket.ts";
import { type UiSocketDependencies, uiSocket } from "./ui-socket.ts";

const MAX_FRAME_BYTES = 1024 * 1024;
const SESSION_RECHECK_MS = 30_000;

export interface SocketDependencies {
	bot: BotSocketDependencies;
	ui: UiSocketDependencies;
	screens: Screens;
	desktop: DesktopLinkDeps;
	sessionRecheckMs?: number;
}

type Served = { message(text: string): Promise<void>; principal(): SocketPrincipal | undefined; closed(): void };

export function serveSockets(server: Server, dependencies: SocketDependencies): () => void {
	const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
	const open = new Map<Served, () => void>();
	let checking = false;
	const endSignedOut = async () => {
		const live = new Map<string | undefined, boolean>([[undefined, false]]);
		for (const [served, end] of open) {
			const principal = served.principal();
			if (!principal) continue;
			const { accountId, sessionId } = principal;
			if (sessionId && !live.has(sessionId)) live.set(sessionId, await dependencies.desktop.sessionLive(accountId, sessionId));
			if (!live.get(sessionId)) end();
		}
	};
	const recheck = setInterval(() => {
		if (checking) return;
		checking = true;
		void endSignedOut()
			.catch((error: unknown) => console.error("sockets: sessions could not be checked", error))
			.finally(() => (checking = false));
	}, dependencies.sessionRecheckMs ?? SESSION_RECHECK_MS);
	server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
		const path = (request.url ?? "").split("?")[0]!;
		const screen = /^\/api\/computer\/screen\/([^/]+)$/.exec(path);
		if (screen) return void serveScreen(wss, dependencies.screens, screen[1]!, request, socket, head);
		const desktop = /^\/api\/desktop\/([^/]+)\/link$/.exec(path);
		if (desktop) {
			const accountId = decodeURIComponent(desktop[1]!);
			wss.handleUpgrade(request, socket, head, (ws: WebSocket) => {
				const link = desktopLink(dependencies.desktop, accountId, { send: (text) => ws.send(text), close: (code, reason) => ws.close(code, reason) });
				let queue = Promise.resolve();
				ws.on("message", (data) => {
					queue = queue.then(() => link.message(data.toString())).catch((error: unknown) => console.error("desktop frame failed", error));
				});
				ws.on("close", () => link.closed());
				ws.on("error", () => link.closed());
			});
			return;
		}
		const bot = /^\/api\/bots\/([^/]+)\/socket$/.exec(path);
		let serve: ((socket: ServerSocket) => Served) | undefined;
		if (path === "/api/socket") serve = (client) => uiSocket(client, dependencies.ui);
		else if (bot) {
			const botId = decodeURIComponent(bot[1]!);
			serve = (client) => botSocket(client, botId, dependencies.bot);
		}
		if (!serve) {
			socket.destroy();
			return;
		}
		const start = serve;
		wss.handleUpgrade(request, socket, head, (ws: WebSocket) => {
			const served = start({ send: (text) => ws.send(text), close: (code, reason) => ws.close(code, reason) });
			let queue = Promise.resolve();
			const closed = () => {
				open.delete(served);
				served.closed();
			};
			open.set(served, () => {
				closed();
				ws.close(4401, "session ended");
			});
			ws.on("message", (data, isBinary) => {
				if (isBinary) return;
				const text = data.toString();
				queue = queue
					.then(async () => (open.has(served) ? await served.message(text) : undefined))
					.catch((error: unknown) => console.error("socket frame failed", error));
			});
			ws.on("close", closed);
			ws.on("error", closed);
		});
	});
	return () => {
		clearInterval(recheck);
		for (const client of wss.clients) client.close(1001, "server stopping");
		wss.close();
	};
}

function serveScreen(
	wss: WebSocketServer,
	screens: Screens,
	token: string,
	request: IncomingMessage,
	socket: Duplex,
	head: Buffer,
): void {
	screens
		.open(token)
		.then((opening) => {
			if ("status" in opening) {
				socket.end(`HTTP/1.1 ${opening.status} ${opening.reason}\r\nConnection: close\r\n\r\n`);
				return;
			}
			wss.handleUpgrade(request, socket, head, (ws: WebSocket) => {
				const session = opening.attach({
					send: (data) => ws.send(data),
					close: (code, reason) => ws.close(code, reason),
				});
				ws.on("message", (data, isBinary) =>
					session.message(isBinary ? new Uint8Array(data as Buffer) : data.toString()),
				);
				ws.on("close", () => session.closed());
				ws.on("error", () => session.closed());
			});
		})
		.catch((error: unknown) => {
			console.error("computer screen", error);
			socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
		});
}
