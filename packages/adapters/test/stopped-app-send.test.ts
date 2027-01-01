import { AccountConnectors, type ConnectorsConfig } from "@heygofer/core/connectors";
import type { ToolRegistration } from "@knightcode/durable";
import { afterEach, expect, it, vi } from "vitest";
import type { BotActionsConfig } from "../src/bots/actions.ts";
import { connectorAdapter } from "../src/bots/connectors.ts";
import { inItsConversation } from "../src/bots/lane.ts";

afterEach(() => vi.restoreAllMocks());

it.each([
	["goes on", false, 1, { ok: true, confirmed: true }],
	[
		"is stopped while its settings are read",
		true,
		0,
		{ ok: false, error: "The run was stopped or interrupted, so this was not sent to the app.", retryable: false },
	],
])("a call to an MCP server whose run %s", async (_case, stops, sent, answer) => {
	const stop = new AbortController();
	const query = async (text: string) => ({
		rows: text.includes("bot_settings") ? [{ value: { appIds: ["issues"] } }] : [],
	});
	const database = { account: (_id: string, use: (sql: unknown) => unknown) => Promise.resolve(use({ query })) };
	const config = async () => {
		if (stops) stop.abort();
		return { url: "https://issues.example/mcp" };
	};
	vi.spyOn(AccountConnectors.prototype, "servers").mockReturnValue({ config } as never);
	const call = vi.spyOn(AccountConnectors.prototype, "mcpCall").mockResolvedValue({ text: "opened", isError: false });
	const adapter = connectorAdapter(
		{ database } as unknown as ConnectorsConfig,
		{} as BotActionsConfig,
		"acct-1",
		"bot-1",
		"issues.create_issue",
	)!;
	const intent = { tool: "issues.create_issue", title: "Open an issue", args: { title: "T" } };
	const tool = inItsConversation({
		execute: () => adapter.send({ id: "action-1", intent } as never),
	} as unknown as ToolRegistration);
	const result = await tool.execute({}, { conversationId: 1 } as never, { abortSignal: stop.signal } as never);
	expect(result).toEqual(answer);
	expect(call).toHaveBeenCalledTimes(sent);
});
