import { defineTool } from "@knightcode/durable";
import { num, obj, opt, str } from "@knightcode/schema";
import type { ActionIntent, ActionState } from "./actions.ts";
import { APPROVAL_WAITING } from "../threads/model-reply.ts";
import { ownWords, withOwnWords } from "../web/own-words.ts";

export type GateResult =
	| { decision: "refuse"; reason: string }
	| { decision: "ask"; approvalId: string }
	| { decision: "run"; actionId: string; state: ActionState; error?: string };

export type Gate = (
	intent: ActionIntent,
	options?: { alwaysAsk?: boolean | "app"; reason?: string },
) => Promise<GateResult>;

const DONE = "Done.";
const QUEUED = "Queued for delivery.";
const FAILED = "Not done: it failed. Do not say it was done.";

export function gateMessage(result: GateResult): { text: string; isError: boolean } {
	switch (result.decision) {
		case "refuse":
			return { text: `Not done: ${result.reason}`, isError: true };
		case "ask":
			return {
				text: APPROVAL_WAITING,
				isError: false,
			};
		case "run":
			return result.state === "sent" || result.state === "confirmed"
				? { text: DONE, isError: false }
				: result.state === "unknown"
					? { text: "Sent, but whether it arrived is unknown; it will not be resent. Tell the owner.", isError: true }
					: result.state === "failed"
						? { text: FAILED, isError: true }
						: { text: QUEUED, isError: false };
	}
}

export const TOOL_ERROR = "The tool reported an error";

export const readFailure = (state: ActionState, response = ""): string | undefined =>
	state === "failed" || state === "unknown" || response.startsWith(`${TOOL_ERROR}:\n`)
		? response.slice(response.indexOf("\n") + 1)
		: undefined;

export const writeFailure = (state: ActionState, response?: string): string | undefined => {
	const failure = readFailure(state, response);
	return failure !== undefined && state === "unknown" ? `it may have gone through. ${failure}`.trim() : failure;
};

export const END_TURN = { terminate: true } as const;

export function gateResult(result: GateResult) {
	const message = gateMessage(result);
	if (result.decision === "run" && result.state === "failed" && result.error)
		return withOwnWords(
			{ output: [{ type: "text" as const, text: result.error }], isError: true },
			{ before: `${message.text} What came back:` },
		);
	return { ...ownWords(message.text, message.isError), ...(result.decision === "ask" ? { control: END_TURN } : {}) };
}

export function githubCommentTool(gate: Gate) {
	return defineTool({
		name: "comment_on_github",
		description:
			"Comment on a GitHub pull request or issue as the HeyGofer app. The owner's approval rules and the routine's grant apply.",
		deferred: true,
		parameters: obj({ repo: str(), number: num(), body: str() }),
		execute: async (args) => {
			const repo = args.repo.toLowerCase();
			const result = await gate({
				tool: "github.comment",
				title: `Comment on ${repo}#${args.number}`,
				target: repo,
				args: { ...args, repo },
			});
			return gateResult(result);
		},
	});
}

export function sendEmailTool(gate: Gate) {
	return defineTool({
		name: "send_email",
		description:
			"Send an email from your own address, not the owner's (for theirs, use their email app). To answer a read_email mail, pass its id as inReplyTo.",
		parameters: obj({
			to: str(),
			subject: str(),
			body: str(),
			inReplyTo: opt(str()),
		}),
		execute: async (args) => {
			const result = await gate({
				tool: "email.send",
				title: `Email ${args.to}: ${args.subject}`.slice(0, 200),
				target: args.to,
				args,
			});
			return gateResult(result);
		},
	});
}
