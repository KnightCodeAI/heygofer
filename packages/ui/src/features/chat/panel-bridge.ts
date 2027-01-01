// The host side of an MCP App panel (MCP Apps, protocol 2026-01-26): JSON-RPC 2.0 over postMessage with one frame.
// The same messages the desktop coding app answers, minus what a chat panel has no use for: nothing is sent before the
// app's `ui/notifications/initialized`, a tool call goes to the owner for approval, and anything else answers -32601.

export const PANEL_PROTOCOL = "2026-01-26";
export const PANEL_MIN_HEIGHT = 48;
export const PANEL_MAX_HEIGHT = 720;

type Json = Record<string, unknown>;
type Message = {
	jsonrpc: "2.0";
	id?: number | string;
	method?: string;
	params?: unknown;
	result?: unknown;
	error?: unknown;
};

export interface PanelHost {
	post(message: Message): void;
	theme(): "light" | "dark";
	input: unknown;
	result: unknown;
	fallbackText: string;
	tool: string;
	onSize(height: number): void;
	callTool(name: string, args: Record<string, unknown>): Promise<void>;
	openLink(url: string): void;
}

const failure = (code: number, message: string) => ({ code, message });

export class PanelBridge {
	readonly #host: PanelHost;
	#initialized = false;

	constructor(host: PanelHost) {
		this.#host = host;
	}

	async receive(data: unknown): Promise<void> {
		const message = data as Message;
		if (
			typeof message !== "object" ||
			message === null ||
			message.jsonrpc !== "2.0" ||
			typeof message.method !== "string"
		)
			return;
		const params = (typeof message.params === "object" && message.params !== null ? message.params : {}) as Json;
		if (message.id === undefined) return this.#notification(message.method, params);
		const id = message.id;
		try {
			this.#host.post({ jsonrpc: "2.0", id, result: await this.#answer(message.method, params) });
		} catch (error) {
			const shaped =
				error instanceof Error
					? failure(-32000, error.message)
					: typeof error === "object" && error !== null && "code" in error
						? error
						: failure(-32000, String(error));
			this.#host.post({ jsonrpc: "2.0", id, error: shaped });
		}
	}

	#notify(method: string, params: Json): void {
		this.#host.post({ jsonrpc: "2.0", method, params });
	}

	#notification(method: string, params: Json): void {
		if (method === "ui/notifications/initialized" && !this.#initialized) {
			this.#initialized = true;
			this.#notify("ui/notifications/tool-input", { arguments: this.#host.input ?? {} });
			this.#notify(
				"ui/notifications/tool-result",
				(this.#host.result as Json | undefined) ?? { content: [{ type: "text", text: this.#host.fallbackText }] },
			);
		} else if (method === "ui/notifications/size-changed" && typeof params.height === "number") {
			this.#host.onSize(Math.max(PANEL_MIN_HEIGHT, Math.min(PANEL_MAX_HEIGHT, Math.ceil(params.height))));
		}
	}

	async #answer(method: string, params: Json): Promise<unknown> {
		switch (method) {
			case "ui/initialize":
				return {
					protocolVersion: PANEL_PROTOCOL,
					hostInfo: { name: "heygofer", version: "1" },
					hostCapabilities: { openLinks: {}, serverTools: {} },
					hostContext: {
						theme: this.#host.theme(),
						displayMode: "inline",
						availableDisplayModes: ["inline"],
						containerDimensions: { maxHeight: PANEL_MAX_HEIGHT },
						locale: navigator.language,
						timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
						platform: "web",
						toolInfo: { tool: { name: this.#host.tool, inputSchema: { type: "object" } } },
					},
				};
			case "ping":
				return {};
			case "ui/request-display-mode":
				return { mode: "inline" };
			case "tools/call": {
				const name = typeof params.name === "string" ? params.name : "";
				const args =
					typeof params.arguments === "object" && params.arguments !== null && !Array.isArray(params.arguments)
						? (params.arguments as Record<string, unknown>)
						: {};
				if (!name) throw failure(-32602, "a tool name is required");
				await this.#host.callTool(name, args);
				return {
					content: [{ type: "text", text: "Sent to the owner for approval. The bot gets the result once it runs." }],
				};
			}
			case "ui/open-link": {
				const url = typeof params.url === "string" ? params.url : "";
				if (!/^https?:\/\//i.test(url)) throw failure(-32000, "only http and https links open");
				this.#host.openLink(url);
				return {};
			}
			default:
				throw failure(-32601, `method not found: ${method}`);
		}
	}
}

export function parsePanelData(text: string | undefined): unknown {
	if (text === undefined) return undefined;
	try {
		return JSON.parse(text) as unknown;
	} catch {
		return undefined;
	}
}
