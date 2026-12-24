import type { Database } from "@heygofer/ports";
import { expect, it, vi } from "vitest";
import { McpConnectionClosedError } from "@knightcode/mcp";
import { describeFailure, failedOnOurSide, McpServers } from "../src/connectors/index.ts";
import { validateAuth } from "../src/connectors/mcp-servers.ts";
import { Unreadable } from "../src/vault/index.ts";

const lost = Object.assign(new Error("the database did not answer: timeout exceeded when trying to connect"), {
	name: "DatabaseUnavailable",
});

it("never takes a lost database for a broken server", async () => {
	const written: string[] = [];
	const stored = { mine: { url: "https://mcp.example/mcp", auth: "token" } };
	const database = {
		account: (_id: string, work: (sql: unknown) => Promise<unknown>) =>
			work({
				query: async (text: string) => {
					if (/^\s*(INSERT|UPDATE)/i.test(text)) written.push(text);
					return { rows: [{ value: stored }], rowCount: 1 };
				},
			}),
	} as unknown as Database;
	const servers = new McpServers({
		database,
		accountId: "a",
		credentials: () => ({ read: () => Promise.reject(lost) }) as never,
		redirectUrl: "https://app.example/api/mcp/callback",
		allowPrivate: [],
		builtin: () => undefined,
		readYaml: () => undefined,
	});
	await expect(servers.check("mine")).rejects.toBe(lost);
	await expect(servers.call("mine", "list", {})).rejects.toBe(lost);
	expect(written).toEqual([]);
});

it("tells a server that cannot be reached from a mistake of ours, and logs the mistake without its words", () => {
	const said: string[] = [];
	const logged = vi.spyOn(console, "error").mockImplementation((line: unknown) => void said.push(String(line)));
	const closed = new McpConnectionClosedError();
	for (const cut of [new TypeError("fetch failed"), closed, new Error("MCP response stream failed: terminated")])
		expect(describeFailure(cut)).toContain("could not be reached");
	const refused = new Error("10.0.0.7 is a private address; connectors may only reach public ones");
	expect(describeFailure(new TypeError("fetch failed", { cause: refused }))).toContain("That address is private");
	expect(describeFailure(undefined)).toBe("undefined");
	expect(said).toEqual([]);

	let header: unknown;
	try {
		new Headers({ authorization: "Bearer abc\ndef-SECRET" });
	} catch (error) {
		header = error;
	}
	expect(String(header)).toContain("SECRET");
	expect(describeFailure(header, "app mine: its check")).toContain("on our side");
	expect(describeFailure(new Unreadable(new Error("atob")))).toContain("Disconnect it, then connect it again");
	const frames = new TypeError('"Bearer abc\n    at SECRET-PART" is an invalid header value');
	expect(describeFailure(frames)).toContain("on our side");
	expect(said).toHaveLength(3);
	expect(said[0]).toMatch(/^app mine: its check failed on our side: TypeError\n\s+at /);
	expect(said.join("\n")).not.toContain("SECRET");
	expect(failedOnOurSide(new Error(`MCP response stream failed: ${lost.message}`))).toBe(false);
	const loop = new Error("a");
	loop.cause = loop;
	expect(failedOnOurSide(loop)).toBe(false);
	logged.mockRestore();
});

it.each(["abc\ndef", "abc\0def", "\u201cabc\u201d", "abc\u200b"])(
	"refuses a token that cannot be sent: %j",
	(token) => {
		expect(() => validateAuth({ kind: "token", token })).toThrow("cannot be sent");
		expect(() => validateAuth({ kind: "token", token: " abc-123 " })).not.toThrow();
	},
);
