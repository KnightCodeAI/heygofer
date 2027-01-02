import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { type DesktopLinkDeps, desktopLink, type OpenedBySignIn, type Screens } from "@heygofer/adapters";
import { type ClientFrame, decodeFrame, encodeFrame } from "@heygofer/protocol";
import { WebSocketServer, type WebSocket } from "ws";
import { type BotSocketDependencies, botSocket, type ServerSocket } from "./bot-socket.ts";
import { type UiSocketDependencies, uiSocket } from "./ui-socket.ts";

const MAX_FRAME_BYTES = 1024 * 1024;
const SESSION_RECHECK_MS = 30_000;

export interface SocketDependencies {
	bot: BotSocketDependencies;
	ui: UiSocketDependencies;
	screens: Screens;
	desktop: DesktopLinkDeps;
	calls(): OpenedBySignIn[];
	liveSessions(sessionIds: string[]): Promise<ReadonlySet<string>>;
	sessionRecheckMs?: number;
}

const mustBeSaid = (text: string): ("stop" | "retry")[] => {
	try {
		const { type } = decodeFrame(text) as ClientFrame;
		return type === "stop" || type === "retry" ? [type] : [];
	} catch {
		return [];
	}
};

const readId = (part: string): string | undefined => {
	try {
		return decodeURIComponent(part);
	} catch {
		return undefined;
	}
};

type Served = { message(text: string): Promise<void>; sessionId(): string | undefined; closed(): void };

export function serveSockets(server: Server, dependencies: SocketDependencies): () => void {
	const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
	const open = new Set<OpenedBySignIn>();
	const endSignedOut = async () => {
		const signedIn = [...open, ...dependencies.calls()].flatMap((opened) => {
			const sessionId = opened.sessionId();
			return sessionId ? [{ sessionId, opened }] : [];
		});
		if (signedIn.length === 0) return;
		const live = await dependencies.liveSessions([...new Set(signedIn.map(({ sessionId }) => sessionId))]);
		for (const { sessionId, opened } of signedIn) if (!live.has(sessionId)) opened.end();
	};
	const recheck = setInterval(
		() => void endSignedOut().catch((error: unknown) => console.error("sockets: sessions could not be checked", error)),
		dependencies.sessionRecheckMs ?? SESSION_RECHECK_MS,
	);
	server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
		socket.on("error", () => socket.destroy());
		const path = (request.url ?? "").split("?")[0]!;
		const screen = /^\/api\/computer\/screen\/([^/]+)$/.exec(path);
		if (screen) return void serveScreen(wss, open, dependencies.screens, screen[1]!, request, socket, head);
		const accountId = readId(/^\/api\/desktop\/([^/]+)\/link$/.exec(path)?.[1] ?? "");
		const botId = readId(/^\/api\/bots\/([^/]+)\/socket$/.exec(path)?.[1] ?? "");
		let serve: ((socket: ServerSocket) => Served) | undefined;
		if (path === "/api/socket") serve = (client) => uiSocket(client, dependencies.ui);
		else if (accountId) serve = (client) => desktopLink(dependencies.desktop, accountId, client);
		else if (botId) serve = (client) => botSocket(client, botId, dependencies.bot);
		if (!serve) {
			socket.destroy();
			return;
		}
		const start = serve;
		wss.handleUpgrade(request, socket, head, (ws: WebSocket) => {
			const served = start({ send: (text) => ws.send(text), close: (code, reason) => ws.close(code, reason) });
			let queue = Promise.resolve();
			let ended = false;
			const waiting: string[] = [];
			const opened: OpenedBySignIn = {
				sessionId: () => served.sessionId(),
				end: () => {
					ended = true;
					for (const type of new Set(waiting.flatMap(mustBeSaid)))
						ws.send(encodeFrame({ type: "error", code: `dropped_${type}`, message: "the sign-in ended first" }));
					ws.close(4401, "session ended");
					closed();
				},
			};
			const closed = () => {
				open.delete(opened);
				served.closed();
				queue = queue.then(() => served.closed());
			};
			open.add(opened);
			ws.on("message", (data, isBinary) => {
				if (isBinary) return;
				const text = data.toString();
				waiting.push(text);
				queue = queue
					.then(async () => {
						waiting.shift();
						if (!ended) await served.message(text);
					})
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
	open: Set<OpenedBySignIn>,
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
				const opened: OpenedBySignIn = {
					sessionId: () => opening.sessionId,
					end: () => {
						ws.close(4401, "session ended");
						closed();
					},
				};
				const closed = () => {
					open.delete(opened);
					session.closed();
				};
				open.add(opened);
				ws.on("close", closed);
				ws.on("error", closed);
			});
		})
		.catch((error: unknown) => {
			console.error("computer screen", error);
			socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
		});
}
