import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it, vi } from "vitest";
import { ComposioClient } from "../src/providers/integration/composio/index.ts";

const executed = { successful: true, data: { messages: ["hi"] } };
const tool = { slug: "GMAIL_FETCH_EMAILS", toolkit: { slug: "gmail" }, tags: ["readOnlyHint"] };
const call = { connectionId: "ca_1", userId: "acct-1", args: {} };

function client(answers: (Response | Error)[], stopWhileWaiting?: AbortController) {
	const sent: { method: string; path: string }[] = [];
	const waits: number[] = [];
	const composio = new ComposioClient({
		apiKey: "test-key",
		baseUrl: "https://composio.example/api/v3",
		fetch: async (input, init) => {
			sent.push({ method: init?.method ?? "GET", path: new URL(String(input)).pathname });
			const answer = answers.shift()!;
			if (answer instanceof Error) throw answer;
			return answer;
		},
		wait: async (ms) => {
			waits.push(ms);
			stopWhileWaiting?.abort();
		},
	});
	return { composio, sent, waits };
}

const busy = (status: number, retryAfter?: string) =>
	new Response("busy", { status, ...(retryAfter ? { headers: { "retry-after": retryAfter } } : {}) });

it("asks again once, after the wait Composio names, when a lookup is refused as busy", async () => {
	const { composio, sent, waits } = client([busy(429, "2"), Response.json(tool)]);
	expect(await composio.tool("GMAIL_FETCH_EMAILS")).toEqual(tool);
	expect(sent).toHaveLength(2);
	expect(waits).toEqual([2_000]);
});

it("runs a read again once when Composio refuses it as busy", async () => {
	const { composio, sent, waits } = client([busy(503), Response.json(executed)]);
	expect(await composio.execute("GMAIL_FETCH_EMAILS", { ...call, read: true })).toEqual({ messages: ["hi"] });
	expect(sent.map((request) => request.method)).toEqual(["POST", "POST"]);
	expect(waits).toHaveLength(1);
	expect(waits[0]).toBeGreaterThanOrEqual(1_000);
	expect(waits[0]).toBeLessThan(2_000);
});

it("never sends an action again, and says Composio was busy", async () => {
	const { composio, sent, waits } = client([busy(429), Response.json(executed)]);
	await expect(composio.execute("GMAIL_SEND_EMAIL", call)).rejects.toThrow(/Composio.*busy.*429/);
	expect(sent).toHaveLength(1);
	expect(waits).toEqual([]);
});

it("gives up after the second refusal of a read and says it was tried twice", async () => {
	const { composio, sent } = client([busy(429), busy(429)]);
	await expect(composio.execute("GMAIL_FETCH_EMAILS", { ...call, read: true })).rejects.toThrow(/busy.*tried twice/);
	expect(sent).toHaveLength(2);
});

it("waits at most 5 seconds whatever Composio asks", async () => {
	const { composio, waits } = client([busy(429, "120"), Response.json(tool)]);
	await composio.tool("GMAIL_FETCH_EMAILS");
	expect(waits).toEqual([5_000]);
});

it("never sends a connection request again", async () => {
	const configs = { items: [{ id: "ac_1", status: "ENABLED", is_composio_managed: true, toolkit: { slug: "gmail" } }] };
	const linked = { connected_account_id: "ca_1", redirect_url: "https://x.example" };
	const { composio, sent } = client([Response.json(configs), busy(503), Response.json(linked)]);
	await expect(composio.connect("gmail", "acct-1", "https://app.example/callback")).rejects.toThrow(/busy/);
	expect(sent.filter((request) => request.method === "POST")).toHaveLength(1);
});

it("waits 1 to 2 seconds when Composio names a date rather than seconds", async () => {
	const { composio, waits } = client([busy(429, "Wed, 21 Oct 2026 07:28:00 GMT"), Response.json(tool)]);
	await composio.tool("GMAIL_FETCH_EMAILS");
	expect(waits[0]).toBeGreaterThanOrEqual(1_000);
	expect(waits[0]).toBeLessThan(2_000);
});

