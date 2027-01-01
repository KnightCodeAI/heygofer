import type { ToolExecutionResult, ToolHookCall } from "@knightcode/durable";
import { expect, it } from "vitest";
import { fenceOutsideResult } from "../src/agent/outside-results.ts";
import { type ObserverToolDeps, observerTools } from "../src/nudges/tools.ts";

it.each([
	{ of: "long data", count: 50, rest: { version: "1", data: { body: "會議紀錄".repeat(1_000) } } },
	{
		of: "long versions and addresses",
		count: 20,
		rest: { version: "v".repeat(1_000), url: `https://a.example/${"x".repeat(2_000)}`, data: { body: "hi" } },
	},
])("shows every record of a source's page, since its cursor has already moved past them all: $of", async (given) => {
	const records = Array.from({ length: given.count }, (_, index) => ({ id: `record-${index}`, ...given.rest }));
	const deps = {
		check: async () => ({ id: "c1", policy: "p1" }),
		engine: { read: async () => ({ sourceId: "mail", records }) },
	} as unknown as ObserverToolDeps;
	const tool = observerTools(deps).find((each) => each.name === "read_source")!;
	const result = (await tool.execute({ input: { sourceId: "mail" } }, {} as never, {} as never)) as ToolExecutionResult;
	const fenced = fenceOutsideResult({ id: "1", name: "read_source", arguments: {} } as unknown as ToolHookCall, result);
	const shown = (fenced.output ?? []).map((part) => (part.type === "text" ? part.text : "")).join("\n");
	expect(shown).not.toContain("left out");
	for (const { id } of records) expect(shown).toContain(`"${id}"`);
});
