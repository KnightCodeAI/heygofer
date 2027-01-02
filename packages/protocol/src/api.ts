import { ACCOUNT_ROUTES } from "./routes/account-and-bots.ts";
import { CHANNEL_ROUTES } from "./routes/channels-and-billing.ts";
import { CONNECTOR_ROUTES } from "./routes/connectors-and-routines.ts";
import { CONVERSATION_ROUTES } from "./routes/conversations.ts";
import type { RouteDef } from "./routes/define.ts";
import { PAGE_ROUTES } from "./routes/pages-and-settings.ts";
import type { Static } from "typebox";
export { SpeechProviderSchema, type HttpMethod, type RouteDef, type SpeechProviderName } from "./routes/define.ts";

export const ROUTES = [
	...ACCOUNT_ROUTES,
	...CONVERSATION_ROUTES,
	...CONNECTOR_ROUTES,
	...PAGE_ROUTES,
	...CHANNEL_ROUTES,
] as const;

export type Route = (typeof ROUTES)[number];
export type RouteName = Route["name"];
export type RouteRequest<N extends RouteName> = Static<Extract<Route, { name: N }>["request"]>;
export type RouteResponse<N extends RouteName> = Static<Extract<Route, { name: N }>["response"]>;

/** One method per route, taking its request and resolving to its response. */
export type ApiClient = {
	[R in Route as R["name"]]: (
		request: Static<R["request"]>,
		options?: { signal?: AbortSignal },
	) => Promise<Static<R["response"]>>;
};

/** A non-2xx reply; `code` is the JSON body's `error` field. */
export class ApiError extends Error {
	readonly status: number;
	readonly code: string;

	constructor(status: number, code: string, message?: string) {
		super(
			message ??
				(status >= 500
					? "The server did not answer. Try again in a moment."
					: `The request was refused (${code.replaceAll("_", " ")}).`),
		);
		this.name = "ApiError";
		this.status = status;
		this.code = code;
	}
}

/** Builds the typed client over any fetch (the browser's, the desktop's ticketed one, or the fake backend's). */
export function createApiClient(fetch: typeof globalThis.fetch, base: string): ApiClient {
	const client: Record<
		string,
		(request: Record<string, unknown>, options?: { signal?: AbortSignal }) => Promise<unknown>
	> = {};
	for (const route of ROUTES)
		client[route.name] = (request, options) => call(fetch, base, route, request, options?.signal);
	return client as unknown as ApiClient;
}

async function call(
	fetch: typeof globalThis.fetch,
	base: string,
	route: RouteDef,
	request: Record<string, unknown>,
	signal?: AbortSignal,
): Promise<unknown> {
	const rest: Record<string, unknown> = { ...request };
	const path = route.path.replace(/:(\w+)/g, (_, name: string) => {
		const value = rest[name];
		delete rest[name];
		return encodeURIComponent(String(value));
	});
	const url = new URL(path, base);
	const hasBody =
		route.method !== "GET" && (route.method !== "DELETE" || Object.values(rest).some((value) => value !== undefined));
	const response = await fetch(url.toString(), {
		method: route.method,
		headers: hasBody ? { "content-type": "application/json" } : undefined,
		body: hasBody ? JSON.stringify(rest) : undefined,
		...(signal ? { signal } : {}),
	}).catch((cause: unknown) => {
		if (!(cause instanceof TypeError)) throw cause;
		throw Object.assign(new ApiError(503, "unreachable"), { cause });
	});
	if (!response.ok) {
		const body: unknown = await response.json().catch(() => undefined);
		const error = isRecord(body) ? body : {};
		throw new ApiError(
			response.status,
			typeof error.error === "string" ? error.error : "http_error",
			typeof error.message === "string" ? error.message : undefined,
		);
	}
	let text: string;
	try {
		text = await response.text();
	} catch {
		throw new ApiError(response.status, "bad_response", "The answer was cut off.");
	}
	if (text === "") return undefined;
	try {
		return JSON.parse(text) as unknown;
	} catch {
		throw new ApiError(response.status, "bad_response", "The answer was not readable.");
	}
}

/** Finds the route for a request, with its path params. The body is the caller's to parse. */
export function matchRoute(
	method: string,
	pathname: string,
): { route: Route; params: Record<string, string> } | undefined {
	const parts = pathname.split("/");
	for (const route of ROUTES) {
		if (route.method !== method) continue;
		const params = matchPath(route.path.split("/"), parts);
		if (params) return { route, params };
	}
	return undefined;
}

function matchPath(pattern: string[], parts: string[]): Record<string, string> | undefined {
	if (pattern.length !== parts.length) return undefined;
	const params: Record<string, string> = {};
	for (const [i, segment] of pattern.entries()) {
		const part = parts[i]!;
		if (!segment.startsWith(":")) {
			if (segment !== part) return undefined;
		} else if (part === "") return undefined;
		else params[segment.slice(1)] = decodeURIComponent(part);
	}
	return params;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