it("lists trigger instances only once, since their sync is retried by its own job", async () => {
	const { composio, sent } = client([busy(503), Response.json({ items: [], next_cursor: null })]);
	await expect(composio.triggerInstances("acct-1")).rejects.toThrow(/busy/);
	expect(sent).toHaveLength(1);
});

const refused = (body: Record<string, unknown>) => Response.json({ successful: false, ...body });

it.each([
	["a status in the data", { error: "Too many requests", data: { status_code: 429 } }, 429],
	[
		"the app's HTTP error line",
		{ error: "429 Client Error: Too Many Requests for url: https://gmail.example", data: {} },
		429,
	],
	["an error object with a code", { error: null, data: { error: { code: 503, message: "backend error" } } }, 503],
	[
		"an HTTP error beside another text",
		{ error: "Error executing the tool", data: { http_error: "429 Client Error: Too Many Requests" } },
		429,
	],
	[
		"Google's 403 for a rate limit",
		{ error: "403: rateLimitExceeded", data: { status_code: 403, message: "User Rate Limit Exceeded" } },
		429,
	],
	["a status sent as text", { error: "failed", data: { status_code: "503" } }, 503],
	[
		"Slack's own word for it",
		{ error: "Slack API error: ratelimited", data: { ok: false, error: "ratelimited" } },
		429,
	],
])("runs a read again once when the app refuses it as busy: %s", async (_name, body, status) => {
	const again = client([refused(body), Response.json(executed)]);
	expect(await again.composio.execute("GMAIL_FETCH_EMAILS", { ...call, read: true })).toEqual({ messages: ["hi"] });
	expect(again.sent).toHaveLength(2);
	expect(again.waits).toHaveLength(1);

	const twice = client([refused(body), refused(body)]);
	await expect(twice.composio.execute("GMAIL_FETCH_EMAILS", { ...call, read: true })).rejects.toThrow(
		new RegExp(
			`^GMAIL_FETCH_EMAILS: the app is busy \\(it answered ${status}\\); this was tried twice\\. GMAIL_FETCH_EMAILS failed: `,
		),
	);

	const action = client([refused(body), Response.json(executed)]);
	await expect(action.composio.execute("GMAIL_SEND_EMAIL", call)).rejects.toThrow(/^GMAIL_SEND_EMAIL failed: /);
	expect(action.sent).toHaveLength(1);
});

it("does not repeat a read the app refused for another reason, even when its text holds the number", async () => {
	for (const body of [
		{ error: "Message 429 was not found", data: { status_code: 404 } },
		{ error: "missing_scope", data: { ok: false, error: "missing_scope" } },
		{ error: "429 is not a valid issue number", data: { status_code: 404 } },
		{ error: "403: forbidden", data: { status_code: 403, message: "The caller does not have permission" } },
		{ error: "Quota exceeded for quota metric 'Queries' and limit 'Queries per day'", data: { status_code: 429 } },
	]) {
		const { composio, sent } = client([refused(body), Response.json(executed)]);
		await expect(composio.execute("GMAIL_FETCH_EMAILS", { ...call, read: true })).rejects.toThrow();
		expect(sent).toHaveLength(1);
	}
});

const read = { ...call, read: true };
const dropped = () => new TypeError("fetch failed", { cause: new Error("read ECONNRESET") });
const cut = () =>
	new Response(new ReadableStream({ pull: (controller) => controller.error(new TypeError("terminated")) }));

