import type { IntegrationProvider } from "@heygofer/ports";
import { expect, it } from "vitest";
import type { ActionIntent } from "../src/actions/actions.ts";
import { appTools } from "../src/connectors/app-tools.ts";

it("asks about an app action on the account it runs on, however the bot spells the account's field", async () => {
	const accounts = [
		{ id: "ca_1", label: "Personal", main: true, status: "connected" },
		{ id: "ca_2", label: "Work", main: false, status: "connected" },
	];
	const tool = { slug: "GMAIL_SEND_EMAIL", toolkit: { slug: "gmail" }, tags: [], input_parameters: {}, name: "Send" };
	const asked: ActionIntent[] = [];
	const [send] = await appTools({
		provider: {
			tools: async () => [tool],
			tool: async () => tool,
			connectionStatus: async () => "ACTIVE",
		} as unknown as IntegrationProvider,
		accountId: "acct-1",
		appIds: async () => ["gmail"],
		connectors: {
			servers: () => ({ config: async () => undefined }),
			latestConnection: async () => accounts[0],
			catalog: async () => [
				{
					id: "gmail",
					name: "Gmail",
					connection: { status: "connected" },
					accounts,
					permissions: { tools: {}, reads: "auto", writes: "auto" },
				},
			],
			connectionFor: async (_app: string, label?: string) =>
				accounts.find((account) => account.label === label) ?? accounts[0],
		} as never,
		gate: async (intent) => {
			asked.push(intent);
			return { decision: "refuse", reason: "blocked" } as never;
		},
		takeResult: () => undefined,
	});
	const call = (args: Record<string, unknown>) =>
		(send!.execute as (args: unknown, api: unknown, context: unknown) => Promise<{ isError?: boolean }>)(args, {}, {});
	await call({ "account\0": "Work" });
	expect(asked).toMatchObject([{ target: "gmail:work", args: { account: "Work" } }]);
	expect(await call({ account: "Personal", "account\0": "Work" })).toMatchObject({ isError: true });
	expect(asked).toHaveLength(1);
});
