import type { Database } from "@heygofer/ports";
import { expect, it, vi } from "vitest";
import { describeFailure, McpServers } from "../src/connectors/index.ts";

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

it("tells a server that cannot be reached from a mistake of ours, and logs the mistake", () => {
	const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
	expect(describeFailure(new TypeError("fetch failed"))).toContain("could not be reached");
	expect(logged).not.toHaveBeenCalled();
	expect(describeFailure(new TypeError("Cannot read properties of undefined"))).toContain("on our side");
	expect(logged).toHaveBeenCalledOnce();
	logged.mockRestore();
});
