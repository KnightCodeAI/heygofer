import { AccountConnectors } from "@heygofer/core/connectors";
import { expect, it, vi } from "vitest";
import { botProviders } from "../src/bots/nudge-sources.ts";

it("stops reading a mailbox by ids when the time for the read is over", async () => {
	const stop = new AbortController();
	const execute = vi.fn(async (_tool: string, _input: { signal?: AbortSignal }) => {
		if (execute.mock.calls.length === 2) stop.abort(new Error("out of time"));
		throw new Error("no answer");
	});
	const integration = { tool: async () => ({ version: "1", tags: ["readOnlyHint"] }), execute };
	const connection = vi.spyOn(AccountConnectors.prototype, "latestConnection").mockResolvedValue("ca_1");
	const permissions = vi
		.spyOn(AccountConnectors.prototype, "connections")
		.mockResolvedValue({ gmail: { permissions: { reads: "auto", writes: "ask", tools: {} } } } as never);
	try {
		const mail = botProviders({ connectors: { integration } } as never, "acct-1", "bot-1").find(
			(provider) => provider.id === "mail",
		)!;
		const ids = Array.from({ length: 10 }, (_, n) => `t-${n}`);
		await expect(mail.read("gmail", { ids }, stop.signal)).rejects.toThrow("out of time");
		expect(execute).toHaveBeenCalledTimes(2);
		expect(execute.mock.calls[0]![1].signal).toBe(stop.signal);
	} finally {
		connection.mockRestore();
		permissions.mockRestore();
	}
});
