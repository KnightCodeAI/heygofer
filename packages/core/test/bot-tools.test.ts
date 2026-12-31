import type { ToolRegistration } from "@knightcode/durable";
import { expect, it } from "vitest";
import {
	type BotSettings,
	OutsideText,
	type SettingsStore,
	updateBotFromChat,
	WidensPowers,
} from "../src/bots/index.ts";
import { currentTimeText } from "../src/bots/index.ts";
import { REPEAT_LIMIT, RepeatGuard } from "../src/agent/index.ts";
import { endsQuiet, isQuiet } from "../src/threads/index.ts";
import {
	clip,
	decodeBody,
	htmlToText,
	parseExa,
	SEARCH_UNAVAILABLE_WITH_COMPUTER,
	webSearch,
	webTools,
} from "../src/web/index.ts";

it("states the owner's date and time, not UTC's, falls back to UTC for an unknown zone, and says when the chat paused", () => {
	const now = new Date("2026-11-18T23:53:00Z");
	const india = currentTimeText(now, "Asia/Kolkata");
	expect(india).toContain(
		"Current date and time for the owner: Thursday, 2026-11-19 05:23 (UTC+05:30) (Asia/Kolkata). That is 2026-11-18T23:53:00Z (UTC).",
	);
	expect(india).toContain("pass Asia/Kolkata as timeZone when you schedule");
	expect(currentTimeText(now, "Not/AZone")).toMatch(
		/^Current date and time: Wednesday, 2026-11-18T23:53:00Z \(UTC\)\./,
	);
	expect(currentTimeText(now, "Asia/Kolkata", new Date(now.getTime() - 30 * 60_000))).not.toContain("previous message");
	expect(currentTimeText(now, "Asia/Kolkata", new Date(now.getTime() - 5 * 3_600_000))).toContain(
		"The previous message in this chat was sent Thursday, 2026-11-19 00:23 (UTC+05:30), 5 hours earlier.",
	);
});

function counted(answer: () => string) {
	let runs = 0;
	const tool = {
		name: "bash",
		description: "",
		parameters: {},
		execute: async () => {
			runs += 1;
			return { output: [{ type: "text", text: answer() }] };
		},
	} as unknown as ToolRegistration;
	return { tool, runs: () => runs };
}
const call = async (tool: ToolRegistration, args: unknown) =>
	(await tool.execute(args as never, undefined as never, undefined as never)) as {
		output: { text: string }[];
		isError?: boolean;
	};

it("refuses the same call once it has given the same result three times, without running it", async () => {
	const guard = new RepeatGuard();
	const { tool, runs } = counted(() => "nothing yet");
	const wrapped = guard.wrap(tool);
	for (let round = 0; round < REPEAT_LIMIT; round++)
		expect((await call(wrapped, { command: "ls", cwd: "/x" })).isError).toBeUndefined();
	const refused = await call(wrapped, { cwd: "/x", command: "ls" });
	expect(refused.isError).toBe(true);
	expect(refused.output[0]!.text).toMatch(/same result each time/);
	expect(runs()).toBe(REPEAT_LIMIT);
	expect((await call(wrapped, { command: "ls", cwd: "/x" })).output[0]!.text).toMatch(/Stop calling it/);
	expect((await call(wrapped, { command: "pwd" })).isError).toBeUndefined();
	expect((await call(wrapped, { command: "ls", cwd: "/x" })).isError).toBeUndefined();
	expect(runs()).toBe(REPEAT_LIMIT + 2);
});

it("counts a call that fails by throwing, as reading a missing file does", async () => {
	const guard = new RepeatGuard();
	let runs = 0;
	const tool = {
		name: "read",
		description: "",
		parameters: {},
		execute: async () => {
			runs += 1;
			throw new Error("ENOENT: no such file or directory");
		},
	} as unknown as ToolRegistration;
	const wrapped = guard.wrap(tool);
	for (let round = 0; round < REPEAT_LIMIT; round++)
		await expect(call(wrapped, { path: "/missing" })).rejects.toThrow(/ENOENT/);
	const refused = await call(wrapped, { path: "/missing" });
	expect(refused.isError).toBe(true);
	expect(runs).toBe(REPEAT_LIMIT);
});

it("lets a call repeat while its result keeps changing (waiting for a page to load)", async () => {
	const guard = new RepeatGuard();
	let tick = 0;
	const { tool, runs } = counted(() => `loading ${tick++}`);
	const wrapped = guard.wrap(tool);
	for (let round = 0; round < 8; round++) expect((await call(wrapped, { ref: "page" })).isError).toBeUndefined();
	expect(runs()).toBe(8);
});

it("reads PASS as the bot staying quiet, and nothing else", () => {
	for (const quiet of ["PASS", " PASS.\n", "**PASS**", "`PASS`", '"PASS."'])
		expect([quiet, isQuiet(quiet)]).toEqual([quiet, true]);
	for (const said of ["pass", "PASS on that one", "I will pass", "Not for me. PASS", "BYPASS", ""])
		expect([said, isQuiet(said)]).toEqual([said, false]);
});

