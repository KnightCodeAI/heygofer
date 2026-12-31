import { configure, defineTool, type ToolRegistration } from "@knightcode/durable";
import { obj, opt, str } from "@knightcode/schema";
import { ownWords, withOwnWords } from "../web/own-words.ts";
import { FLEET_TOOL_NAMES } from "./fleet.ts";

export const HELPER_EXCLUDED = new Set([
	...FLEET_TOOL_NAMES,
	"message_bot",
	"start_helper",
	"save_note",
	"site_note",
	"forget_note",
	"my_routines",
	"update_bot",
]);

export const helperTools = (tools: readonly ToolRegistration[]) =>
	tools.filter((tool) => !HELPER_EXCLUDED.has(tool.name));

export interface HelperRole {
	name: string;
	description: string;
	instructions: string;
}

export function helperTask(
	task: string,
	presetName: string | undefined,
	presets: readonly HelperRole[],
): { task: string } | { error: string } {
	if (!presetName?.trim()) return { task };
	const preset = presets.find((candidate) => candidate.name.toLowerCase() === presetName.trim().toLowerCase());
	if (!preset)
		return {
			error: presets.length
				? `There is no helper preset "${presetName}". The presets are: ${presets.map((candidate) => candidate.name).join(", ")}.`
				: "There are no helper presets. Start the helper with a task alone.",
		};
	return {
		task: `You are working as the "${preset.name}" helper. Follow these instructions for the task below.\n\n${preset.instructions}\n\nYour task:\n${task}`,
	};
}

export type HelperCardUpdate = (
	helperId: string,
	card: { title: string; state: "running" | "completed" | "failed"; result?: string },
) => Promise<void>;

export function startHelperTool(deps: {
	tools: () => readonly ToolRegistration[];
	inherit(childKey: string): Promise<void>;
	presets?: () => Promise<readonly HelperRole[]>;
	card?: HelperCardUpdate;
}) {
	return defineTool({
		name: "start_helper",
		description:
			"Hand a self-contained task to a short-lived helper and get its answer back. `preset` gives the helper one of the owner's helper presets as its role (list_abilities names them).",
		parameters: obj({ task: str(), preset: opt(str({ description: "The name of a helper preset" })) }),
		replay: "safe",
		execute: async (args, api, context) => {
			const given = helperTask(args.task, args.preset, args.preset ? ((await deps.presets?.()) ?? []) : []);
			if ("error" in given) return ownWords(given.error);
			const removed = deps.tools().filter((tool) => HELPER_EXCLUDED.has(tool.name));
			const childId = await api.commit(async (tx) => {
				const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
				if (existing !== undefined) return existing.id;
				const created = await tx.createConversation({ ownership: { kind: "task", taskId: api.taskId } });
				await configure(tx, created.id, { tools: { remove: removed } });
				return created.id;
			}, context);
			await deps.inherit(String(childId));
			const title = (args.preset ? `${args.preset}: ${args.task}` : args.task).slice(0, 200);
			const card = async (state: "running" | "completed" | "failed", result?: string) => {
				try {
					await deps.card?.(String(childId), {
						title,
						state,
						...(result ? { result: result.slice(0, 2000) } : {}),
					});
				} catch (error) {
					console.error(`helper ${childId}: its card was not updated to ${state}`, error);
				}
			};
			const stopped = (said: string, status: string) =>
				withOwnWords({ output: [], isError: true, details: { helper: String(childId), status } }, { before: said });
			await api.details({ helper: String(childId), status: "running" }, context);
			await card("running");
			const child = await api.conversation(childId, context);
			if (!child) {
				await card("failed");
				return stopped("The helper could not start.", "running");
			}
			let text: string;
			try {
				const submission = await child.submit(
					{ type: "input", content: given.task, requestId: `helper:${api.taskId}` },
					context,
				);
				const settled = await submission.wait(context);
				await api.details(
					{ helper: String(childId), status: settled.status === "done" ? "completed" : "failed" },
					context,
				);
				if (settled.status !== "done" || settled.type !== "input") {
					await card("failed");
					return stopped("The helper did not finish.", "failed");
				}
				const answer = await api.commit((tx) => tx.entry(settled.answer), context);
				const message = answer?.model?.[0] as { content?: { type: string; text?: string }[] } | undefined;
				text =
					(message?.content ?? [])
						.filter((block) => block.type === "text")
						.map((block) => block.text)
						.join("") || "(no answer)";
			} catch (error) {
				await card("failed");
				throw error;
			}
			await card("completed", text);
			return { output: [{ type: "text" as const, text }] };
		},
	});
}
