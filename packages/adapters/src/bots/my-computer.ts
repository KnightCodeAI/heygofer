import { redactedStart } from "@heygofer/core/memory";
import type { ExecResult } from "@heygofer/core/desktop";
import { ownWords } from "@heygofer/core/web";
import { defineTool, type ToolRegistration } from "@knightcode/durable";
import { obj, str } from "@knightcode/schema";

const OUTPUT_MAX = 20_000;
const OUTPUT_READ = 200_000;

export function myComputerTool(exec: (session: string, command: string) => Promise<ExecResult>): ToolRegistration {
	const session = crypto.randomUUID();
	return defineTool({
		name: "run_on_my_computer",
		description:
			"Run a shell command on the owner's own computer through the HeyGofer desktop app. The owner is asked before the first command; it fails when the computer is offline.",
		deferred: true,
		parameters: obj({ command: str() }),
		execute: async (args) => {
			const result = await exec(session, args.command);
			if (!result.ok && result.own) return ownWords(result.error);
			if (!result.ok) return { output: [{ type: "text" as const, text: result.error }], isError: true };
			const output = redactedStart(result.output, OUTPUT_MAX, OUTPUT_READ);
			const cut = result.output.length > OUTPUT_MAX ? "\n(Part of a long output is not shown.)" : "";
			return {
				output: [{ type: "text" as const, text: `exit ${result.exitCode}\n${output}${cut}` }],
				...(result.exitCode === 0 ? {} : { isError: true }),
			};
		},
	}) as ToolRegistration;
}
