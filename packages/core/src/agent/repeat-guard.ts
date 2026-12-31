import type { ToolRegistration } from "@knightcode/durable";
import { ownWords } from "../web/own-words.ts";

export const REPEAT_LIMIT = 3;
const GIVE_UP_AFTER = 2;

export class RepeatGuard {
	#last: { key: string; result: string; count: number; refused: number } | undefined;

	reset(): void {
		this.#last = undefined;
	}

	wrap(tool: ToolRegistration): ToolRegistration {
		const execute = tool.execute as (...args: unknown[]) => Promise<{ output?: unknown; isError?: boolean }>;
		return {
			...tool,
			execute: (async (...args: unknown[]) => {
				const key = `${tool.name}\n${stable(args[0])}`;
				const last = this.#last;
				if (last && last.key === key && last.count >= REPEAT_LIMIT) {
					last.refused += 1;
					const text =
						last.refused >= GIVE_UP_AFTER
							? `Not run: ${tool.name} has been refused ${last.refused} times for repeating. Stop calling it. Tell the owner what you tried and what is blocking you.`
							: `Not run: you made this exact ${tool.name} call ${last.count} times and got the same result each time. Repeating it will not change anything. Try a different approach, or tell the owner what is blocking you.`;
					return ownWords(text);
				}
				const count = (signature: string) => {
					if (this.#last && this.#last.key === key && this.#last.result === signature) this.#last.count += 1;
					else this.#last = { key, result: signature, count: 1, refused: 0 };
				};
				let result: Awaited<ReturnType<typeof execute>>;
				try {
					result = await execute(...args);
				} catch (error) {
					count(`error:${error instanceof Error ? error.message : String(error)}`.slice(0, 20_000));
					throw error;
				}
				count(stable(result?.output).slice(0, 20_000));
				return result;
			}) as ToolRegistration["execute"],
		} as ToolRegistration;
	}
}

function stable(value: unknown): string {
	return (
		JSON.stringify(value, (_key, inner: unknown) =>
			inner && typeof inner === "object" && !Array.isArray(inner)
				? Object.fromEntries(
						Object.entries(inner as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
					)
				: inner,
		) ?? ""
	);
}
