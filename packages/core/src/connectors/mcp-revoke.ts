import type { McpOAuthState } from "@knightcode/mcp/oauth";
import { type FetchPolicy, guardedFetch } from "../web/guarded-fetch.ts";

const REVOKE_TIMEOUT_MS = 8_000;

export type SignInEnd = "none" | "ended" | "kept";

interface Client {
	id: string;
	secret?: string;
	method?: unknown;
}

const strings = (value: unknown): string[] | undefined =>
	Array.isArray(value) && value.every((item) => typeof item === "string") ? value : undefined;

function clientOf(state: McpOAuthState, own: Client | undefined): Client | undefined {
	if (own) return own;
	const registered = state.clientInformation;
	if (!registered) return undefined;
	return {
		id: registered.client_id,
		...(registered.client_secret ? { secret: registered.client_secret } : {}),
		...("token_endpoint_auth_method" in registered ? { method: registered.token_endpoint_auth_method } : {}),
	};
}

export async function endSignIn(
	state: McpOAuthState | undefined,
	own: Client | undefined,
	policy: FetchPolicy,
): Promise<SignInEnd> {
	const tokens = state?.tokens;
	if (!state || !tokens) return "none";
	const metadata = state.discovery?.authorizationServerMetadata;
	const endpoint = metadata?.revocation_endpoint;
	const client = clientOf(state, own);
	if (typeof endpoint !== "string" || !URL.canParse(endpoint) || !client) return "kept";
	const url = new URL(endpoint);
	if (url.protocol !== "https:" && !policy.allowPrivate.includes(url.host)) return "kept";
	const methods =
		strings(metadata?.revocation_endpoint_auth_methods_supported) ??
		strings(metadata?.token_endpoint_auth_methods_supported);
	const basic =
		client.secret !== undefined &&
		client.method !== "client_secret_post" &&
		(!methods || methods.includes("client_secret_basic") || !methods.includes("client_secret_post"));
	const signal = AbortSignal.timeout(REVOKE_TIMEOUT_MS);
	const revoke = async (token: string, hint: string): Promise<boolean> => {
		const body = new URLSearchParams({ token, token_type_hint: hint });
		const headers = new Headers({ "content-type": "application/x-www-form-urlencoded", accept: "application/json" });
		if (basic) headers.set("authorization", `Basic ${btoa(`${client.id}:${client.secret}`)}`);
		else {
			body.set("client_id", client.id);
			if (client.secret) body.set("client_secret", client.secret);
		}
		const response = await guardedFetch(
			url,
			{ method: "POST", headers, body: body.toString(), signal },
			{ ...policy, maxRedirects: 0 },
		);
		await response.body?.cancel().catch(() => {});
		return response.ok;
	};
	try {
		if (!tokens.refresh_token) return (await revoke(tokens.access_token, "access_token")) ? "ended" : "kept";
		if (!(await revoke(tokens.refresh_token, "refresh_token"))) return "kept";
		await revoke(tokens.access_token, "access_token").catch(() => false);
		return "ended";
	} catch {
		return "kept";
	}
}
