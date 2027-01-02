import { assertValidOp, type Op } from "@knightcode/chord/delta";
import { type Static, type TProperties, Type } from "typebox";
import {
	ApprovalSchema,
	BotSchema,
	BotStatusSchema,
	ComputerStateSchema,
	ConversationViewSchema,
	GroupSchema,
	InboxItemSchema,
} from "./entities.ts";
import { ProtocolError, parse } from "./validate.ts";

export interface WebSocketLike {
	readonly readyState: number;
	send(data: string): void;
	close(code?: number, reason?: string): void;
	addEventListener(type: "open" | "error", listener: () => void): void;
	addEventListener(type: "close", listener: (event: { code?: number }) => void): void;
	addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
	removeEventListener(type: "open" | "error", listener: () => void): void;
	removeEventListener(type: "close", listener: (event: { code?: number }) => void): void;
	removeEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
}

const Id = Type.String({ minLength: 1 });
const ClientId = Type.String({ pattern: "^[^:]+$" });
export const MAX_MESSAGE_CHARS = 100_000;

const threaded = <T extends string, P extends TProperties>(type: T, properties: P) =>
	Type.Union([
		Type.Object({ type: Type.Literal(type), botId: Id, ...properties }, { additionalProperties: false }),
		Type.Object({ type: Type.Literal(type), groupId: Id, ...properties }, { additionalProperties: false }),
	]);

const plain = <T extends string, P extends TProperties>(type: T, properties: P) =>
	Type.Object({ type: Type.Literal(type), ...properties }, { additionalProperties: false });

export const ClientFrameSchema = Type.Union([
	plain("auth", { ticket: Type.String() }),
	threaded("subscribe", { since: Type.Optional(Type.Number()) }),
	threaded("unsubscribe", {}),
	threaded("submit", {
		text: Type.String({ maxLength: MAX_MESSAGE_CHARS }),
		requestId: ClientId,
		attachments: Type.Optional(Type.Array(Id)),
		replyTo: Type.Optional(Id),
		quote: Type.Optional(Type.String()),
		routineId: Type.Optional(Id),
		setup: Type.Optional(Type.Boolean()),
		later: Type.Optional(Type.Boolean()),
	}),
	threaded("stop", {}),
	threaded("retry", { entryId: Id }),
	threaded("answer", { entryId: Id, requestId: Id, value: Type.String() }),
]);
export type ClientFrame = Static<typeof ClientFrameSchema>;

const OpsSchema = Type.Array(Type.Unsafe<Op>(Type.Array(Type.Unknown(), { minItems: 1 })));

export const ServerEventSchema = Type.Union([
	Type.Object({ kind: Type.Literal("bot"), bot: BotSchema }),
	Type.Object({ kind: Type.Literal("bot-removed"), botId: Id }),
	Type.Object({ kind: Type.Literal("bot-activity"), botId: Id, preview: Type.String(), at: Type.Number() }),
	Type.Object({
		kind: Type.Literal("bot-status"),
		botId: Id,
		status: Type.Optional(BotStatusSchema),
		needsYou: Type.Optional(Type.Boolean()),
		unread: Type.Optional(Type.Number()),
		unreadRev: Type.Optional(Type.Number()),
	}),
	Type.Object({ kind: Type.Literal("group"), group: GroupSchema }),
	Type.Object({ kind: Type.Literal("inbox"), item: InboxItemSchema }),
	Type.Object({ kind: Type.Literal("approval"), approval: ApprovalSchema }),
	Type.Object({ kind: Type.Literal("computer"), state: ComputerStateSchema, botId: Type.Optional(Type.String()) }),
	Type.Object({ kind: Type.Literal("cursor"), botId: Id, x: Type.Number(), y: Type.Number(), click: Type.Boolean() }),
	Type.Object({ kind: Type.Literal("screen-step"), botId: Id, label: Type.String({ maxLength: 80 }) }),
	Type.Object({ kind: Type.Literal("routines"), botId: Id }),
	Type.Object({ kind: Type.Literal("page"), pageId: Id, version: Type.Number() }),
]);
export type ServerEvent = Static<typeof ServerEventSchema>;

export const ServerFrameSchema = Type.Union([
	plain("ready", { accountId: Id }),
	threaded("view", { version: Type.Number(), view: ConversationViewSchema }),
	threaded("ops", { version: Type.Number(), ops: OpsSchema }),
	plain("event", { event: ServerEventSchema }),
	plain("error", { code: Type.String(), message: Type.String(), requestId: Type.Optional(Id) }),
	plain("ack", { requestId: Id }),
]);
export type ServerFrame = Static<typeof ServerFrameSchema>;

export type Frame = ClientFrame | ServerFrame;
const FrameSchema = Type.Union([ClientFrameSchema, ServerFrameSchema]);

export function encodeFrame(frame: Frame): string {
	return JSON.stringify(frame);
}

export function requestIdIn(text: string): string | undefined {
	try {
		const id: unknown = (JSON.parse(text) as { requestId?: unknown } | null)?.requestId;
		return typeof id === "string" && id ? id : undefined;
	} catch {
		return undefined;
	}
}

export function decodeFrame(text: string): Frame {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new ProtocolError("", "frame is not valid JSON");
	}
	const frame = parse(FrameSchema, value);
	if (frame.type === "ops")
		frame.ops.forEach((op, index) => {
			try {
				assertValidOp(op);
			} catch (error) {
				throw new ProtocolError(`/ops/${index}`, error instanceof Error ? error.message : "invalid op");
			}
		});
	return frame;
}
