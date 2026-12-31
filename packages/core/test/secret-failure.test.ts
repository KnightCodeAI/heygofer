import type { VaultItem } from "@heygofer/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { classifyApiFailure, classifyLoginFailure } from "../src/vault/secret-failure.ts";
import { vaultTools } from "../src/vault/tools.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
});

describe("what a failure says about the secret", () => {
	it("only a clear auth failure counts against an API key", () => {
		expect(classifyApiFailure({ status: 401, message: "Unauthorized" })).toBe("invalid");
		expect(classifyApiFailure({ status: 403, message: '{"error":"invalid_api_key"}' })).toBe("invalid");
		expect(classifyApiFailure({ status: 429, message: "Too many requests" })).toBe("transient");
		expect(classifyApiFailure({ status: 503, message: "Service unavailable" })).toBe("transient");
		expect(classifyApiFailure({ status: 402, message: "Your credit balance is too low" })).toBe("check");
		expect(classifyApiFailure({ status: 403, message: "This key may not use that model" })).toBe("check");
	});

	it("reads a sign-in page's words the same way", () => {
		expect(classifyLoginFailure({ step: "login", alert: "Incorrect username or password." })).toBe("invalid");
		expect(classifyLoginFailure({ step: "login", alert: "Too many attempts. Try again later." })).toBe("transient");
		expect(classifyLoginFailure({ step: "code", alert: "That code didn't work." })).toBe("invalid");
		expect(classifyLoginFailure({ step: "login", alert: "Welcome back" })).toBe("check");
	});
});

describe("the bot's vault tools", () => {
	const item: VaultItem = { id: "v1", kind: "api", name: "billing", origin: "https://api.example.com", createdAt: 0 };
	const answer = (status: number, body: string) => {
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = String(input instanceof Request ? input.url : input);
			if (url.startsWith("https://cloudflare-dns.com/"))
				return Response.json({ Answer: [{ type: 1, data: "93.184.216.34" }] });
			return new Response(body, { status });
		}) as typeof fetch;
	};
	const tools = (forgotten: string[]) =>
		vaultTools({
			list: async () => [item],
			reveal: async () => "sk-test",
			forget: async (id) => void forgotten.push(id),
			request: async () => {},
		});
	const call = async (all: ReturnType<typeof tools>, name: string, args: Record<string, unknown>) =>
		(
			(await all
				.find((tool) => tool.name === name)!
				.execute(args as never, undefined as never, undefined as never)) as {
				output: { text: string }[];
			}
		).output
			.map((part) => part.text)
			.join("\n");

	it("says a rate limit is passing, and keeps the key when the bot tries to remove it", async () => {
		const forgotten: string[] = [];
		const all = tools(forgotten);
		answer(429, "rate limit exceeded");
		expect(await call(all, "call_with_secret", { name: "billing", url: "https://api.example.com/v1" })).toContain(
			"This looks temporary",
		);
		expect(await call(all, "forget_secret", { name: "billing" })).toMatch(/^Kept billing/);
		expect(forgotten).toEqual([]);
	});

	it("names a refused key as wrong, and lets the bot remove it then (or when the owner asked)", async () => {
		const forgotten: string[] = [];
		const all = tools(forgotten);
		answer(401, '{"error":"invalid api key"}');
		expect(await call(all, "call_with_secret", { name: "billing", url: "https://api.example.com/v1" })).toContain(
			"says billing itself is wrong",
		);
		expect(await call(all, "forget_secret", { name: "billing" })).toBe("Removed billing.");
		expect(await call(tools(forgotten), "forget_secret", { name: "billing", ownerAsked: true })).toBe(
			"Removed billing.",
		);
		expect(forgotten).toEqual(["v1", "v1"]);
	});
});
