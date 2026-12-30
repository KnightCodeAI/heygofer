import type { IntegrationProvider } from "@heygofer/ports";
import { expect, it } from "vitest";
import { executeAppTool } from "../src/connectors/app-tools.ts";

it("tells the app provider which calls are reads, and passes the run's stop only for those", async () => {
	const sent: { tool: string; read: boolean | undefined; signal: AbortSignal | undefined }[] = [];
	const tools: Record<string, string[]> = { GMAIL_FETCH_EMAILS: ["readOnlyHint"], GMAIL_SEND_EMAIL: [] };
	const provider = {
		tool: async (slug: string) => ({ slug, toolkit: { slug: "gmail" }, tags: tools[slug], input_parameters: {} }),
		connectionStatus: async () => "ACTIVE",
		execute: async (tool: string, input: { read?: boolean; signal?: AbortSignal }) =>
			void sent.push({ tool, read: input.read, signal: input.signal }),
	} as unknown as IntegrationProvider;
	const { signal } = new AbortController();
	const context = {
		signal,
		provider,
		accountId: "acct-1",
		appIds: async () => ["gmail"],
		connectors: {
			catalog: async () => [
				{ id: "gmail", connection: { status: "connected" }, permissions: { tools: {}, reads: "auto", writes: "auto" } },
			],
			connectionFor: async () => ({ id: "ca_1", main: true }),
		},
	} as never;
	await executeAppTool("gmail", "GMAIL_FETCH_EMAILS", {}, "automatic", context);
	await executeAppTool("gmail", "GMAIL_SEND_EMAIL", {}, "approved", context);
	expect(sent).toEqual([
		{ tool: "GMAIL_FETCH_EMAILS", read: true, signal },
		{ tool: "GMAIL_SEND_EMAIL", read: false, signal: undefined },
	]);
});
