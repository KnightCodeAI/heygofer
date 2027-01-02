import { type ClientFrame, type ConversationView, decodeFrame, encodeFrame, ProtocolError, requestIdIn, type ServerEvent, type ServerFrame } from "@heygofer/protocol";
import { viewOfFrames } from "@heygofer/core/threads";
import { accountEventsSince, framesSince, latestAccountEvent, type StoredFrame, topics } from "@heygofer/db";
import type pg from "pg";
import type { ServerSocket, SocketPrincipal } from "./bot-socket.ts";
import type { HubSocket, SocketHub } from "./hub.ts";

export interface UiSocketDependencies {
	pool: pg.Pool;
	hub: SocketHub;
	verifyTicket(ticket: string): Promise<SocketPrincipal | undefined>;
	handle(principal: SocketPrincipal, botId: string, frame: Extract<ClientFrame, { botId: string }>): Promise<boolean>;
	isNotFound(error: unknown): boolean;
	open(principal: SocketPrincipal, botId: string): Promise<void>;
	presence?(principal: SocketPrincipal): Promise<void>;
	groups?: {
		view(principal: SocketPrincipal, groupId: string): Promise<ConversationView | undefined>;
		submit(principal: SocketPrincipal, groupId: string, text: string, requestId: string, attachments?: readonly string[]): Promise<void>;
		stop(principal: SocketPrincipal, groupId: string): Promise<void>;
	};
}

const PRESENCE_EVERY_MS = 15_000;

interface Watched {
	sent?: number;
	reading: Promise<void>;
	member: HubSocket;
}

function upToDate(botId: string, frames: StoredFrame[]): StoredFrame[] {
	const from = frames.findLastIndex((frame) => frame.kind === "view");
	if (from === -1 || frames.length === 1) return frames;
	const { version } = frames.at(-1)!;
	return [{ kind: "view", version, frame: encodeFrame({ type: "view", botId, version, view: viewOfFrames(frames.slice(from)) }) }];
}