it("reads one plain sentence that ends in PASS as staying quiet, and never a heading, a list or a code block", () => {
	for (const quiet of [
		"PASS",
		"They are only chatting. PASS",
		"Nothing for me here.\n\n**PASS**",
		"(Dana has it.) PASS.",
		"私宛てではありません。PASS",
		"یہ میرے لیے نہیں ہے۔ PASS",
	])
		expect([quiet, endsQuiet(quiet)]).toEqual([quiet, true]);
	for (const said of [
		"Checkout: PASS",
		"Login test:\nPASS",
		"Smoke test (staging) PASS",
		"Login (Chrome) PASS\nCheckout (Firefox) PASS",
		"**Verdict**\n\nPASS",
		"Ran all three.\nLogin works.\nPASS",
		"Here it is.\n```\nlint ok.\nPASS\n```",
		"Ran the tests.\n```\nPASS\n```",
		"```\nPASS\n```",
		"### Status: green.\nPASS",
		"- All 3 suites green.\nPASS",
		"1. All 3 suites green.\nPASS",
		"2) All 3 suites green.\nPASS",
		"• All 3 suites green.\nPASS",
		"__All 12 tests passed.__\n\nPASS",
		"**All 12 tests passed.**\n\nPASS",
		`${"Every suite ran. ".repeat(20)}PASS`,
		"You need a boarding PASS",
		"I will not BYPASS",
		"PASS on it",
		"",
	])
		expect([said, endsQuiet(said)]).toEqual([said, false]);
	const started = performance.now();
	endsQuiet(`Start.${"\n".repeat(200_000)}Nothing for me. PASS`);
	expect(performance.now() - started).toBeLessThan(200);
});

it("searches with Exa, keyless unless a key is set, and reads its answer whether JSON or server-sent events", async () => {
	const answer =
		"Title: Bun\nURL: https://bun.sh/\nPublished: N/A\nHighlights:\nFast all-in-one\nJavaScript runtime\n\n---\n\nTitle: N/A\nURL: https://example.com/\nText: Example page";
	const sent: { url: string; body: unknown }[] = [];
	const exa = (async (input: URL, init: RequestInit) => {
		sent.push({ url: String(input), body: JSON.parse(String(init.body)) });
		const rpc = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: answer }] } });
		return new Response(`event: message\ndata: ${rpc}\n\n`, { headers: { "content-type": "text/event-stream" } });
	}) as unknown as typeof fetch;
	expect(await webSearch("bun", { fetch: exa })).toEqual([
		{ title: "Bun", url: "https://bun.sh/", snippet: "Fast all-in-one JavaScript runtime" },
		{ title: "https://example.com/", url: "https://example.com/", snippet: "Example page" },
	]);
	expect(sent[0]).toMatchObject({
		url: "https://mcp.exa.ai/mcp",
		body: { method: "tools/call", params: { name: "web_search_exa", arguments: { query: "bun", numResults: 8 } } },
	});
	await webSearch("bun", { fetch: exa, searchKey: "exa-key" });
	expect(sent[1]!.url).toBe("https://mcp.exa.ai/mcp?exaApiKey=exa-key");
	expect(parseExa("No results found.")).toEqual([]);
});

it("an unavailable search points the bot at pages it knows first, and asks the owner about the browser only after that", async () => {
	const limited = (async () => new Response("Too Many Requests", { status: 429 })) as unknown as typeof fetch;
	const run = async (computer: boolean) =>
		call(
			webTools(undefined, computer, { fetch: limited }).find((tool) => tool.name === "web_search")! as ToolRegistration,
			{ query: "x" },
		);
	const withComputer = await run(true);
	expect(withComputer.output[0]!.text).toBe(SEARCH_UNAVAILABLE_WITH_COMPUTER);
	const without = await run(false);
	expect(without.isError).toBe(true);
	expect(without.output[0]!.text).toMatch(
		/too many searches[\s\S]*web_fetch[\s\S]*Only if you still cannot answer, tell the owner search is unavailable/,
	);
	const refused = (async () =>
		Response.json({
			jsonrpc: "2.0",
			id: 1,
			result: { isError: true, content: [{ type: "text", text: "quota exceeded" }] },
		})) as unknown as typeof fetch;
	await expect(webSearch("x", { fetch: refused })).rejects.toThrow(/\(the search service reported an error\)/);
});

it("decodes the charset the page declares, drops HTML comments and never cuts a surrogate pair", () => {
	expect(decodeBody(new Uint8Array([0x63, 0x61, 0x66, 0xe9]), "text/html; charset=windows-1252")).toBe("café");
	const meta = new Uint8Array([
		...new TextEncoder().encode('<meta charset="iso-8859-1"><p>'),
		0xe9,
		...new TextEncoder().encode("</p>"),
	]);
	expect(decodeBody(meta, "text/html")).toContain("<p>é</p>");
	expect(decodeBody(new TextEncoder().encode("ok"), "text/plain; charset=made-up")).toBe("ok");
	expect(htmlToText("<p>Shown</p><!-- <p>hidden</p> secret note -->\n<p>Also shown</p><!-- unclosed")).toBe(
		"Shown\n\nAlso shown",
	);
	const cut = clip(`${"a".repeat(9)}😀tail`, 10);
	expect(cut).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
	expect(clip("short", 10)).toBe("short");
});