it.each([
	["500 from Composio", () => busy(500), /^Composio, .* failed \(it answered 500\); this was tried twice/],
	["502 from Composio", () => busy(502), /it answered 502\); this was tried twice/],
	["504 from Composio", () => busy(504), /it answered 504\); this was tried twice/],
	["a dropped connection", dropped, /^The connection to Composio, .* failed; this was tried twice/],
	["an answer cut off", cut, /^The connection to Composio, .* failed; this was tried twice/],
])("runs a read or a lookup again once, and never an action: %s", async (_name, trouble, words) => {
	const again = client([trouble(), Response.json(executed)]);
	expect(await again.composio.execute("GMAIL_FETCH_EMAILS", read)).toEqual({ messages: ["hi"] });
	expect(again.sent).toHaveLength(2);
	expect(again.waits).toHaveLength(1);

	const lookup = client([trouble(), Response.json(tool)]);
	expect(await lookup.composio.tool("GMAIL_FETCH_EMAILS")).toEqual(tool);
	expect(lookup.sent).toHaveLength(2);

	const twice = client([trouble(), trouble()]);
	await expect(twice.composio.execute("GMAIL_FETCH_EMAILS", read)).rejects.toThrow(words);
	expect(twice.sent).toHaveLength(2);

	for (const unsure of [call, { ...call, read: false }]) {
		const action = client([trouble(), Response.json(executed)]);
		await expect(action.composio.execute("GMAIL_SEND_EMAIL", unsure)).rejects.not.toThrow(/tried twice/);
		expect(action.sent).toHaveLength(1);
	}
});

it.each([
	["a status", { error: "Internal error", data: { status_code: 500 } }, /the app failed \(it answered 500\)/],
	[
		"an HTTP error line",
		{ error: "502 Server Error: Bad Gateway for url: https://x.example", data: {} },
		/answered 502/,
	],
	["a gateway's own words", { error: "504 Gateway Time-out", data: {} }, /answered 504/],
	["a reset connection", { error: "('Connection aborted.', ConnectionResetError(104))", data: {} }, /did not answer/],
	["a socket error", { error: null, data: { message: "request failed: ECONNRESET" } }, /did not answer/],
	["a timeout", { error: "HTTPSConnectionPool(host='x.example'): Read timed out.", data: {} }, /did not answer/],
])(
	"runs a read again once when the app behind Composio fails for a moment, never an action: %s",
	async (_n, body, words) => {
		const again = client([refused(body), Response.json(executed)]);
		expect(await again.composio.execute("GMAIL_FETCH_EMAILS", read)).toEqual({ messages: ["hi"] });
		expect(again.sent).toHaveLength(2);

		const twice = client([refused(body), refused(body)]);
		const failed = twice.composio.execute("GMAIL_FETCH_EMAILS", read);
		await expect(failed).rejects.toThrow(words);
		await expect(failed).rejects.toThrow(/this was tried twice\. GMAIL_FETCH_EMAILS failed: /);

		const action = client([refused(body), Response.json(executed)]);
		await expect(action.composio.execute("GMAIL_SEND_EMAIL", call)).rejects.toThrow(/^GMAIL_SEND_EMAIL failed: /);
		expect(action.sent).toHaveLength(1);
	},
);

it("sends a read twice at most, also when Composio fails first and the app after it", async () => {
	const { composio, sent } = client([
		busy(502),
		refused({ error: "Internal error", data: { status_code: 500 } }),
		Response.json(executed),
	]);
	await expect(composio.execute("GMAIL_FETCH_EMAILS", read)).rejects.toThrow(/the app failed .* tried twice/);
	expect(sent).toHaveLength(2);
});

it("does not repeat a read for a failure that would come back, or one of our own", async () => {
	for (const trouble of [busy(400), busy(401), busy(404), new TypeError("x is not a function")]) {
		const { composio, sent } = client([trouble, Response.json(executed)]);
		await expect(composio.execute("GMAIL_FETCH_EMAILS", read)).rejects.not.toThrow(/tried twice/);
		expect(sent).toHaveLength(1);
	}
	for (const error of ["500 is not a valid issue number", "Issue 502 was closed"]) {
		const { composio, sent } = client([refused({ error, data: {} }), Response.json(executed)]);
		await expect(composio.execute("GMAIL_FETCH_EMAILS", read)).rejects.toThrow(error);
		expect(sent).toHaveLength(1);
	}
});

