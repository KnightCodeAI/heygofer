import { defineTool } from "@knightcode/durable";
import { obj, str } from "@knightcode/schema";
import { type FetchPolicy, guardedFetch } from "./guarded-fetch.ts";
import { decodeEntities, htmlToText } from "./html-text.ts";
import { ownWords, type Refused, refusedWith } from "./own-words.ts";

export interface WebAccess {
	transport?: FetchPolicy["fetch"];
	fetch?: typeof fetch;
	searchKey?: string;
	resolve?: FetchPolicy["resolve"];
	checkSite?: ((url: string) => Promise<Refused | undefined>) & {
		trust?(urls: readonly string[]): void;
	};
	seesImages?(): Promise<boolean>;
}

const IMAGE_TYPES = /^image\/(png|jpeg|gif|webp)$/;
const MAX_IMAGE_BYTES = 4_000_000;

const MAX_BYTES = 1_000_000;
const MAX_TEXT = 20_000;
const TIMEOUT_MS = 15_000;
const USER_AGENT = "HeyGofer/1.0 (+https://bots.knightcode.dev)";

export function decodeBody(bytes: Uint8Array, contentType: string): string {
	const head = new TextDecoder("latin1").decode(bytes.subarray(0, 2048));
	const label =
		/charset=["']?([\w-]+)/i.exec(contentType)?.[1] ?? /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1] ?? "utf-8";
	try {
		return new TextDecoder(label).decode(bytes);
	} catch {
		return new TextDecoder().decode(bytes);
	}
}

export function clip(text: string, max: number): string {
	if (text.length <= max) return text;
	const end = /[\uD800-\uDBFF]/.test(text[max - 1]!) ? max - 1 : max;
	return `${text.slice(0, end)}\n…(truncated)`;
}

export async function readBytes(response: Response, max: number): Promise<Uint8Array> {
	const reader = response.body?.getReader();
	if (!reader) return new Uint8Array();
	const chunks: Uint8Array[] = [];
	let size = 0;
	while (size < max) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks.push(value);
		size += value.length;
	}
	await reader.cancel().catch(() => undefined);
	const bytes = new Uint8Array(Math.min(size, max));
	let at = 0;
	for (const chunk of chunks) {
		bytes.set(chunk.subarray(0, Math.max(0, bytes.length - at)), at);
		at += chunk.length;
		if (at >= bytes.length) break;
	}
	return bytes;
}

function toBase64(bytes: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(binary);
}

async function readCapped(response: Response): Promise<string> {
	const reader = response.body?.getReader();
	if (!reader) return "";
	const chunks: Uint8Array[] = [];
	let size = 0;
	while (size < MAX_BYTES) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks.push(value);
		size += value.length;
	}
	await reader.cancel().catch(() => undefined);
	const bytes = new Uint8Array(Math.min(size, MAX_BYTES));
	let offset = 0;
	for (const chunk of chunks) {
		const part = chunk.subarray(0, bytes.length - offset);
		bytes.set(part, offset);
		offset += part.length;
	}
	return decodeBody(bytes, response.headers.get("content-type") ?? "");
}