function memoryStore(initial: Partial<BotSettings> = {}) {
	let current: BotSettings = {
		name: "Ada",
		purpose: "",
		instructions: "",
		instructionsVersion: 1,
		computerAccess: true,
		approvals: "default",
		...initial,
	};
	const writes: BotSettings[] = [];
	const store = {
		read: async () => current,
		write: async (next: BotSettings) => {
			writes.push(next);
			current = next;
		},
	} as unknown as SettingsStore;
	return { store, writes };
}

it("update_bot narrows powers, refuses widening them and any change while outside text is in the run", async () => {
	const { store, writes } = memoryStore({ computerAccess: false, approvals: "default", updatedBy: "manager-1" });
	expect((await updateBotFromChat(store, {})).name).toBe("Ada");
	expect(writes).toHaveLength(0);
	await expect(updateBotFromChat(store, { computerAccess: true })).rejects.toThrow(WidensPowers);
	await expect(updateBotFromChat(store, { approvals: "never" })).rejects.toThrow(WidensPowers);
	await expect(updateBotFromChat(store, { appIds: ["gmail"] })).rejects.toThrow(WidensPowers);
	expect((await updateBotFromChat(store, { approvals: "ask" })).approvals).toBe("ask");
	await expect(updateBotFromChat(store, { name: "Grace" }, { outside: true })).rejects.toThrow(OutsideText);
	expect((await updateBotFromChat(store, { approvals: "ask" }, { outside: true })).approvals).toBe("ask");
	const renamed = await updateBotFromChat(store, { name: "  Grace  ", instructions: "Be brief." });
	expect(renamed).toMatchObject({ name: "Grace", instructions: "Be brief.", instructionsVersion: 2 });
	expect(renamed.updatedBy).toBeUndefined();
});

it("update_bot takes only the owner's models and the thinking levels the model has", async () => {
	const { store } = memoryStore();
	const rules = {
		model: async (provider: string, modelId: string) =>
			provider === "fake" && modelId === "fake-model" ? { thinking: ["low", "high"] } : undefined,
	};
	await expect(updateBotFromChat(store, { model: "other/x" }, rules)).rejects.toThrow(/not one of your models/);
	expect((await updateBotFromChat(store, { model: "fake/fake-model", thinking: "high" }, rules)).model).toEqual({
		provider: "fake",
		modelId: "fake-model",
	});
	await expect(updateBotFromChat(store, { thinking: "max" }, rules)).rejects.toThrow(/thinking levels are low, high/);
});

it("hands a fetched picture to a model that reads images, and names it otherwise", async () => {
	const { webTools } = await import("../src/web/web-tools.ts");
	const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
	const transport = (async () =>
		new Response(png, { headers: { "content-type": "image/png" } })) as unknown as typeof fetch;
	const fetchWith = async (sees: boolean) => {
		const tool = webTools(async () => {}, false, { transport, seesImages: async () => sees }).find(
			(candidate) => candidate.name === "web_fetch",
		)!;
		return (await tool.execute(
			{ url: "https://example.com/chart.png" } as never,
			undefined as never,
			undefined as never,
		)) as {
			output: { type: string; text?: string; data?: string; mimeType?: string }[];
		};
	};
	const seen = await fetchWith(true);
	expect(seen.output[0]!.text).toContain("the picture follows");
	expect(seen.output[1]).toEqual({ type: "image", mimeType: "image/png", data: btoa(String.fromCharCode(...png)) });
	const named = await fetchWith(false);
	expect(named.output).toHaveLength(1);
	expect(named.output[0]!.text).toContain("image/png content is not text");
});

it("update_bot keeps a bot off sites and to fewer sites, in the owner's words, but never opens more", async () => {
	const { store } = memoryStore({});
	expect((await updateBotFromChat(store, { neverSites: ["https://www.Reddit.com/r/all"] })).sites).toEqual({
		never: ["reddit.com"],
	});
	expect((await updateBotFromChat(store, { onlySites: ["trainline.com", "nationalrail.co.uk"] })).sites).toEqual({
		never: ["reddit.com"],
		only: ["trainline.com", "nationalrail.co.uk"],
	});
	expect((await updateBotFromChat(store, { onlySites: ["book.trainline.com"] })).sites?.only).toEqual([
		"book.trainline.com",
	]);
	await expect(updateBotFromChat(store, { onlySites: ["google.com"] })).rejects.toThrow(WidensPowers);
	await expect(updateBotFromChat(store, { neverSites: ["not a site"] })).rejects.toThrow(/not a site/);
});
