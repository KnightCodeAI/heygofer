import {
	type Page,
	type PageBlock,
	PageSchema,
	type PageSummary,
	parse,
	ProtocolError,
	asStored,
	jsonbText,
	storedText,
} from "@heygofer/protocol";
import type { Sql } from "@heygofer/ports";
import { randomToken } from "../auth/util.ts";

export const PAGE_TOOL_DESCRIPTION = `Create or replace a page the owner opens from the chat and the Pages library (a document, report, tracker or dashboard). Use it whenever they ask for a page or anything they will look at again; never paste a page into chat.
HTML with inline <style> and <script>, sandboxed with NO network (no fetch, external scripts, fonts or images). Content goes in the HTML, or as JSON in \`data\` (read as page.data). Charts: inline SVG or divs. Images: data: URIs or src='file:<file id>'.
Already styled for the app's theme: body, headings, tables, buttons; classes .card .grid .row .muted .faint .num .stat .badge .scroll; CSS variables --bg --surface --surface-2 --text --text-2 --text-3 --border --accent --on-accent --danger --success --warning --font --mono; page.theme is "light" or "dark".
Actions follow the owner's approval rules: page.runRoutine(routineId, label), page.runAction(appId, tool, args, label); links open a new tab.
To change a page, pass its pageId with the complete new HTML (read_page shows it). One emoji as the icon.`;

export class PageRefused extends Error {
	constructor(reason: string) {
		super(reason);
		this.name = "PageRefused";
	}
}

const MARKUP =
	/<\s*\/?\s*(script|iframe|object|embed|style|link|meta|img|svg|a|div|span|form|input|button|html|body|base)\b|\bon[a-z]+\s*=|javascript:|data:text\/html/i;

function scan(value: unknown, path: string): void {
	if (typeof value === "string") {
		if (MARKUP.test(value))
			throw new PageRefused(`${path} carries HTML or script; pages hold Markdown text and structured blocks only`);
		return;
	}
	if (Array.isArray(value)) value.forEach((item, index) => scan(item, `${path}/${index}`));
	else if (value && typeof value === "object")
		for (const [key, item] of Object.entries(value)) scan(item, `${path}/${key}`);
}

const BLOCKS_MAX = 500;

export function validateBlocks(given: unknown): PageBlock[] {
	const blocks = asStored(given);
	let parsed: PageBlock[];
	try {
		parsed = parse(PageSchema.properties.blocks, blocks) as PageBlock[];
	} catch (error) {
		throw new PageRefused(
			error instanceof ProtocolError ? `${error.path || "blocks"}: ${error.message}` : "not page blocks",
		);
	}
	if (parsed.length > BLOCKS_MAX) throw new PageRefused(`blocks: at most ${BLOCKS_MAX} blocks`);
	parsed.forEach((block, index) => scan(block.type === "html" ? { ...block, html: "" } : block, `blocks/${index}`));
	return parsed;
}

const cleanIcon = (icon: string | undefined) => {
	const trimmed = icon && storedText(icon).trim();
	return trimmed && [...trimmed].length <= 4 && !/[<>]/.test(trimmed) ? trimmed : undefined;
};

export function htmlText(html: string): string {
	return html
		.replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
		.replace(/<br\s*\/?>|<\/(p|div|h[1-6]|li|tr|section|article|header)>/gi, "\n")
		.replace(/<[^>]+>/g, " ")
		.replace(/&nbsp;/g, " ")
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/[ \t]+/g, " ")
		.replace(/\n\s*\n+/g, "\n\n")
		.trim();
}

export type Editor = { kind: "user" } | { kind: "bot"; botId: string };

type Row = {
	id: string;
	title: string;
	icon: string | null;
	owner_bot: string;
	pinned: boolean;
	version: number;
	blocks: PageBlock[];
	updated_at: string | number;
};

const toPage = (row: Row): Page => ({
	id: row.id,
	title: row.title,
	...(row.icon ? { icon: row.icon } : {}),
	ownerBotId: row.owner_bot,
	pinned: row.pinned,
	version: row.version,
	blocks: row.blocks,
	updatedAt: Number(row.updated_at),
});

export class PageStore {
	readonly #sql: Sql;
	readonly #accountId: string;

	constructor(sql: Sql, accountId: string) {
		this.#sql = sql;
		this.#accountId = accountId;
	}

	async create(ownerBotId: string, title: string, blocks: unknown, author: string, icon?: string): Promise<Page> {
		const checked = validateBlocks(blocks);
		const id = `page_${crypto.randomUUID()}`;
		const now = Date.now();
		const name = storedText(title).trim().slice(0, 200) || "Untitled";
		await this.#sql.query(
			"INSERT INTO pages (id, account_id, title, icon, owner_bot, version, blocks, updated_at) VALUES ($1, $2, $3, $4, $5, 1, $6::jsonb, $7)",
			[id, this.#accountId, name, cleanIcon(icon) ?? null, ownerBotId, jsonbText(checked), now],
		);
		await this.#addVersion(id, 1, name, checked, author, now);
		return (await this.get(id))!;
	}

	async get(id: string): Promise<Page | undefined> {
		const { rows } = await this.#sql.query<Row>("SELECT * FROM pages WHERE id = $1", [id]);
		return rows[0] ? toPage(rows[0]) : undefined;
	}

