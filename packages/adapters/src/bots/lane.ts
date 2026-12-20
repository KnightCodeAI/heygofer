import { AsyncLocalStorage } from "node:async_hooks";
import { meta } from "@heygofer/core/bots";
import type { Grant } from "@heygofer/protocol";
import type { Sql } from "@heygofer/ports";
import type { ToolRegistration } from "@knightcode/durable";

export const ALONGSIDE = "alongside_routine";

export type RunningBeside = {
	requestId: string;
	routineId: string;
	name: string;
	grant?: Grant & { tellOnly?: boolean };
	startedAt?: number;
	submissionId?: number;
	conversationId?: string;
};

export const runningBeside = async (sql: Sql, botId: string): Promise<RunningBeside | undefined> =>
	(JSON.parse((await meta(sql, botId, ALONGSIDE)) || "null") as RunningBeside | null) ?? undefined;

const callingConversation = new AsyncLocalStorage<string>();

export const conversationOfCall = (): string | undefined => callingConversation.getStore();

export const inItsConversation = (tool: ToolRegistration): ToolRegistration => ({
	...tool,
	execute: (args, api, context) =>
		callingConversation.run(String(api.conversationId), () => tool.execute(args, api, context)),
});

export async function laneBusy(sql: Sql, botId: string): Promise<boolean> {
	return (await meta(sql, botId, "status")) === "working" || Boolean(await meta(sql, botId, ALONGSIDE));
}

export async function alongsideRunning(sql: Sql, botId: string): Promise<boolean> {
	return Boolean(await meta(sql, botId, ALONGSIDE));
}
