import { createServer, type IncomingMessage, type Server } from "node:http";

export const FAKE_MODELS = ["fake-model", "fake-fast"];
const WORD_MS = 40;

type ToolReply = { tool: string; args: Record<string, unknown>; say?: string ; delayMs?: number; hold?: string };
export type Reply = string | ToolReply | { calls: ToolReply[] } | { error: string; status?: number; delayMs?: number } | { text: string; delayMs: number } | { text: string; hold: string };

export type FakeScript = {
	replies?: Reply[];
	forBot?: Record<string, Reply[]>;
	byBot?: Record<string, string>;
	passInGroups?: string[];
	memoryFor?: Record<string, string>;
	memoryDelayMs?: number;
	forText?: Record<string, Reply>;
	finishFor?: Record<string, string>;
	finishDelayMs?: number;
	routeFor?: Record<string, string>;
	beatsFor?: Record<string, string[]>;
	reset?: boolean;
};

const read = (request: IncomingMessage) =>
	new Promise<string>((resolve) => {
		let body = "";
		request.on("data", (chunk) => (body += chunk));
		request.on("end", () => resolve(body));
	});

type Message = { role: string; content?: string | { type: string; text?: string }[] | null };

const textOf = (message: Message | undefined) =>
	typeof message?.content === "string" ? message.content : (message?.content ?? []).map((part) => part.text ?? "").join("");

function fill(args: Record<string, unknown>, previous: Message | undefined): Record<string, unknown> {
	let result: Record<string, unknown> = {};
	try {
		result = JSON.parse(textOf(previous)) as Record<string, unknown>;
	} catch {}
	return Object.fromEntries(
		Object.entries(args).map(([key, value]) => {
			const field = typeof value === "string" ? /^\{\{last\.(\w+)\}\}$/.exec(value)?.[1] : undefined;
			return [key, field ? result[field] : value];
		}),
	);
}

