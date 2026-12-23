import { expect, it } from "vitest";
import { myComputerTool } from "../src/bots/my-computer.ts";

const said = async (output: string) => {
	const tool = myComputerTool(async () => ({ ok: true, exitCode: 0, output }));
	const result = await tool.execute({ command: "cat log" }, {} as never, {} as never);
	return (result.output as { text: string }[])[0]!.text;
};

it("removes a key at the cut of a long command output, and does not read all of an endless one", async () => {
	const text = await said(`${"x".repeat(19_990)} sk-ant-abcdefghijklmnopqrstuvwx and more`);
	expect(text).toMatch(/x \[redacted$/);
	const start = performance.now();
	expect(await said("eyJ-".repeat(2_000_000))).toHaveLength("exit 0\n".length + 20_000);
	expect(performance.now() - start).toBeLessThan(2_000);
});
