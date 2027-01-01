import { ApiError } from "@heygofer/protocol";
import { describe, expect, it } from "vitest";
import { PanelBridge, type PanelHost } from "../src/features/chat/panel-bridge.ts";

const setup = (overrides: Partial<PanelHost> = {}) => {
	const sent: Record<string, unknown>[] = [];
	const calls: { name: string; args: Record<string, unknown> }[] = [];
	const links: string[] = [];
	const sizes: number[] = [];
	const bridge = new PanelBridge({
		post: (message) => void sent.push(message as Record<string, unknown>),
		theme: () => "dark",
		input: { city: "Pune" },
		result: { content: [{ type: "text", text: "31°C" }], structuredContent: { temperature: 31 } },
		fallbackText: "31°C",
		tool: "forecast",
		onSize: (height) => void sizes.push(height),
		callTool: async (name, args) => void calls.push({ name, args }),
		openLink: (url) => void links.push(url),
		...overrides,
	});
	return { bridge, sent, calls, links, sizes };
};

describe("an MCP App panel's host", () => {
	it("answers ui/initialize, and sends the tool's input and result only once the panel says it is ready", async () => {
		const { bridge, sent } = setup();
		await bridge.receive({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: { appCapabilities: {} } });
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({
			id: 1,
			result: { protocolVersion: "2026-01-26", hostContext: { theme: "dark", displayMode: "inline" } },
		});
		await bridge.receive({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
		expect(sent.slice(1)).toEqual([
			{ jsonrpc: "2.0", method: "ui/notifications/tool-input", params: { arguments: { city: "Pune" } } },
			{
				jsonrpc: "2.0",
				method: "ui/notifications/tool-result",
				params: { content: [{ type: "text", text: "31°C" }], structuredContent: { temperature: 31 } },
			},
		]);
		await bridge.receive({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
		expect(sent).toHaveLength(3);
	});
	it("falls back to the text result when the whole result was too large for the card", async () => {
		const { bridge, sent } = setup({ result: undefined });
		await bridge.receive({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
		expect(sent[1]).toMatchObject({
			method: "ui/notifications/tool-result",
			params: { content: [{ type: "text", text: "31°C" }] },
		});
	});
	it("sends a tool call for approval, opens only web links, and keeps the height in bounds", async () => {
		const { bridge, sent, calls, links, sizes } = setup();
		await bridge.receive({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name: "refresh", arguments: { city: "Delhi" } },
		});
		expect(calls).toEqual([{ name: "refresh", args: { city: "Delhi" } }]);
		expect(sent.at(-1)).toMatchObject({
			id: 2,
			result: { content: [{ type: "text", text: expect.stringMatching(/approval/) }] },
		});
		await bridge.receive({ jsonrpc: "2.0", id: 3, method: "ui/open-link", params: { url: "javascript:alert(1)" } });
		expect(sent.at(-1)).toMatchObject({ id: 3, error: { code: -32000 } });
		await bridge.receive({ jsonrpc: "2.0", id: 4, method: "ui/open-link", params: { url: "https://example.com/" } });
		expect(links).toEqual(["https://example.com/"]);
		await bridge.receive({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 5000 } });
		await bridge.receive({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 3 } });
		expect(sizes).toEqual([720, 48]);
	});
	it("gives the panel the server's refusal as a plain error it can read on the other side of the frame", async () => {
		const words = "One of your Block rules covers this, so it did not run.";
		const { bridge, sent } = setup({ callTool: async () => Promise.reject(new ApiError(403, "blocked", words)) });
		await bridge.receive({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "refresh" } });
		expect(structuredClone(sent)).toEqual([{ jsonrpc: "2.0", id: 5, error: { code: -32000, message: words } }]);
	});
	it("says when a call is refused, and answers unknown methods with -32601", async () => {
		const { bridge, sent } = setup({
			callTool: async () => Promise.reject(new Error("The panel may not call secret_tool.")),
		});
		await bridge.receive({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "secret_tool" } });
		expect(sent.at(-1)).toMatchObject({
			id: 5,
			error: { code: -32000, message: "The panel may not call secret_tool." },
		});
		await bridge.receive({ jsonrpc: "2.0", id: 6, method: "resources/read", params: { uri: "ui://x" } });
		expect(sent.at(-1)).toMatchObject({ id: 6, error: { code: -32601 } });
		await bridge.receive({ hello: "world" });
		expect(sent).toHaveLength(2);
	});
});
