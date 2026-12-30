import type { IntegrationProvider } from "@heygofer/ports";
import { expect, it } from "vitest";
import type { ActionIntent } from "../src/actions/actions.ts";
import { appToolTarget, appTools, executeAppTool } from "../src/connectors/app-tools.ts";

const ACCOUNTS = [
	{ id: "ca_1", label: "Personal", main: true, status: "connected" },
	{ id: "ca_2", label: "Work", main: false, status: "connected" },
];
const TOOL = { slug: "GMAIL_SEND_EMAIL", toolkit: { slug: "gmail" }, tags: [], input_parameters: {}, name: "Send" };
const sender = () => {
	const sent: string[] = [];
	const context = {
		provider: {
			tools: async () => [TOOL],
			tool: async () => TOOL,
			connectionStatus: async () => "ACTIVE",
			execute: async (_tool: string, call: { connectionId: string }) => void sent.push(call.connectionId),
		} as unknown as IntegrationProvider,
		accountId: "acct-1",
		appIds: async () => ["gmail"],
		connectors: {
			servers: () => ({ config: async () => undefined }),
			latestConnection: async () => ACCOUNTS[0],
			catalog: async () => [
				{
					id: "gmail",
					name: "Gmail",
					connection: { status: "connected" },
					accounts: ACCOUNTS,
					permissions: { tools: {}, reads: "auto", writes: "auto" },
				},
			],
			connectionFor: async (_app: string, label?: string) =>
				ACCOUNTS.find((account) => account.label === label) ?? ACCOUNTS[0],
		} as never,
	};
	return { sent, context };
};

it("runs an app action only on the account it was checked for", async () => {
	const { sent, context } = sender();
	const send = (args: Record<string, unknown>, target: string) =>
		executeAppTool("gmail", TOOL.slug, args, target, "approved", context);
	await expect(send({ account: "Work" }, "gmail")).rejects.toThrow("would now run on gmail:work, so nothing was sent");
	await expect(send({}, "gmail:work")).rejects.toThrow("nothing was sent");
	expect(sent).toEqual([]);
	await send({ account: "Work" }, await appToolTarget("gmail", TOOL.slug, { account: "Work" }, context));
	await send({}, await appToolTarget("gmail", TOOL.slug, {}, context));
	expect(sent).toEqual(["ca_2", "ca_1"]);
});

it("asks about an app action on the account it runs on, however the bot spells the account's field", async () => {
	const asked: ActionIntent[] = [];
	const [send] = await appTools({
		...sender().context,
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
