import type { Page } from "@heygofer/protocol";
import type { Database, Sql } from "@heygofer/ports";
import { defineTool, type ToolRegistration } from "@knightcode/durable";
import { obj, opt, str, unknown as anyJson } from "@knightcode/schema";
import { addCard } from "../threads/host-entries.ts";
import { ownWords } from "../web/own-words.ts";
import { PAGE_TOOL_DESCRIPTION, PageStore } from "./pages.ts";

export interface PageToolsContext {
	database: Database;
	accountId: string;
	botId: string;
	saved(page: Page): Promise<void>;
	image?(fileId: string): Promise<{ mime: string; bytes: Uint8Array } | undefined>;
}

const PAGE_IMAGE_MAX = 2_000_000;
const PAGE_IMAGES_TOTAL = 6_000_000;
const PAGE_IMAGE_TYPES = /^image\/(png|jpeg|gif|webp|svg\+xml)$/;

export async function withPageImages(
	html: string,
	read: (fileId: string) => Promise<{ mime: string; bytes: Uint8Array } | undefined>,
): Promise<string> {
	const used = new Set([...html.matchAll(/file:(file_[\w-]+)/g)].map((match) => match[1]!));
	if (used.size === 0) return html;
	const inline = new Map<string, string>();
	let total = 0;
	for (const name of used) {
		const picture = await read(name);
		if (!picture || !PAGE_IMAGE_TYPES.test(picture.mime))
			throw new Error(`${name} is not a picture in the owner's files (PNG, JPEG, GIF, WebP or SVG).`);
		if (picture.bytes.length > PAGE_IMAGE_MAX) throw new Error(`${name} is over 2 MB; use a smaller picture.`);
		total += picture.bytes.length;
		if (total > PAGE_IMAGES_TOTAL) throw new Error("A page's pictures may total 6 MB at most.");
		let binary = "";
		for (let i = 0; i < picture.bytes.length; i += 0x8000)
			binary += String.fromCharCode(...picture.bytes.subarray(i, i + 0x8000));
		inline.set(name, `data:${picture.mime};base64,${btoa(binary)}`);
	}
	return html.replace(/file:(file_[\w-]+)/g, (whole, name: string) => inline.get(name) ?? whole);
}

const text = (value: unknown, isError = false) => ({
	output: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value) }],
	...(isError ? { isError } : {}),
});

function jsonArgument(value: unknown): unknown {
	if (typeof value !== "string") return value;
	try {
		return JSON.parse(value);
	} catch {
		return value;
	}
}

export function pageTools(context: PageToolsContext): ToolRegistration[] {
	const { database, accountId, botId } = context;
	const pages = <T>(work: (store: PageStore, sql: Sql) => Promise<T>) =>
		database.account(accountId, (sql) => work(new PageStore(sql, accountId), sql));
	return [
		defineTool({
			name: "save_page",
			description: PAGE_TOOL_DESCRIPTION,
			parameters: obj({
				pageId: opt(str({ description: "Your page's id, to replace it with a new version; omit to create a page" })),
				title: str(),
				icon: opt(str({ description: "One emoji for the page" })),
				html: str({ description: "The page body: HTML with inline <style> and <script>" }),
				data: opt(anyJson({ description: "A JSON object the page reads as page.data" })),
			}),
			execute: async (args) => {
				try {
					const data = jsonArgument(args.data);
					const html = context.image ? await withPageImages(args.html, context.image) : args.html;
					const blocks = [{ type: "html", id: "page", html, ...(data === undefined ? {} : { data }) }];
					const page = await pages(async (store, sql) => {
						const saved = args.pageId
							? await store.update(
									args.pageId,
									{ kind: "bot", botId },
									{ title: args.title, blocks, ...(args.icon ? { icon: args.icon } : {}) },
								)
							: await store.create(botId, args.title, blocks, botId, args.icon);
						await addCard(sql, accountId, botId, {
							type: "page",
							pageId: saved.id,
							title: saved.title,
							version: saved.version,
							...(saved.icon ? { icon: saved.icon } : {}),
						});
						return saved;
					});
					await context.saved(page);
					return text(
						`Saved "${page.title}" (page ${page.id}, version ${page.version}); the owner sees it as a card in the chat that opens it, so a sentence or two about it is enough.`,
					);
				} catch (error) {
					return text(error instanceof Error ? error.message : String(error), true);
				}
			},
		}) as ToolRegistration,
		defineTool({
			name: "read_page",
			description: "Read one of your pages (its HTML and data) before changing it; without a pageId, list your pages.",
			deferred: true,
			parameters: obj({ pageId: opt(str()) }),
			execute: async ({ pageId }) => {
				if (!pageId)
					return text(
						(await pages((store) => store.list()))
							.filter((page) => page.ownerBotId === botId)
							.map(({ id, title, updatedAt }) => ({ id, title, updatedAt })),
					);
				const page = await pages((store) => store.get(pageId));
				if (!page) return ownWords("No page with that id.");
				const code = page.blocks.find((block) => block.type === "html");
				return text(
					code
						? { title: page.title, icon: page.icon, version: page.version, html: code.html, data: code.data }
						: { title: page.title, version: page.version, blocks: page.blocks },
				);
			},
		}) as ToolRegistration,
	];
}
