import { type ClientFrame, decodeFrame, encodeFrame, ProtocolError, requestIdIn, type ServerFrame } from "@heygofer/protocol";
import { framesSince, topics } from "@heygofer/db";
import type pg from "pg";
import type { SocketHub } from "./hub.ts";

export interface ServerSocket {
	send(text: string): void;
	close(code: number, reason: string): void;
}

export interface SocketPrincipal {
	accountId: string;
	sessionId: string;
}

export interface BotSocketDependencies {
	pool: pg.Pool;
	hub: SocketHub;
	verifyTicket(ticket: string, botId: string): Promise<SocketPrincipal | undefined>;
	handle(principal: SocketPrincipal, botId: string, frame: Extract<ClientFrame, { botId: string }>): Promise<boolean>;
	open?(principal: SocketPrincipal, botId: string): Promise<void>;
}

export function botSocket(socket: ServerSocket, botId: string, dependencies: BotSocketDependencies) {
	let principal: SocketPrincipal | undefined;
	let subscribed = false;
	let sent: number | undefined;
	let reading = Promise.resolve();
	const send = (frame: ServerFrame) => {
		try {
			socket.send(encodeFrame(frame));
		} catch {}
	};
	const catchUp = () => {
		reading = reading
			.then(async () => {
				if (!principal || !subscribed) return;
				const frames = await framesSince(dependencies.pool, principal.accountId, botId, sent);
				if (frames.length === 0 && sent === undefined) await dependencies.open?.(principal, botId);
				for (const frame of frames) {
					socket.send(frame.frame);
					sent = frame.version;
				}
			})
			.catch((error: unknown) => console.error(`bot socket ${botId}: catch-up failed`, error));
	};
	const member = { signal: catchUp, resync: catchUp };

	return {
		async message(text: string): Promise<void> {
			let frame: ClientFrame;
			try {
				frame = decodeFrame(text) as ClientFrame;
			} catch (error) {
				const requestId = requestIdIn(text);
				send({
					type: "error",
					code: "bad_frame",
					message: error instanceof ProtocolError ? error.message : "bad frame",
					...(requestId ? { requestId } : {}),
				});
				return;
			}
			if (!principal) {
				principal = frame.type === "auth" ? await dependencies.verifyTicket(frame.ticket, botId) : undefined;
				if (!principal) {
					send({ type: "error", code: "unauthorized", message: "unauthorized" });
					socket.close(4401, "unauthorized");
					return;
				}
				send({ type: "ready", accountId: principal.accountId });
				return;
			}
			if (!("botId" in frame) || frame.botId !== botId) return;
			if (frame.type === "subscribe") {
				subscribed = true;
				sent = frame.since;
				dependencies.hub.join(member, topics.bot(botId));
				catchUp();
				return;
			}
			if (frame.type === "unsubscribe") {
				subscribed = false;
				dependencies.hub.leave(member, topics.bot(botId));
				return;
			}
			try {
				await dependencies.handle(principal, botId, frame);
			} catch (error) {
				console.error(`bot socket ${botId}: ${frame.type} failed`, error);
				send({
					type: "error",
					code: "failed",
					message: "the request failed",
					...("requestId" in frame ? { requestId: frame.requestId } : {}),
				});
			}
		},
		sessionId: () => principal?.sessionId,
		closed(): void {
			dependencies.hub.drop(member);
		},
	};
}
