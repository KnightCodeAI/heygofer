import { describe, expect, it } from "vitest";
import { ApiError, createApiClient, matchRoute, ROUTES } from "../src/index.ts";

type Call = { method: string; url: string; body: unknown };

function recordingFetch(reply: () => Response) {
	const calls: Call[] = [];
	const fetch = async (input: string | URL | Request, init?: RequestInit) => {
		calls.push({ method: init?.method ?? "GET", url: String(input), body: init?.body });
		return reply();
	};
	return { calls, fetch: fetch as typeof globalThis.fetch };
}

describe("createApiClient", () => {
	it("fills path params from the request and sends the rest as a JSON body", async () => {
		const { calls, fetch } = recordingFetch(() => Response.json({ ok: true }));
		await createApiClient(fetch, "https://bots.test").updateBot({ botId: "b1", name: "Rex" });
		expect(calls).toEqual([
			{ method: "PATCH", url: "https://bots.test/api/bots/b1", body: JSON.stringify({ name: "Rex" }) },
		]);
	});

	it("never puts a field in the address beyond the path's ids", async () => {
		const { calls, fetch } = recordingFetch(() => Response.json({ runs: [] }));
		const client = createApiClient(fetch, "https://bots.test");
		await client.listRuns({ botId: "b 1", status: "failed" });
		await client.getBot({ botId: "b 1" });
		await client.deleteSkillFile({ id: "s1", path: "notes/a.md" });
		await client.deleteFile({ id: "f1" });
		expect(calls).toEqual([
			{ method: "POST", url: "https://bots.test/api/runs", body: JSON.stringify({ botId: "b 1", status: "failed" }) },
			{ method: "GET", url: "https://bots.test/api/bots/b%201", body: undefined },
			{ method: "DELETE", url: "https://bots.test/api/skills/s1/file", body: JSON.stringify({ path: "notes/a.md" }) },
			{ method: "DELETE", url: "https://bots.test/api/files/f1", body: undefined },
		]);
	});

	it("stops a request that is no longer wanted", async () => {
		const stop = new AbortController();
		const fetch = ((_url: string, init?: RequestInit) =>
			new Promise((_, reject) =>
				init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
			)) as unknown as typeof globalThis.fetch;
		const asked = createApiClient(fetch, "https://bots.test").search({ q: "rome" }, { signal: stop.signal });
		stop.abort(new Error("typed on"));
		await expect(asked).rejects.toThrow("typed on");
	}, 2_000);

	it("throws ApiError carrying the status and the server's error code", async () => {
		const { fetch } = recordingFetch(() => Response.json({ error: "not_found" }, { status: 404 }));
		const failure = createApiClient(fetch, "https://bots.test").getBot({ botId: "x" });
		await expect(failure).rejects.toBeInstanceOf(ApiError);
		await expect(failure).rejects.toMatchObject({ status: 404, code: "not_found" });
	});

	it("says the server did not answer when there is no connection, and passes any other failure on", async () => {
		const failing = (cause: Error) =>
			createApiClient(() => Promise.reject(cause), "https://bots.test").getBot({ botId: "x" });
		const offline = new TypeError("Failed to fetch");
		await expect(failing(offline)).rejects.toMatchObject({
			code: "unreachable",
			message: "The server did not answer. Try again in a moment.",
			cause: offline,
		});
		await expect(failing(new Error("Sign in first"))).rejects.toThrow("Sign in first");
	});
});

describe("a success whose body is broken", () => {
	it("fails instead of resolving to nothing, and an empty body still answers nothing", async () => {
		const cut = recordingFetch(() => new Response('{"status":"aw', { status: 200 }));
		await expect(createApiClient(cut.fetch, "https://bots.test").getComputer({})).rejects.toMatchObject({
			code: "bad_response",
		});
		const dropped = recordingFetch(
			() =>
				new Response(new ReadableStream({ start: (controller) => controller.error(new Error("reset")) }), {
					status: 200,
				}),
		);
		await expect(createApiClient(dropped.fetch, "https://bots.test").getComputer({})).rejects.toMatchObject({
			code: "bad_response",
		});
		const empty = recordingFetch(() => new Response(null, { status: 204 }));
		await expect(createApiClient(empty.fetch, "https://bots.test").deleteFile({ id: "f1" })).resolves.toBeUndefined();
	});
});

describe("matchRoute", () => {
	it("finds the route and its path params", () => {
		expect(matchRoute("PATCH", "/api/bots/b1")).toMatchObject({
			route: { name: "updateBot" },
			params: { botId: "b1" },
		});
		expect(matchRoute("GET", "/api/nope")).toBeUndefined();
	});

	it("gives a GET nothing but its path's ids: options travel in a POST's body", () => {
		const extra = ROUTES.filter((route) => route.method === "GET")
			.map((route) => {
				const ids = new Set([...route.path.matchAll(/:(\w+)/g)].map((m) => m[1]));
				return [route.name, Object.keys(route.request.properties).filter((field) => !ids.has(field))] as const;
			})
			.filter(([, fields]) => fields.length > 0);
		expect(extra).toEqual([]);
	});

	it("never lets two routes answer the same address, so the order they are registered in decides nothing", () => {
		const clashes: string[] = [];
		for (const [i, a] of ROUTES.entries())
			for (const b of ROUTES.slice(i + 1)) {
				if (a.method !== b.method) continue;
				const x = a.path.split("/");
				const y = b.path.split("/");
				if (x.length === y.length && x.every((s, k) => s === y[k] || s.startsWith(":") || y[k]!.startsWith(":")))
					clashes.push(`${a.method} ${a.path} (${a.name}) / ${b.path} (${b.name})`);
			}
		expect(clashes).toEqual([]);
	});

	it("covers the routes the screens name", () => {
		const names = new Set(ROUTES.map((route) => route.name));
		for (const name of [
			"createBot",
			"listBots",
			"updateBot",
			"listModels",
			"answerApproval",
			"listInbox",
			"listCatalog",
			"connectApp",
			"createRoutine",
			"putVault",
			"listVault",
			"topUp",
			"issueTicket",
		])
			expect(names, name).toContain(name);
	});
});
