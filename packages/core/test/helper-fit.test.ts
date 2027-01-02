import type { Models } from "@knightcode/ai";
import { describe, expect, it } from "vitest";
import { HelperAway, modelHelper } from "../src/memory/index.ts";
import { prepareSkill } from "../src/skills/prepare.ts";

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
		for (const first of ["", "x"]) await ask("system", first + "\u{1f600}".repeat(9_000));
		expect(sent.slice(3).map((text) => text.isWellFormed())).toEqual([true, true]);
	});

	it("is not asked of a model that has no room for it, when the answer replaces the text", async () => {
		const sent: string[] = [];
		const skill = { name: "parcels", description: "Use when", content: "Step. ".repeat(4_000) };
		await expect(prepareSkill(helper("local-1", {}, sent), skill)).rejects.toThrow("longer than this model can read");
		expect(sent).toEqual([]);
	});

	it("goes out whole to a provider's model, which has more letters to a token than we count", async () => {
		const sent: string[] = [];
		const asked = `START ${"A plain sentence. ".repeat(25_000)} END`;
		await helper("anthropic", {}, sent, { contextWindow: 128_000, maxTokens: 8_192 })("system", asked);
		await helper("openrouter", {}, sent, { contextWindow: 0, maxTokens: 8_192 })("system", asked);
		expect(sent.map((text) => text === asked)).toEqual([true, true]);
	});

	it("tells a model on the owner's computer that did not answer from one of a provider", async () => {
		const message = "Ollama: Your computer is not reachable";
		const refused = JSON.stringify({ message, type: "local_model_unreachable" });
		const failed = { stopReason: "error", errorMessage: `424 ${refused}` };
		await expect(helper("local-1", failed)("s", "u")).rejects.toEqual(new HelperAway(message));
		await expect(helper("local-1", { ...failed, errorMessage: "500 null" })("s", "u")).rejects.toThrow("null");
		await expect(helper("anthropic", failed)("s", "u")).rejects.not.toBeInstanceOf(HelperAway);
	});
});