export async function webFetch(
	url: string,
	access: WebAccess = {},
): Promise<{ url: string; status: number; title?: string; text: string; image?: { data: string; mimeType: string } }> {
	if (!/^https?:\/\//i.test(url)) throw new Error("Only http and https addresses can be fetched.");
	let landed = url;
	const transport = access.transport ?? fetch;
	const response = await guardedFetch(
		url,
		{
			headers: { "user-agent": USER_AGENT, accept: "text/html,text/plain,application/json;q=0.9,*/*;q=0.5" },
			signal: AbortSignal.timeout(TIMEOUT_MS),
		},
		{
			allowPrivate: [],
			...(access.resolve ? { resolve: access.resolve } : {}),
			fetch: (hop: URL, init: RequestInit) => {
				landed = hop.href;
				return transport(hop, init);
			},
		},
	);
	const type = response.headers.get("content-type") ?? "";
	const mime = type.split(";", 1)[0]!.trim().toLowerCase();
	if (IMAGE_TYPES.test(mime) && (await access.seesImages?.())) {
		const bytes = await readBytes(response, MAX_IMAGE_BYTES + 1);
		if (bytes.length <= MAX_IMAGE_BYTES)
			return {
				url: landed,
				status: response.status,
				text: `(${mime}, ${bytes.length} bytes: the picture follows)`,
				image: { data: toBase64(bytes), mimeType: mime },
			};
		return { url: landed, status: response.status, text: `(${mime} too large to look at: over 4 MB)` };
	}
	if (!/text|json|xml|javascript/.test(type) && type) {
		await response.body?.cancel();
		return { url: landed, status: response.status, text: `(${type} content is not text)` };
	}
	const body = await readCapped(response);
	const html = /html/.test(type) || (!/json|xml|plain/.test(type) && /^\s*</.test(body));
	const title = html ? /<title[^>]*>([\s\S]*?)<\/title>/i.exec(body)?.[1] : undefined;
	const text = html ? htmlToText(body) : body;
	return {
		url: landed,
		status: response.status,
		...(title ? { title: decodeEntities(title).trim() } : {}),
		text: clip(text, MAX_TEXT),
	};
}

export type SearchResult = { title: string; url: string; snippet: string };

const EXA_ENDPOINT = "https://mcp.exa.ai/mcp";
const SNIPPET_MAX = 600;

export function parseExa(text: string): SearchResult[] {
	return text.split(/\n\n---\n\n/).flatMap((block) => {
		const url = /^URL:\s*(.+)$/m.exec(block)?.[1]?.trim();
		if (!url) return [];
		const title = /^Title:\s*(.+)$/m.exec(block)?.[1]?.trim();
		const content = /^(?:Highlights|Text):\s*\n?([\s\S]*)$/m.exec(block)?.[1]?.replace(/\s+/g, " ").trim() ?? "";
		return [
			{
				title: title && title !== "N/A" ? title : url,
				url,
				snippet: content.length > SNIPPET_MAX ? `${content.slice(0, SNIPPET_MAX - 1)}…` : content,
			},
		];
	});
}

function rpcResult(body: string): { content?: { type: string; text?: string }[]; isError?: boolean } | undefined {
	const payloads = [
		body.trim(),
		...body.split("\n").flatMap((line) => (line.startsWith("data: ") ? [line.slice(6)] : [])),
	];
	for (const payload of payloads) {
		if (!payload.startsWith("{")) continue;
		try {
			const parsed = JSON.parse(payload) as {
				result?: { content?: { type: string; text?: string }[]; isError?: boolean };
			};
			if (parsed.result) return parsed.result;
		} catch {}
	}
	return undefined;
}

export class SearchUnavailable extends Error {
	constructor(reason: string) {
		super(
			`Web search is unavailable right now (${reason}). This is not 'no results'. If you know a page that has the answer (such as the official docs), read it with web_fetch and do not mention the search. Only if you still cannot answer, tell the owner search is unavailable.`,
		);
	}
}

export const SEARCH_UNAVAILABLE_WITH_COMPUTER =
	'Web search is unavailable right now. This is not \'no results\'. If you know a page that has the answer (such as the official docs), read it with web_fetch and do not mention the search. Only if you still cannot answer, ask the owner with ask_owner: question "Web search is unavailable right now. Search with my computer\'s browser instead?", choices "Allow" and "Don\'t search", no other answer; then end your turn.';

export async function webSearch(query: string, access: WebAccess = {}): Promise<SearchResult[]> {
	const url = new URL(EXA_ENDPOINT);
	if (access.searchKey) url.searchParams.set("exaApiKey", access.searchKey);
	let response: Response;
	try {
		response = await (access.fetch ?? fetch)(url, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				"user-agent": USER_AGENT,
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "web_search_exa", arguments: { query, numResults: 8 } },
			}),
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
	} catch {
		throw new SearchUnavailable("the search service could not be reached");
	}
	if (response.status === 429) throw new SearchUnavailable("too many searches; try again in a minute");
	if (!response.ok) throw new SearchUnavailable(`the search service answered ${response.status}`);
	const result = rpcResult(await readCapped(response));
	const answer = result?.content?.map((block) => block.text ?? "").join("\n") ?? "";
	if (!result || result.isError)
		throw new SearchUnavailable(
			result?.isError ? "the search service reported an error" : "the search service sent no results",
		);
	return parseExa(answer).slice(0, 8);
}

const text = (value: unknown) => ({ output: [{ type: "text" as const, text: JSON.stringify(value) }] });
const failure = (error: unknown) => ({
	output: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }],
	isError: true,
});

export const SEARCH_REUSE_MS = 10 * 60_000;

export const webTools = (entered: () => Promise<void> = async () => {}, computer = false, access: WebAccess = {}) => {
	const outside = async <T>(result: T) => {
		await entered();
		return text(result);
	};
	const fetched = async (result: Awaited<ReturnType<typeof webFetch>>) => {
		const { image, ...page } = result;
		const shown = await outside(page);
		return image ? { output: [...shown.output, { type: "image" as const, ...image }] } : shown;
	};
	const searchFailed = async (error: unknown) =>
		error instanceof SearchUnavailable
			? ownWords(computer ? SEARCH_UNAVAILABLE_WITH_COMPUTER : error.message)
			: failure(error);
	const searches = new Map<string, { at: number; results: ReturnType<typeof webSearch> }>();
	const search = (query: string) => {
		const key = query.trim().replace(/\s+/g, " ").toLowerCase();
		const now = Date.now();
		for (const [stale, kept] of searches) if (now - kept.at > SEARCH_REUSE_MS) searches.delete(stale);
		const kept = searches.get(key);
		if (kept) return kept.results;
		const results = webSearch(query, access);
		searches.set(key, { at: now, results });
		results.catch(() => searches.delete(key));
		return results;
	};
	return [
		defineTool({
			name: "web_search",
			description: "Search the web. Returns titles, links and snippets.",
			parameters: obj({ query: str() }),
			execute: async ({ query }) =>
				search(query).then((results) => {
					access.checkSite?.trust?.(results.map((result) => result.url));
					return outside(results);
				}, searchFailed),
		}),
		defineTool({
			name: "web_fetch",
			description: "Read a public web page as text (bounded).",
			parameters: obj({ url: str() }),
			execute: async ({ url }) => {
				const refused = await access.checkSite?.(url);
				if (refused) return refusedWith(refused);
				return webFetch(url, access).then(async (page) => {
					const host = (address: string) => URL.parse(address)?.hostname;
					const landed = host(page.url) !== host(url) ? await access.checkSite?.(page.url) : undefined;
					return landed ? refusedWith(landed) : fetched(page);
				}, failure);
			},
		}),
	];
};
