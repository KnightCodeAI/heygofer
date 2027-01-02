import { matchRoute } from "../api.ts";
import type { WebSocketLike } from "../frames.ts";
import { ProtocolError, parse } from "../validate.ts";
import { fakeContext } from "./context.ts";
import { accountHandlers } from "./handlers/account-and-bots.ts";
import { connectorHandlers } from "./handlers/connectors-and-routines.ts";
import { conversationHandlers } from "./handlers/conversations.ts";
import { pageHandlers } from "./handlers/pages-and-settings.ts";
import { type FakeSeed, defaultSeed } from "./seed.ts";
import type { FakeClock } from "./stream.ts";
import { FakeHttpError, type Handlers } from "./support.ts";

export { passesUnderEveryone } from "./group-turns.ts";
export { defaultSeed, type FakeSeed, seedFrom } from "./seed.ts";
export { FAKE_EPOCH, type FakeClock, manualClock, realtimeClock, WORD_MS } from "./stream.ts";
export { TOUR_MS } from "./support.ts";

export interface FakeBackend {
	readonly seed: FakeSeed;
	readonly state: FakeSeed;
	readonly clock: FakeClock;
	fetch: typeof globalThis.fetch;
	connect(): WebSocketLike;
	executed(approvalId: string): number;
}

export function createFakeBackend(seed: FakeSeed = defaultSeed(), options: { clock?: FakeClock } = {}): FakeBackend {
	const ctx = fakeContext(seed, options);
	const { state, clock, executions, hub } = ctx;
	const handlers = {} as Handlers;
	Object.assign(handlers, {
		...accountHandlers(ctx, handlers),
		...conversationHandlers(ctx),
		...connectorHandlers(ctx, handlers),
		...pageHandlers(ctx),
	} satisfies Handlers);

	async function fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
		const request = input instanceof Request ? input : new Request(input, init);
		const url = new URL(request.url);
		const match = matchRoute(request.method, url.pathname);
		if (!match) return Response.json({ error: "not_found" }, { status: 404 });
		const { route, params } = match;
		try {
			const text = route.method === "GET" ? "" : await request.text();
			const body: unknown =
				text === ""
					? {}
					: (() => {
							try {
								return JSON.parse(text) as unknown;
							} catch {
								return undefined;
							}
						})();
			if (typeof body !== "object" || body === null || Array.isArray(body))
				throw new FakeHttpError(400, "invalid", "expected a JSON object");
			const input = parse(route.request, { ...body, ...params });
			const handler = handlers[route.name] as (request: unknown) => unknown;
			const result = await handler(input);
			const json: unknown = JSON.parse(JSON.stringify(result ?? null));
			try {
				return Response.json(parse(route.response, json));
			} catch (error) {
				return Response.json(
					{ error: "fake_bug", message: error instanceof Error ? error.message : "bad response" },
					{ status: 500 },
				);
			}
		} catch (error) {
			if (error instanceof FakeHttpError)
				return Response.json({ error: error.code, message: error.message }, { status: error.status });
			if (error instanceof ProtocolError)
				return Response.json({ error: "invalid", message: error.message }, { status: 400 });
			throw error;
		}
	}

	return {
		seed,
		state,
		clock,
		fetch: fetch as typeof globalThis.fetch,
		connect: () => hub.connect(),
		executed: (approvalId) => executions.get(approvalId) ?? 0,
	};
}