	async list(query = ""): Promise<PageSummary[]> {
		const { rows } = await this.#sql.query<Row>(
			`SELECT * FROM pages WHERE $1 = '' OR strpos(lower(title), $1) > 0 OR strpos(lower(blocks::text), $1) > 0
			 ORDER BY pinned DESC, updated_at DESC`,
			[query.toLowerCase()],
		);
		return rows.map((row) => ({
			id: row.id,
			title: row.title,
			...(row.icon ? { icon: row.icon } : {}),
			ownerBotId: row.owner_bot,
			pinned: row.pinned,
			updatedAt: Number(row.updated_at),
		}));
	}

	async update(
		id: string,
		editor: Editor,
		change: { title?: string; icon?: string; blocks?: unknown; baseVersion?: number },
	): Promise<Page> {
		const { rows } = await this.#sql.query<Row>("SELECT * FROM pages WHERE id = $1 FOR UPDATE", [id]);
		const current = rows[0] ? toPage(rows[0]) : undefined;
		if (!current) throw new PageRefused("no such page");
		if (editor.kind === "bot" && editor.botId !== current.ownerBotId)
			throw new PageRefused("a bot edits only pages it created");
		if (change.baseVersion !== undefined && change.baseVersion !== current.version)
			throw new PageRefused("the page changed since it was read");
		const blocks = change.blocks === undefined ? current.blocks : validateBlocks(change.blocks);
		const title =
			storedText(change.title ?? "")
				.trim()
				.slice(0, 200) || current.title;
		const version = current.version + 1;
		const now = Date.now();
		const icon = change.icon === undefined ? (current.icon ?? null) : (cleanIcon(change.icon) ?? null);
		await this.#sql.query(
			"UPDATE pages SET title = $1, icon = $2, version = $3, blocks = $4::jsonb, updated_at = $5 WHERE id = $6",
			[title, icon, version, jsonbText(blocks), now, id],
		);
		await this.#addVersion(id, version, title, blocks, editor.kind === "user" ? "user" : editor.botId, now);
		return (await this.get(id))!;
	}

	async version(id: string, version: number): Promise<Page | undefined> {
		const current = await this.get(id);
		const { rows } = await this.#sql.query<{ title: string; blocks: PageBlock[]; at: string | number }>(
			"SELECT title, blocks, at FROM page_versions WHERE page_id = $1 AND version = $2",
			[id, version],
		);
		const row = rows[0];
		if (!current || !row) return undefined;
		return { ...current, title: row.title, blocks: row.blocks, version, updatedAt: Number(row.at) };
	}

	async versions(id: string): Promise<{ version: number; author: string; at: number }[]> {
		const { rows } = await this.#sql.query<{ version: number; author: string; at: string | number }>(
			"SELECT version, author, at FROM page_versions WHERE page_id = $1 ORDER BY version DESC",
			[id],
		);
		return rows.map((row) => ({ version: row.version, author: row.author, at: Number(row.at) }));
	}

	async pin(id: string, pinned: boolean): Promise<void> {
		await this.#sql.query("UPDATE pages SET pinned = $1 WHERE id = $2", [pinned, id]);
	}

	async delete(id: string, editor: Editor): Promise<void> {
		const current = await this.get(id);
		if (!current) return;
		if (editor.kind === "bot" && editor.botId !== current.ownerBotId)
			throw new PageRefused("a bot edits only pages it created");
		await this.#sql.query("DELETE FROM pages WHERE id = $1", [id]);
	}

	async markdown(id: string): Promise<string> {
		const page = await this.get(id);
		if (!page) throw new PageRefused("no such page");
		return pageMarkdown(page);
	}

	async shareToken(id: string): Promise<string | undefined> {
		const { rows } = await this.#sql.query<{ token: string }>("SELECT token FROM shared_pages WHERE page_id = $1", [
			id,
		]);
		return rows[0]?.token;
	}

	async setShare(id: string, access: "private" | "link"): Promise<void> {
		if (access === "private") await this.#sql.query("DELETE FROM shared_pages WHERE page_id = $1", [id]);
		else
			await this.#sql.query(
				"INSERT INTO shared_pages (token, account_id, page_id, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT (account_id, page_id) DO NOTHING",
				[randomToken(18), this.#accountId, id, Date.now()],
			);
	}

	#addVersion(id: string, version: number, title: string, blocks: PageBlock[], author: string, at: number) {
		return this.#sql.query(
			"INSERT INTO page_versions (account_id, page_id, version, title, blocks, author, at) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)",
			[this.#accountId, id, version, title, jsonbText(blocks), author, at],
		);
	}
}

export function pageMarkdown(page: Page): string {
	const lines = [`# ${page.title}`, ""];
	for (const block of page.blocks) {
		if (block.type === "text") lines.push(block.text, "");
		else if (block.type === "html") lines.push(htmlText(block.html), "");
		else if (block.type === "table")
			lines.push(
				`| ${block.columns.join(" | ")} |`,
				`| ${block.columns.map(() => "---").join(" | ")} |`,
				...block.rows.map((row) => `| ${row.map((cell) => String(cell ?? "")).join(" | ")} |`),
				"",
			);
		else if (block.type === "chart")
			lines.push(
				`_${block.spec.title ?? "Chart"}_: ${block.spec.series.map((s) => `${s.name} ${s.values.join(", ")}`).join("; ")}`,
				"",
			);
		else if (block.type === "widget") lines.push(`**${block.title}**: ${JSON.stringify(block.data ?? null)}`, "");
		else if (block.type === "image" || block.type === "file")
			lines.push(`[${block.type === "image" ? block.alt : block.name}](file:${block.fileId})`, "");
	}
	return lines.join("\n");
}

export async function sharedPage(sql: Sql, token: string): Promise<{ accountId: string; page: Page } | undefined> {
	const { rows } = await sql.query<Row & { account_id: string }>(
		"SELECT p.* FROM shared_pages s JOIN pages p ON p.id = s.page_id WHERE s.token = $1",
		[token],
	);
	return rows[0] ? { accountId: rows[0].account_id, page: toPage(rows[0]) } : undefined;
}
