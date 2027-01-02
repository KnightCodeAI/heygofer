import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { type DesktopLinkDeps, desktopLink, type OpenedBySignIn, type Screens } from "@heygofer/adapters";
import { type ClientFrame, decodeFrame, encodeFrame } from "@heygofer/protocol";
import { WebSocketServer, type WebSocket } from "ws";
import { type BotSocketDependencies, botSocket, type ServerSocket } from "./bot-socket.ts";
import { type UiSocketDependencies, uiSocket } from "./ui-socket.ts";

const MAX_FRAME_BYTES = 1024 * 1024;
const SIGN_IN_FRAME_BYTES = 16 * 1024;
const KEPT_BEFORE_SIGN_IN = 64;
const SESSION_RECHECK_MS = 30_000;
const SIGN_IN_MS = 15_000;
const PING_MS = 30_000;
const SILENT_PINGS = 4;
const SILENT_PINGS_WHILE_SENDING = 20;

export interface SocketDependencies {
	bot: BotSocketDependencies;
	ui: UiSocketDependencies;
	screens: Screens;
	desktop: DesktopLinkDeps;
	calls(): OpenedBySignIn[];
	liveSessions(sessionIds: string[]): Promise<ReadonlySet<string>>;
	sessionRecheckMs?: number;
	signInMs?: number;
	pingMs?: number;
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
	const silent = new WeakMap<WebSocket, { pings: number; queued: number }>();
	const watch = (ws: WebSocket, raw: Duplex) => {
		const heard = () => silent.set(ws, { pings: 0, queued: 0 });
		heard();
		raw.on("data", heard);
	};
	const pings = setInterval(() => {
		for (const ws of wss.clients) {
			const { pings, queued } = silent.get(ws)!;
			const unanswered = ws.bufferedAmount < queued ? 0 : pings;
			if (unanswered >= (ws.bufferedAmount > 0 ? SILENT_PINGS_WHILE_SENDING : SILENT_PINGS)) ws.terminate();
			else {
				ws.ping();
				silent.set(ws, { pings: unanswered + 1, queued: ws.bufferedAmount });
			}
		}
	}, dependencies.pingMs ?? PING_MS);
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
		if (screen) return void serveScreen(wss, open, watch, dependencies.screens, screen[1]!, request, socket, head);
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
			watch(ws, socket);
			const served = start({ send: (text) => ws.send(text), close: (code, reason) => ws.close(code, reason) });
			let queue = Promise.resolve();
			let ended = false;
			let heard = false;
			let kept = 0;
			let keptBytes = 0;
			const waiting: string[] = [];
			const refuse = (code: number, reason: string, unread = false) => {
				ended = true;
				ws.close(code, reason);
				if (unread) ws.pause();
			};
			const deadline = setTimeout(() => {
				if (!heard) refuse(4408, "no sign-in in time");
			}, dependencies.signInMs ?? SIGN_IN_MS);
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
				clearTimeout(deadline);
				open.delete(opened);
				served.closed();
				queue = queue.then(() => served.closed());
			};
			open.add(opened);
			ws.on("message", (data, isBinary) => {
				if (ended) return;
				const signedIn = served.sessionId() !== undefined;
				if (isBinary) return signedIn ? undefined : refuse(1003, "sign in first", true);
				const bytes = (data as Buffer).length;
				if (!signedIn) {
					if (!heard) {
						heard = true;
						if (bytes > SIGN_IN_FRAME_BYTES) return refuse(1009, "sign in first", true);
					} else if (++kept > KEPT_BEFORE_SIGN_IN || (keptBytes += bytes) > MAX_FRAME_BYTES)
						return refuse(1008, "sign in first", true);
				}
				const text = data.toString();
				waiting.push(text);
				queue = queue
					.then(async () => {
						waiting.shift();
						if (ended) return;
						const before = served.sessionId() !== undefined;
						try {
							await served.message(text);
						} catch (error) {
							if (!before) refuse(1011, "the sign-in could not be checked");
							throw error;
						}
						if (!before && !ended && served.sessionId() === undefined) refuse(4401, "unauthorized");
					})
					.catch((error: unknown) => console.error("socket frame failed", error));
			});
			ws.on("close", closed);
			ws.on("error", closed);
		});
	});
	return () => {
		clearInterval(recheck);
		clearInterval(pings);
		for (const client of wss.clients) client.close(1001, "server stopping");
		wss.close();
	};
}

function refuseUpgrade(socket: Duplex, status: string): void {
	socket.once("finish", () => socket.destroy());
	socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
}

function serveScreen(
	wss: WebSocketServer,
	open: Set<OpenedBySignIn>,
	watch: (ws: WebSocket, raw: Duplex) => void,
	screens: Screens,
	token: string,
	request: IncomingMessage,
	socket: Duplex,
	head: Buffer,
): void {
	screens
		.open(token)
		.then((opening) => {
			if ("status" in opening) return refuseUpgrade(socket, `${opening.status} ${opening.reason}`);
			let attached = false;
			wss.handleUpgrade(request, socket, head, (ws: WebSocket) => {
				attached = true;
				watch(ws, socket);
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
			if (!attached) opening.release();
		})
		.catch((error: unknown) => {
			console.error("computer screen", error);
			refuseUpgrade(socket, "502 Bad Gateway");
		});
}
