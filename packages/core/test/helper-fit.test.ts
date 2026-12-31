import type { Models } from "@knightcode/ai";
import { describe, expect, it } from "vitest";
import { HelperAway, modelHelper } from "../src/memory/index.ts";

const helper = (
	provider: string,
	reply: object,
	sent: string[] = [],
	limits = { contextWindow: 4_096, maxTokens: 1_024 },
) =>
	modelHelper(
		{
			getModel: () => ({ provider, id: "m", ...limits }),
			completeSimple: async (_model: unknown, asked: { messages: { content: string }[] }) => {
				sent.push(asked.messages[0]!.content);
				return { content: [{ type: "text", text: "ok" }], stopReason: "stop", ...reply };
			},
		} as unknown as Models,
		{ provider, modelId: "m" },
	);

describe("a helper's request", () => {
	it("is cut in the middle when the model has no room for it, and left alone when it has", async () => {
		const sent: string[] = [];
		const ask = helper("local-1", {}, sent);
		await ask("system", "short");
		await ask("system", `START ${"x".repeat(50_000)} END`);
		await ask("system", `START ${"字".repeat(20_000)} END`);
		expect(sent[0]).toBe("short");
		for (const long of sent.slice(1)) {
			expect(long).toMatch(/^START [\s\S]* END$/);
			expect(long).toContain("left out, since it did not fit");
			expect(Buffer.byteLength(long)).toBeLessThanOrEqual((4_096 - 1_024) * 3);
		}
	});

	it("keeps its words when the model may answer with its whole window, as many of the providers' do", async () => {
		const sent: string[] = [];
		const asked = `START ${"x".repeat(60_000)} END`;
		await helper("groq", {}, sent, { contextWindow: 131_072, maxTokens: 131_072 })("system", asked);
		await helper("openrouter", {}, sent, { contextWindow: 0, maxTokens: 8_192 })("system", asked);
		expect(sent.map((text) => text === asked)).toEqual([true, true]);
	});

	it("tells a model on the owner's computer that did not answer from one of a provider", async () => {
		const failed = { stopReason: "error", errorMessage: "424 Ollama: Your computer is not reachable" };
		await expect(helper("local-1", failed)("s", "u")).rejects.toEqual(
			new HelperAway("Ollama: Your computer is not reachable"),
		);
		await expect(helper("anthropic", failed)("s", "u")).rejects.not.toBeInstanceOf(HelperAway);
	});
});
