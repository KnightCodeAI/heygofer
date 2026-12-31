import { defineTool, type ToolRegistration } from "@knightcode/durable";
import type { ActionIntent } from "../actions/actions.ts";
import { DESTRUCTIVE_REASON } from "./permissions.ts";
import { toldFailure } from "./mcp-failures.ts";
import { gateMessage, type GateResult, gateResult, readFailure, writeFailure } from "../actions/action-tools.ts";
import { cleanSchema, type ServerTool } from "./mcp-servers.ts";

export interface McpToolDeps {
	servers(): Promise<{ appId: string; name: string; usageNote?: string; tools: ServerTool[] }[]>;
	appIds(): Promise<readonly string[]>;
	permission(appId: string, tool: string): Promise<"auto" | "approval" | "blocked" | undefined>;
	gate(
		intent: ActionIntent,
		options: { alwaysAsk: boolean | "app"; reason?: string; read?: boolean },
	): Promise<GateResult>;
	takeResult(actionId: string): string | undefined;
	readDone?(app: string, failure?: string): Promise<void>;
	writeDone?(write: { tool: string; what: string }, failure?: string): Promise<void>;
}

/** Providers accept letters, digits, "_" and "-" in a tool name, up to 64 characters. */
export function toolName(appId: string, tool: string): string {
	return `${appId}_${tool}`.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
}

const text = (value: string, isError = false) => ({
	output: [{ type: "text" as const, text: value }],
	...(isError ? { isError } : {}),
});

export async function mcpServerTools(deps: McpToolDeps): Promise<ToolRegistration[]> {
	if ((await deps.appIds()).length === 0) return [];
	const servers = await deps.servers().catch((error: unknown) => {
		console.error("MCP server tools", error);
		return [];
	});
	const tools: ToolRegistration[] = [];
	const taken = new Set<string>();
	for (const server of servers) {
		for (const tool of server.tools) {
			if (tool.app && !tool.app.visibility.includes("model")) continue;
			const name = toolName(server.appId, tool.name);
			if (taken.has(name)) continue;
			taken.add(name);
			const write = { tool: `${server.appId}.${tool.name}`, what: `${server.name}, ${tool.name}` };
			const done = (failure?: string) =>
				tool.read ? deps.readDone?.(server.name, failure) : deps.writeDone?.(write, failure);
			tools.push(
				defineTool({
					name,
					description: `${server.name}: ${tool.description || tool.name}${server.usageNote ? `\nOwner's usage note: ${server.usageNote}` : ""}`,
					deferred: true,
					parameters: cleanSchema(tool.inputSchema) as never,
					execute: async (input) => {
						const args = input as Record<string, unknown>;
						try {
							if (!(await deps.appIds()).includes(server.appId))
								return text(
									`This bot has no access to ${server.name}. The owner enables it in the bot's settings.`,
									true,
								);
							const permission = await deps.permission(server.appId, tool.name);
							if (permission === undefined) {
								await done("it needs to be connected again.");
								return text(`${server.name} needs to be connected again.`, true);
							}
							if (permission === "blocked")
								return text(`${tool.name} is blocked in ${server.name}'s permissions.`, true);
							const result = await deps.gate(
								{
									tool: `${server.appId}.${tool.name}`,
									title: `${server.name}: ${tool.name}`,
									target: server.appId,
									args,
								},
								{
									alwaysAsk: permission === "approval" ? "app" : false,
									...(tool.destructive ? { reason: DESTRUCTIVE_REASON } : {}),
									...(tool.read ? { read: true } : {}),
								},
							);
							if (result.decision !== "run") return gateResult(result);
							const response = deps.takeResult(result.actionId);
							await done((tool.read ? readFailure : writeFailure)(result.state, response));
							return response === undefined ? text(gateMessage(result).text, true) : text(response);
						} catch (error) {
							const said = toldFailure(`app ${server.appId}: ${JSON.stringify(tool.name)}`, error);
							await done(said);
							return text(said, true);
						}
					},
				}) as ToolRegistration,
			);
		}
	}
	return tools;
}