export function uiSocket(socket: ServerSocket, dependencies: UiSocketDependencies) {
	let principal: SocketPrincipal | undefined;
	const watched = new Map<string, Watched>();
	let eventsSent = 0;
	let events = Promise.resolve();
	let presenceAt = 0;
	const groups = new Map<string, { member: HubSocket; reading: Promise<void> }>();
	let groupVersion = 0;
	const sendGroup = (groupId: string) => {
		const watch = groups.get(groupId);
		if (!watch || !principal || !dependencies.groups) return;
		const reader = principal;
		watch.reading = watch.reading
			.then(async () => {
				const view = await dependencies.groups!.view(reader, groupId);
				if (!view || groups.get(groupId) !== watch) return;
				groupVersion = Math.max(groupVersion + 1, Date.now());
				send({ type: "view", groupId, version: groupVersion, view });
			})
			.catch((error: unknown) => console.error(`ui socket: group ${groupId} failed`, error));
	};
	const unwatchGroup = (groupId: string) => {
		const watch = groups.get(groupId);
		if (!watch) return;
		groups.delete(groupId);
		dependencies.hub.leave(watch.member, topics.group(groupId));
	};
	const groupFrame = async (frame: Extract<ClientFrame, { groupId: string }>) => {
		const groupId = frame.groupId;
		if (frame.type === "unsubscribe") return unwatchGroup(groupId);
		try {
			if (!dependencies.groups || !principal || !(await dependencies.groups.view(principal, groupId))) {
				send({ type: "error", code: "not_found", message: "no such group", ...("requestId" in frame ? { requestId: frame.requestId } : {}) });
				return;
			}
			if (frame.type === "subscribe") {
				if (!groups.has(groupId)) {
					const member: HubSocket = { signal: () => sendGroup(groupId), resync: () => sendGroup(groupId) };
					groups.set(groupId, { member, reading: Promise.resolve() });
					dependencies.hub.join(member, topics.group(groupId));
				}
				sendGroup(groupId);
				return;
			}
			if (frame.type === "stop") return await dependencies.groups.stop(principal, groupId);
			if (frame.type !== "submit") throw new Error("not supported in a group");
			await dependencies.groups.submit(principal, groupId, frame.text, frame.requestId, frame.attachments);
			send({ type: "ack", requestId: frame.requestId });
		} catch (error) {
			console.error(`ui socket: ${frame.type} for group ${groupId} failed`, error);
			send({ type: "error", code: "failed", message: "the request failed", ...("requestId" in frame ? { requestId: frame.requestId } : {}) });
		}
	};
	const send = (frame: ServerFrame) => {
		try {
			socket.send(encodeFrame(frame));
		} catch {}
	};
	const sendEvents = () => {
		events = events
			.then(async () => {
				if (!principal) return;
				for (const { seq, event } of await accountEventsSince(dependencies.pool, principal.accountId, eventsSent)) {
					send({ type: "event", event: event as ServerEvent });
					eventsSent = seq;
				}
			})
			.catch((error: unknown) => console.error("ui socket: account events failed", error));
	};
	const accountMember: HubSocket = { signal: sendEvents, resync: sendEvents };
	const catchUp = (botId: string, asked = false) => {
		const watch = watched.get(botId);
		if (!watch || !principal) return;
		const accountId = principal.accountId;
		watch.reading = watch.reading
			.then(async () => {
				if (watched.get(botId) !== watch) return;
				const frames = upToDate(botId, await framesSince(dependencies.pool, accountId, botId, watch.sent));
				if (watched.get(botId) !== watch) return;
				if (frames.length === 0 && watch.sent === undefined && principal) await dependencies.open(principal, botId);
				for (const frame of frames) {
					socket.send(frame.frame);
					watch.sent = frame.version;
				}
				if (asked && frames.length === 0 && watch.sent !== undefined) send({ type: "ops", botId, version: watch.sent, ops: [] });
			})
			.catch((error: unknown) => console.error(`ui socket: catch-up of ${botId} failed`, error));
	};
	const unwatch = (botId: string) => {
		const watch = watched.get(botId);
		if (!watch) return;
		watched.delete(botId);
		dependencies.hub.leave(watch.member, topics.bot(botId));
	};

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
				const verified = frame.type === "auth" ? await dependencies.verifyTicket(frame.ticket) : undefined;
				if (!verified) {
					send({ type: "error", code: "unauthorized", message: "unauthorized" });
					socket.close(4401, "unauthorized");
					return;
				}
				eventsSent = await latestAccountEvent(dependencies.pool, verified.accountId);
				principal = verified;
				dependencies.hub.join(accountMember, topics.account(verified.accountId));
				send({ type: "ready", accountId: verified.accountId });
				return;
			}
			if (frame.type === "auth") return;
			const byOwner = frame.type !== "unsubscribe" && !(frame.type === "subscribe" && frame.since !== undefined);
			if (byOwner && dependencies.presence && Date.now() - presenceAt > PRESENCE_EVERY_MS) {
				presenceAt = Date.now();
				void dependencies.presence(principal).catch((error: unknown) => console.error("ui socket: presence failed", error));
			}
			if (!("botId" in frame)) return groupFrame(frame);
			const botId = frame.botId;
			if (frame.type === "unsubscribe") return unwatch(botId);
			if (frame.type === "subscribe") {
				let watch = watched.get(botId);
				if (!watch) {
					const member: HubSocket = { signal: () => catchUp(botId), resync: () => catchUp(botId) };
					watch = { reading: Promise.resolve(), member };
					watched.set(botId, watch);
					dependencies.hub.join(member, topics.bot(botId));
				}
				watch.sent = frame.since;
				catchUp(botId, true);
				return;
			}
			try {
				const taken = await dependencies.handle(principal, botId, frame);
				if (!("requestId" in frame)) return;
				if (taken) send({ type: "ack", requestId: frame.requestId });
				else send({ type: "error", code: "held", message: "the bot takes no messages now", requestId: frame.requestId });
			} catch (error) {
				const notFound = dependencies.isNotFound(error);
				if (!notFound) console.error(`ui socket: ${frame.type} for ${botId} failed`, error);
				send({
					type: "error",
					code: notFound ? "not_found" : "failed",
					message: notFound ? "no such bot" : "the request failed",
					...("requestId" in frame ? { requestId: frame.requestId } : {}),
				});
			}
		},
		sessionId: () => principal?.sessionId,
		closed(): void {
			for (const botId of watched.keys()) unwatch(botId);
			for (const groupId of groups.keys()) unwatchGroup(groupId);
			dependencies.hub.drop(accountMember);
		},
	};
}
