import type { McpOAuthState } from "@knightcode/mcp/oauth";
import { type FetchPolicy, guardedFetch } from "../web/guarded-fetch.ts";
import { readBytes } from "../web/web-tools.ts";

const REVOKE_TIMEOUT_MS = 8_000;
const ANSWER_MAX = 64 * 1024;
const METHODS = ["client_secret_basic", "client_secret_post", "none"];

export type SignInEnd = "none" | "ended" | "kept";

export function sharedTokens(given: McpOAuthState, stored: McpOAuthState | undefined): "none" | "one" | "all" {
	if (!given.tokens || !stored?.tokens) return "none";
	if (given.clientInformation?.client_id !== stored.clientInformation?.client_id) return "none";
	const access = given.tokens.access_token === stored.tokens.access_token;
	if (given.tokens.refresh_token === stored.tokens.refresh_token && access) return "all";
	return access || (given.tokens.refresh_token && given.tokens.refresh_token === stored.tokens.refresh_token)
		? "one"
		: "none";
}

interface Client {
	id: string;
	secret?: string;
	method?: unknown;
}

const strings = (value: unknown): string[] | undefined =>
	Array.isArray(value) && value.length && value.every((item) => typeof item === "string") ? value : undefined;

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
	const method = authMethod(
		client,
		strings(metadata?.revocation_endpoint_auth_methods_supported) ??
			strings(metadata?.token_endpoint_auth_methods_supported) ??
			[],
	);
	const signal = AbortSignal.timeout(REVOKE_TIMEOUT_MS);
	const revoke = async (token: string, hint: string): Promise<boolean> => {
		const body = new URLSearchParams({ token, token_type_hint: hint });
		const headers = new Headers({ "content-type": "application/x-www-form-urlencoded", accept: "application/json" });
		if (method === "client_secret_basic" && client.secret)
			headers.set(
				"authorization",
				`Basic ${btoa(String.fromCharCode(...new TextEncoder().encode(`${client.id}:${client.secret}`)))}`,
			);
		else {
			body.set("client_id", client.id);
			if (method === "client_secret_post" && client.secret) body.set("client_secret", client.secret);
		}
		const response = await guardedFetch(
			url,
			{ method: "POST", headers, body: body.toString(), signal },
			{ ...policy, maxRedirects: 0 },
		);
		const error = errorIn(new TextDecoder().decode(await readBytes(response, ANSWER_MAX)));
		return error === undefined ? response.ok : error === "invalid_token";
	};
	const end = async (): Promise<SignInEnd> => {
		if (!tokens.refresh_token) return (await revoke(tokens.access_token, "access_token")) ? "ended" : "kept";
		if (!(await revoke(tokens.refresh_token, "refresh_token"))) return "kept";
		await revoke(tokens.access_token, "access_token").catch(() => false);
		return "ended";
	};
	const late = Promise.withResolvers<SignInEnd>();
	const timer = setTimeout(late.resolve, REVOKE_TIMEOUT_MS, "kept");
	return Promise.race([end().catch((): SignInEnd => "kept"), late.promise]).finally(() => clearTimeout(timer));
}

function authMethod({ secret, method }: Client, supported: readonly string[]): string {
	if (METHODS.includes(method as string) && (!supported.length || supported.includes(method as string)))
		return method as string;
	if (!supported.length) return secret ? "client_secret_basic" : "none";
	const usable = secret ? METHODS : ["none"];
	return usable.find((one) => supported.includes(one)) ?? (secret ? "client_secret_post" : "none");
}

function errorIn(answer: string): string | undefined {
	try {
		const { error } = JSON.parse(answer) as { error?: unknown };
		return typeof error === "string" ? error : undefined;
	} catch {
		return undefined;
	}
}