it.each(["read", "lookup", "a list of tools"])(
	"sends no %s after the run was stopped, and does not repeat one that failed",
	async (ask) => {
		for (const during of [false, true]) {
			const stop = new AbortController();
			if (!during) stop.abort();
			const { composio, sent, waits } = client([busy(502), Response.json(executed)], during ? stop : undefined);
			const asked =
				ask === "read"
					? composio.execute("GMAIL_FETCH_EMAILS", { ...read, signal: stop.signal })
					: ask === "lookup"
						? composio.tool("GMAIL_FETCH_EMAILS", stop.signal)
						: composio.tools("gmail", stop.signal);
			await expect(asked).rejects.toThrow(during ? "failed (it answered 502). Try again in a minute." : /aborted/);
			expect(sent).toHaveLength(during ? 1 : 0);
			expect(waits).toHaveLength(during ? 1 : 0);
		}
	},
);

it("ends its own wait at once when the run is stopped", async () => {
	const stop = new AbortController();
	const send = vi.fn(async () => {
		setTimeout(() => stop.abort(), 20);
		return busy(429, "5");
	});
	const composio = new ComposioClient({ apiKey: "test-key", fetch: send });
	const started = Date.now();
	await expect(composio.execute("GMAIL_FETCH_EMAILS", { ...read, signal: stop.signal })).rejects.toThrow(/429/);
	expect(Date.now() - started).toBeLessThan(3_000);
	expect(send).toHaveBeenCalledOnce();
});

async function withHanging(
	test: (composio: ComposioClient, requests: () => number) => Promise<void>,
	answer: (request: number, response: ServerResponse) => void = () => undefined,
) {
	let requests = 0;
	const server = createServer((_request, response) => answer(++requests, response));
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	const composio = new ComposioClient({
		apiKey: "test-key",
		baseUrl: `http://127.0.0.1:${port}/api/v3`,
		wait: async () => undefined,
	});
	try {
		await test(composio, () => requests);
	} finally {
		server.closeAllConnections();
		server.close();
	}
}

it("cuts off a read or a lookup that is on its way when the run is stopped", () =>
	withHanging(async (composio, requests) => {
		for (const ask of [
			(signal: AbortSignal) => composio.execute("GMAIL_FETCH_EMAILS", { ...read, signal }),
			(signal: AbortSignal) => composio.tool("GMAIL_FETCH_EMAILS", signal),
		]) {
			const stop = new AbortController();
			const before = requests();
			const asked = ask(stop.signal);
			const failed = expect(asked).rejects.toThrow(/aborted/);
			await expect.poll(requests).toBe(before + 1);
			stop.abort();
			await failed;
			expect(requests()).toBe(before + 1);
		}
	}));

it("tries a lookup that is not answered in time once more, and gives both tries of a read one limit", async () => {
	const late = vi.spyOn(AbortSignal, "timeout");
	const asked: number[] = [];
	late.mockImplementation((ms) => {
		asked.push(ms);
		const over = new AbortController();
		setTimeout(() => over.abort(new DOMException("The operation timed out", "TimeoutError")), 200);
		return over.signal;
	});
	try {
		await withHanging(
			async (composio) => expect(await composio.tool("GMAIL_FETCH_EMAILS")).toEqual(tool),
			(request, response) => void (request === 2 && response.end(JSON.stringify(tool))),
		);
		expect(asked.splice(0)).toEqual([30_000, 30_000]);
		await withHanging(async (composio, requests) => {
			await expect(composio.execute("GMAIL_FETCH_EMAILS", read)).rejects.toThrow(
				/did not answer within 290 seconds\. Try again/,
			);
			expect(requests()).toBe(1);
		});
		expect(asked.splice(0)).toEqual([290_000]);
		await withHanging(
			async (composio, requests) => {
				await expect(composio.execute("GMAIL_FETCH_EMAILS", read)).rejects.toThrow(
					/did not answer within 290 seconds; this was tried twice/,
				);
				expect(requests()).toBe(2);
			},
			(request, response) => void (request === 1 && response.writeHead(502).end()),
		);
		expect(asked).toEqual([290_000]);
	} finally {
		late.mockRestore();
	}
});
