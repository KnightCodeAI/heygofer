import type { McpOAuthState } from "@knightcode/mcp/oauth";
import { expect, it } from "vitest";
import { RotationSafeProvider } from "../src/connectors/mcp-renewals.ts";

function provider(state: { value: McpOAuthState }) {
	return new RotationSafeProvider({
		serverUrl: SERVER,
		redirectUrl: "https://bots.example.com/oauth/callback",
		clientMetadata: { client_name: "test" },
		onRedirect: () => {},
		store: { load: async () => state.value, save: async (next) => void (state.value = next) },
	});
}

const SERVER = "https://mcp.example.com/mcp";
const tokens = (refresh: string) => ({ access_token: `a-${refresh}`, token_type: "Bearer", refresh_token: refresh });

it("keeps tokens another renewal saved after this one read the old refresh token", async () => {
	const state = { value: { serverUrl: SERVER, tokens: tokens("r1") } as McpOAuthState };
	const late = provider(state);
	expect((await late.tokens())?.refresh_token).toBe("r1");
	state.value = { serverUrl: SERVER, tokens: tokens("r2") };
	await late.invalidateCredentials("tokens");
	expect(state.value.tokens?.refresh_token).toBe("r2");
});

it("keeps tokens another renewal saved when another request read them while this one waited", async () => {
	const state = { value: { serverUrl: SERVER, tokens: tokens("r1") } as McpOAuthState };
	const late = provider(state);
	await late.tokens();
	state.value = { serverUrl: SERVER, tokens: tokens("r2") };
	expect(await late.accessToken()).toBe("a-r2");
	await late.invalidateCredentials("tokens");
	expect(state.value.tokens?.refresh_token).toBe("r2");
});

it("still ends a sign-in whose refresh token was refused and not replaced", async () => {
	const state = { value: { serverUrl: SERVER, tokens: tokens("r1") } as McpOAuthState };
	const only = provider(state);
	await only.tokens();
	await only.invalidateCredentials("tokens");
	expect(state.value.tokens).toBeUndefined();
});

it("knows a connection that never opened from one that failed after the request went out", async () => {
	const { neverConnected } = await import("../src/web/guarded-fetch.ts");
	const refused = new TypeError("fetch failed", {
		cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }),
	});
	expect(neverConnected(refused)).toBe(true);
	expect(neverConnected(new Error("wrapped", { cause: refused }))).toBe(true);
	const reset = new TypeError("fetch failed", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) });
	expect(neverConnected(reset)).toBe(false);
	expect(neverConnected(new Error("HTTP 500"))).toBe(false);
});