export async function startFakeModelServer(port = 0): Promise<{
	url: string;
	server: Server;
	script(body: FakeScript): Promise<void>;
	scriptFor(bot: string, replies: Reply[]): Promise<void>;
	release(hold: string): void;
	close(): Promise<void>;
}> {
	const scripted: Reply[] = [];
	const forBot = new Map<string, Reply[]>();
	const memoryFor = new Map<string, string>();
	let memoryDelayMs = 0;
	let finishDelayMs = 0;
	const takeMemory = (body: string) => {
		const text = [...memoryFor.keys()].find((key) => body.includes(key));
		if (text === undefined) return undefined;
		const reply = memoryFor.get(text);
		memoryFor.delete(text);
		return reply;
	};
	const byBot = new Map<string, string>();
	const forText = new Map<string, Reply>();
	const holds = new Map<string, PromiseWithResolvers<void>>();
	const holdOf = (name: string) => {
		const held = holds.get(name) ?? Promise.withResolvers<void>();
		holds.set(name, held);
		return held;
	};
	const passing = new Set<string>();
	const finishFor = new Map<string, string>();
	const finishChecks: { input: string; answer: string }[] = [];
	const routeFor = new Map<string, string>();
	const beatsFor = new Map<string, string[]>();
	const beatPrompts: { bot: string; prompt: string }[] = [];
	const routes: { system: string; user: string; answer: string }[] = [];
	const bodies: string[] = [];
	const learned: string[] = [];
	const requests: { bot?: string; model: string; user: string; recent: string; system: string; tool?: string; tools: string[]; toolBytes: number; images: number; start: number; end?: number }[] = [];
	const server = createServer(async (request, response) => {
		const url = new URL(request.url ?? "/", "http://fake");
		const json = (status: number, body: unknown) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
		if (request.method === "POST" && url.pathname === "/__script") {
			const script = JSON.parse(await read(request)) as { replies?: Reply[]; forBot?: Record<string, Reply[]>; byBot?: Record<string, string>; passInGroups?: string[]; memoryFor?: Record<string, string>; memoryDelayMs?: number; finishDelayMs?: number; forText?: Record<string, Reply>; reset?: boolean };
			if (script.reset) {
				scripted.length = 0;
				forBot.clear();
				memoryFor.clear();
				memoryDelayMs = 0;
				finishDelayMs = 0;
				learned.length = 0;
				requests.length = 0;
			}
			scripted.push(...(script.replies ?? []));
			for (const [text, reply] of Object.entries(script.memoryFor ?? {})) memoryFor.set(text, reply);
			memoryDelayMs = script.memoryDelayMs ?? memoryDelayMs;
			finishDelayMs = script.finishDelayMs ?? finishDelayMs;
			for (const [name, replies] of Object.entries(script.forBot ?? {})) forBot.set(name, [...(forBot.get(name) ?? []), ...replies]);
			for (const [name, reply] of Object.entries(script.byBot ?? {})) byBot.set(name, reply);
			for (const [text, reply] of Object.entries(script.forText ?? {})) forText.set(text, reply);
			for (const name of script.passInGroups ?? []) passing.add(name);
			for (const [text, reply] of Object.entries((script as { finishFor?: Record<string, string> }).finishFor ?? {})) finishFor.set(text, reply);
			for (const [text, bot] of Object.entries((script as { routeFor?: Record<string, string> }).routeFor ?? {})) routeFor.set(text, bot);
			for (const [name, lines] of Object.entries((script as { beatsFor?: Record<string, string[]> }).beatsFor ?? {})) beatsFor.set(name, [...(beatsFor.get(name) ?? []), ...lines]);
			if (script.reset) {
				finishFor.clear();
				finishChecks.length = 0;
			}
			return json(200, { queued: scripted.length });
		}
		if (request.method === "GET" && url.pathname === "/__requests") return json(200, { requests });
		if (request.method === "GET" && url.pathname === "/__learned") return json(200, { learned });
		if (request.method === "GET" && url.pathname === "/__finish") return json(200, { checks: finishChecks });
		if (request.method === "GET" && url.pathname === "/__routes") return json(200, { routes });
		if (request.method === "GET" && url.pathname === "/__beats") return json(200, { prompts: beatPrompts });
		if (request.method === "GET" && url.pathname === "/__echo") return json(200, { headers: request.headers });
		if (request.method === "GET" && url.pathname === "/__seen") return json(200, { count: bodies.filter((text) => text.includes(url.searchParams.get("text") ?? "\u0000")).length });
		if (request.method === "GET" && url.pathname === "/v1/models")
			return json(200, { object: "list", data: FAKE_MODELS.map((id) => ({ id, object: "model", owned_by: "fake" })) });
		if (request.method !== "POST" || url.pathname !== "/v1/chat/completions") return json(404, { error: { message: "not found" } });
		const raw = await read(request);
		bodies.push(raw);
		const body = JSON.parse(raw) as { model: string; messages: Message[]; stream?: boolean; tools?: { function?: { name?: string; description?: string; parameters?: unknown } }[] };
		const lastUser = [...body.messages].reverse().find((message) => message.role === "user");
		const last = body.messages.at(-1);
		const system = body.messages.filter((message) => message.role === "system" || message.role === "developer").map(textOf).join("\n");
		if (system.startsWith("You check whether an assistant finished")) {
			const input = textOf(lastUser);
			const key = [...finishFor.keys()].find((text) => input.includes(text));
			const answer = key === undefined ? '{"verdict": "done"}' : finishFor.get(key)!;
			if (key !== undefined) finishFor.delete(key);
			finishChecks.push({ input, answer });
			await new Promise((resolve) => setTimeout(resolve, finishDelayMs));
			if (body.stream) {
				response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
				const chunk = (delta: unknown, finish: string | null) => response.write(`data: ${JSON.stringify({ id: "chatcmpl-finish", object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } } : {}) })}\n\n`);
				chunk({ role: "assistant", content: answer }, null);
				chunk({}, "stop");
				return response.end("data: [DONE]\n\n");
			}
			return json(200, { id: `chatcmpl-${Date.now()}`, object: "chat.completion", model: body.model, choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: answer } }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
		}
		if (system.startsWith("You write one short chat message for")) {
			const name = /^You write one short chat message for (.+?)\. /.exec(system)?.[1] ?? "";
			beatPrompts.push({ bot: name, prompt: system });
			const answer = beatsFor.get(name)?.shift() ?? "SKIP";
			if (body.stream) {
				response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
				const chunk = (delta: unknown, finish: string | null) => response.write(`data: ${JSON.stringify({ id: "chatcmpl-beat", object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } } : {}) })}\n\n`);
				chunk({ role: "assistant", content: answer }, null);
				chunk({}, "stop");
				return response.end("data: [DONE]\n\n");
			}
			return json(200, { id: `chatcmpl-${Date.now()}`, object: "chat.completion", model: body.model, choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: answer } }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
		}
		if (/^(You route the owner's message|Someone other than the owner wrote)/.test(system)) {
			const input = textOf(lastUser);
			const key = [...routeFor.keys()].find((text) => input.includes(text));
			const answer = key === undefined ? '{"bot": "", "confidence": 0}' : JSON.stringify({ bot: routeFor.get(key), confidence: 0.9 });
			if (key !== undefined) routeFor.delete(key);
			routes.push({ system, user: input, answer });
			if (body.stream) {
				response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
				const chunk = (delta: unknown, finish: string | null) => response.write(`data: ${JSON.stringify({ id: "chatcmpl-route", object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } } : {}) })}\n\n`);
				chunk({ role: "assistant", content: answer }, null);
				chunk({}, "stop");
				return response.end("data: [DONE]\n\n");
			}
			return json(200, { id: `chatcmpl-${Date.now()}`, object: "chat.completion", model: body.model, choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: answer } }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
		}
		const names = new Set([...forBot.keys(), ...byBot.keys(), ...passing]);
		const bot = [...names].find((name) => system.includes(`You are ${name}`));
		const logged: (typeof requests)[number] = { ...(bot ? { bot } : {}), model: body.model, user: textOf(lastUser).slice(0, 8_000), system: system.slice(0, 40_000), recent: body.messages.filter((message) => message.role !== "system" && message.role !== "developer").slice(-6).map(textOf).join("\n").slice(-8_000), ...(last?.role === "tool" ? { tool: textOf(last) } : {}), tools: (body.tools ?? []).map((tool) => tool.function?.name ?? ""), toolBytes: toolBytes(body.tools ?? []), images: body.messages.flatMap((message) => (Array.isArray(message.content) ? message.content : [])).filter((part) => part.type === "image_url").length, start: Date.now() };
		requests.push(logged);
		response.on("finish", () => (logged.end = Date.now()));
		const inGroup = system.includes("You are in the group chat");
		let reply: Reply;
		const helper = /^(You keep a bot's long-term notes|You tidy a bot's notes|Pick the notes)/.test(system);
		const preparing = system.startsWith("You are the skill preparer") && !(bot && forBot.get(bot)?.length);
		if (preparing) reply = (() => {
				try {
					const draft = JSON.parse(textOf(lastUser)) as { description?: string; content?: string };
					return JSON.stringify({ skill: { description: draft.description, content: draft.content } });
				} catch {
					return '{"skill": null}';
				}
			})();
		else if (helper) {
			if (system.startsWith("You keep a bot's long-term notes")) learned.push(textOf(lastUser));
			await new Promise((resolve) => setTimeout(resolve, memoryDelayMs));
			reply = system.startsWith("You keep a bot's long-term notes") ? (takeMemory(raw) ?? "[]") : "[]";
		}
		else if (inGroup && bot && passing.has(bot)) reply = "PASS";
		else if ([...forText.keys()].some((key) => textOf(lastUser).includes(key))) {
			const key = [...forText.keys()].find((candidate) => textOf(lastUser).includes(candidate))!;
			reply = forText.get(key)!;
			forText.delete(key);
		}
		else if (bot && forBot.get(bot)?.length) reply = forBot.get(bot)!.shift()!;
		else reply = scripted.shift() ?? (bot && byBot.has(bot) ? byBot.get(bot)! : `You said: ${textOf(lastUser).slice(0, 300)}`);
		const id = `chatcmpl-${Date.now()}`;
		const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
		if (typeof reply !== "string" && "hold" in reply && reply.hold !== undefined) await holdOf(reply.hold).promise;
		if (typeof reply !== "string" && "error" in reply) {
			const { error, status = 401, delayMs = 0 } = reply;
			await new Promise((resolve) => setTimeout(resolve, delayMs));
			return json(status, { error: { message: error } });
		}
		if (typeof reply !== "string" && "text" in reply) {
			const { text, delayMs = 0 } = reply as { text: string; delayMs?: number };
			await new Promise((resolve) => setTimeout(resolve, delayMs));
			reply = text;
		}
		if (typeof reply !== "string" && "tool" in reply && reply.delayMs)
			await new Promise((resolve) => setTimeout(resolve, reply.delayMs));
		if (typeof reply !== "string") {
			const previous = [...body.messages].reverse().find((message) => message.role === "tool");
			const say = "say" in reply ? reply.say : undefined;
			const calls = ("calls" in reply ? reply.calls : [reply]).map((one) => ({ id: `call_${Math.random().toString(36).slice(2, 10)}`, type: "function", function: { name: one.tool, arguments: JSON.stringify(fill(one.args, previous)) } }));
			if (!body.stream)
				return json(200, { id, object: "chat.completion", model: body.model, choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: say ?? null, tool_calls: calls } }], usage });
			response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
			const send = (chunk: unknown) => response.write(`data: ${JSON.stringify(chunk)}\n\n`);
			if (say) send({ id, object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta: { role: "assistant", content: say }, finish_reason: null }] });
			send({ id, object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta: { role: "assistant", tool_calls: calls.map((call, index) => ({ index, ...call })) }, finish_reason: null }] });
			send({ id, object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage });
			return response.end("data: [DONE]\n\n");
		}
		if (!body.stream)
			return json(200, { id, object: "chat.completion", model: body.model, choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: reply } }], usage });
		response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
		const send = (chunk: unknown) => response.write(`data: ${JSON.stringify(chunk)}\n\n`);
		for (const word of reply.split(/(?<=\s)/)) {
			send({ id, object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta: { content: word }, finish_reason: null }] });
			await new Promise((resolve) => setTimeout(resolve, WORD_MS));
		}
		send({ id, object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage });
		response.end("data: [DONE]\n\n");
	});
	await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
	const { port: bound } = server.address() as { port: number };
	const script = async (body: FakeScript): Promise<void> => {
		const response = await fetch(`http://127.0.0.1:${bound}/__script`, { method: "POST", body: JSON.stringify(body) });
		if (!response.ok) throw new Error(`the fake model refused the script (${response.status})`);
	};
	return {
		url: `http://127.0.0.1:${bound}/v1`,
		server,
		script,
		scriptFor: (bot: string, replies: Reply[]) => script({ forBot: { [bot]: replies } }),
		release: (hold: string) => holdOf(hold).resolve(),
		close: () => {
			for (const { resolve } of holds.values()) resolve();
			return new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}

if (import.meta.main) {
	const running = await startFakeModelServer(Number(process.argv[2] ?? 0));
	console.log(`fake model server at ${running.url}`);
}

function toolBytes(tools: readonly { function?: { name?: string; description?: string; parameters?: unknown } }[]): number {
	const definitions = tools.map((tool) => ({ name: tool.function?.name, description: tool.function?.description, parameters: tool.function?.parameters }));
	return new TextEncoder().encode(JSON.stringify(definitions)).length;
}
