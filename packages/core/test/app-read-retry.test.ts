import type { IntegrationProvider } from "@heygofer/ports";
import { expect, it, vi } from "vitest";
import { OutcomeUnknown } from "../src/actions/actions.ts";
import { pinFiles } from "../src/connectors/app-files.ts";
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
	await executeAppTool("gmail", "GMAIL_FETCH_EMAILS", {}, "gmail", "automatic", context);
	await executeAppTool("gmail", "GMAIL_SEND_EMAIL", {}, "gmail", "approved", context);
	expect(sent).toEqual([
		{ tool: "GMAIL_FETCH_EMAILS", read: true, signal },
		{ tool: "GMAIL_SEND_EMAIL", read: false, signal: undefined },
	]);
});

it.each([
	["whose answer still comes", false],
	["that is cut off", true],
])(
	"sends nothing when the run was stopped during a lookup %s, and does not call the outcome unknown",
	async (_case, cut) => {
		const execute = vi.fn();
		for (const [tool, tags] of [
			["GMAIL_FETCH_EMAILS", ["readOnlyHint"]],
			["GMAIL_SEND_EMAIL", []],
		] as const) {
			const stop = new AbortController();
			const status = vi.fn(async () => {
				stop.abort();
				if (cut) stop.signal.throwIfAborted();
				return "ACTIVE";
			});
			const catalog = vi.fn(async (_filter: unknown, _signal?: AbortSignal) => [
				{ id: "gmail", connection: { status: "connected" }, permissions: { tools: {}, reads: "auto", writes: "auto" } },
			]);
			const failed = await executeAppTool("gmail", tool, {}, "gmail", "approved", {
				signal: stop.signal,
				provider: {
					tool: async () => ({ slug: tool, toolkit: { slug: "gmail" }, tags, input_parameters: {} }),
					connectionStatus: status,
					execute,
				},
				accountId: "acct-1",
				appIds: async () => ["gmail"],
				connectors: { catalog, connectionFor: async () => ({ id: "ca_1", main: true }) },
			} as never).catch((error: unknown) => error);
			expect(status).toHaveBeenCalledOnce();
			expect(catalog.mock.calls[0]?.[1]).toBe(stop.signal);
			expect(failed).toEqual(new Error("The run was stopped or interrupted, so this was not sent to the app."));
			expect(failed).not.toBeInstanceOf(OutcomeUnknown);
		}
		expect(execute).not.toHaveBeenCalled();
	},
);

it.each([
	["before its files are sent", 0],
	["between two files", 1],
])("uploads no file after a stop %s", async (_when, before) => {
	const stop = new AbortController();
	const bytes = new TextEncoder().encode("v1");
	const file = { id: "f1", name: "contract.pdf", mime: "application/pdf", bytes };
	let reads = 0;
	const readFile = async () => {
		if (reads++ === before) stop.abort();
		return file;
	};
	const upload = vi.fn(async () => ({ s3key: "key-1" }));
	const execute = vi.fn();
	const slot = { type: "object", file_uploadable: true };
	const pinned = await pinFiles({ properties: { file: slot } }, { file: { file: "f1" } }, async () => file);
	const sending = executeAppTool(
		"gmail",
		"GMAIL_SEND_EMAIL",
		{ first: pinned.file, second: pinned.file },
		"gmail",
		"approved",
		{
			signal: stop.signal,
			provider: {
				tool: async (slug: string) => ({
					slug,
					toolkit: { slug: "gmail" },
					tags: [],
					input_parameters: { properties: { first: slot, second: slot } },
				}),
				connectionStatus: async () => "ACTIVE",
				upload,
				execute,
			},
			readFile,
			accountId: "acct-1",
			appIds: async () => ["gmail"],
			connectors: {
				catalog: async () => [
					{
						id: "gmail",
						connection: { status: "connected" },
						permissions: { tools: {}, reads: "auto", writes: "auto" },
					},
				],
				connectionFor: async () => ({ id: "ca_1", main: true }),
			},
		} as never,
	);
	await expect(sending).rejects.toThrow("The run was stopped or interrupted, so this was not sent to the app.");
	expect(upload).toHaveBeenCalledTimes(before);
	expect(execute).not.toHaveBeenCalled();
});
