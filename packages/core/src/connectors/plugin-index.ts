import { type CatalogEntry, jsonbText, type SkillFile, type SkillFileUpload } from "@heygofer/protocol";
import type { Database, Sql } from "@heygofer/ports";
import { SKILL_FILE_MAX } from "../skills/files.ts";
import { asUpload, parseSkillFile, skillFolderFiles } from "../skills/github-import.ts";
import { DEFAULT_PERMISSIONS } from "./permissions.ts";

export const MARKETPLACES = [
	{ name: "claude-plugins-official", repo: "anthropics/claude-plugins-official" },
	{ name: "xai-official", repo: "xai-org/plugin-marketplace" },
] as const;

const CATALOG_PATHS = [".grok-plugin/marketplace.json", ".claude-plugin/marketplace.json"];
const MAX_PLUGINS = 500;
const MAX_FILE_BYTES = 256 * 1024;
const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const PARTS_PER_KIND = 20;

export interface PluginPart {
	kind: "command" | "agent" | "skill";
	name: string;
	path: string;
	files?: SkillFile[];
}

const PART_PATHS: { kind: PluginPart["kind"]; pattern: RegExp }[] = [
	{ kind: "command", pattern: /^commands\/([^/]+)\.md$/ },
	{ kind: "agent", pattern: /^agents\/([^/]+)\.md$/ },
	{ kind: "skill", pattern: /^skills\/([^/]+)\/SKILL\.md$/ },
];
const partWords = (part: PluginPart) =>
	part.kind === "command"
		? `Command /${part.name}`
		: part.kind === "agent"
			? `Helper preset ${part.name}`
			: `Skill ${part.name}`;

export function partsOf(
	base: string,
	paths: readonly string[],
	sizes: ReadonlyMap<string, number> = new Map(),
): PluginPart[] {
	const tree = paths.map((path) => ({ path, type: "blob", size: sizes.get(path) ?? 0 }));
	const out: PluginPart[] = [];
	const counts = { command: 0, agent: 0, skill: 0 };
	for (const path of paths) {
		if (!path.startsWith(`${base}/`)) continue;
		const inside = path.slice(base.length + 1);
		for (const { kind, pattern } of PART_PATHS) {
			const name = pattern.exec(inside)?.[1];
			if (
				!name ||
				!NAME.test(name) ||
				counts[kind] >= PARTS_PER_KIND ||
				out.some((part) => part.kind === kind && part.name === name.toLowerCase())
			)
				continue;
			counts[kind]++;
			const files = kind === "skill" ? skillFolderFiles(path.slice(0, path.lastIndexOf("/")), tree) : [];
			out.push({ kind, name: name.toLowerCase(), path, ...(files.length ? { files } : {}) });
		}
	}
	return out;
}

export interface IndexedPlugin {
	entry: CatalogEntry;
	servers: { name: string; url: string }[];
	skills: PluginPart[];
	inert: string[];
}

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

async function repoFiles(repo: string, fetcher: Fetcher): Promise<{ path: string; size: number }[]> {
	const response = await fetcher(`https://api.github.com/repos/${repo}/git/trees/HEAD?recursive=1`, {
		headers: { accept: "application/vnd.github+json", "user-agent": "heygofer" },
	}).catch(() => undefined);
	if (!response?.ok) return [];
	const listing = (await response.json().catch(() => ({}))) as {
		tree?: { path?: unknown; type?: unknown; size?: unknown }[];
	};
	return (listing.tree ?? []).flatMap((node) =>
		node.type === "blob" && typeof node.path === "string"
			? [{ path: node.path, size: typeof node.size === "number" ? node.size : 0 }]
			: [],
	);
}

async function getText(fetcher: Fetcher, url: string): Promise<string | undefined> {
	const response = await fetcher(url);
	if (!response.ok) return undefined;
	const text = await response.text();
	return text.length > MAX_FILE_BYTES ? undefined : text;
}

async function getJson<T>(fetcher: Fetcher, url: string): Promise<T | undefined> {
	const text = await getText(fetcher, url);
	if (text === undefined) return undefined;
	try {
		return JSON.parse(text) as T;
	} catch {
		return undefined;
	}
}

export function safePath(path: string): string | undefined {
	const trimmed = path.replace(/^\.\//, "").replace(/\/$/, "");
	if (
		!trimmed ||
		trimmed.startsWith("/") ||
		trimmed.includes("\\") ||
		trimmed.split("/").some((part) => part === ".." || part === "")
	)
		return undefined;
	return trimmed;
}

const raw = (repo: string, path: string) => `https://raw.githubusercontent.com/${repo}/HEAD/${path}`;

type MarketplaceFile = {
	plugins?: {
		name?: unknown;
		description?: unknown;
		source?: unknown;
		category?: unknown;
		author?: { name?: unknown };
	}[];
};
type McpFile = { mcpServers?: Record<string, { type?: string; url?: string; command?: string }> };
type PluginFile = { hooks?: unknown; commands?: unknown; description?: string };

export async function indexMarketplace(repo: string, fetcher: Fetcher): Promise<IndexedPlugin[]> {
	let catalog: MarketplaceFile | undefined;
	for (const path of CATALOG_PATHS) {
		catalog = await getJson<MarketplaceFile>(fetcher, raw(repo, path));
		if (catalog?.plugins) break;
	}
	const out: IndexedPlugin[] = [];
	const files = catalog?.plugins ? await repoFiles(repo, fetcher) : [];
	const paths = files.map((file) => file.path);
	const sizes = new Map(files.map((file) => [file.path, file.size]));
	for (const plugin of (catalog?.plugins ?? []).slice(0, MAX_PLUGINS)) {
		if (typeof plugin.name !== "string" || !NAME.test(plugin.name)) continue;
		const base = typeof plugin.source === "string" ? safePath(plugin.source) : undefined;
		if (!base) continue;
		const manifest = (await getJson<PluginFile>(fetcher, raw(repo, `${base}/.claude-plugin/plugin.json`))) ?? {};
		const mcp = (await getJson<McpFile>(fetcher, raw(repo, `${base}/.mcp.json`))) ?? {};
		const servers: IndexedPlugin["servers"] = [];
		const inert: string[] = [];
		for (const [name, server] of Object.entries(mcp.mcpServers ?? {})) {
			if (
				server.url &&
				/^https:\/\//i.test(server.url) &&
				(server.type === "http" || server.type === "sse" || !server.type)
			)
				servers.push({ name, url: server.url });
			else if (server.command) inert.push(`local MCP server ${name}`);
		}
		const parts = partsOf(base, paths, sizes);
		if (manifest.hooks) inert.push("hooks");
		if (manifest.commands && !parts.some((part) => part.kind === "command")) inert.push("commands");
		const description = typeof plugin.description === "string" ? plugin.description : (manifest.description ?? "");
		out.push({
			entry: {
				id: plugin.name.toLowerCase(),
				name: plugin.name.replace(/[-_]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
				maker: typeof plugin.author?.name === "string" ? plugin.author.name : plugin.name,
				category: "developer",
				icon: "",
				description: description.slice(0, 300),
				auth: servers.length > 0 ? "oauth" : "none",
				skills: parts.map((part) => ({ name: part.name, description: partWords(part) })),
				permissions: DEFAULT_PERMISSIONS,
			},
			servers,
			skills: parts,
			inert,
		});
	}
	return out;
}

// The default passes the request's headers on: GitHub's listing refuses a request without a User-Agent.
export async function indexPlugins(
	database: Database,
	fetcher: Fetcher = (url, init) => fetch(url, init),
): Promise<number> {
	let stored = 0;
	for (const marketplace of MARKETPLACES) {
		let plugins: IndexedPlugin[];
		try {
			plugins = await indexMarketplace(marketplace.repo, fetcher);
		} catch {
			continue;
		}
		if (plugins.length === 0) continue;
		await database.system("plugin index", async (sql) => {
			await sql.query("DELETE FROM plugin_catalog WHERE marketplace = $1", [marketplace.name]);
			for (const plugin of plugins)
				await sql.query(
					`INSERT INTO plugin_catalog (id, marketplace, entry, servers, skills, inert, indexed_at) VALUES ($1, $2, $3, $4, $5, $6, $7)
					 ON CONFLICT (id) DO UPDATE SET marketplace = excluded.marketplace, entry = excluded.entry, servers = excluded.servers,
					 skills = excluded.skills, inert = excluded.inert, indexed_at = excluded.indexed_at`,
					[
						plugin.entry.id,
						marketplace.name,
						jsonbText(plugin.entry),
						jsonbText(plugin.servers),
						jsonbText(plugin.skills),
						jsonbText(plugin.inert),
						Date.now(),
					],
				);
		});
		stored += plugins.length;
	}
	return stored;
}

export async function pluginParts(sql: Sql, id: string): Promise<{ repo: string; parts: PluginPart[] } | undefined> {
	const row = (
		await sql.query<{ marketplace: string; skills: unknown }>(
			"SELECT marketplace, skills FROM plugin_catalog WHERE id = $1",
			[id],
		)
	).rows[0];
	const repo = MARKETPLACES.find((marketplace) => marketplace.name === row?.marketplace)?.repo;
	if (!row || !repo) return undefined;
	const parts = (row.skills as Partial<PluginPart>[])
		.filter(
			(part): part is PluginPart =>
				PART_PATHS.some((known) => known.kind === part.kind) &&
				typeof part.name === "string" &&
				NAME.test(part.name) &&
				typeof part.path === "string" &&
				safePath(part.path) === part.path,
		)
		.map((part) => {
			const files = (Array.isArray(part.files) ? part.files : []).filter(
				(file): file is SkillFile =>
					typeof file?.path === "string" && safePath(file.path) === file.path && typeof file.size === "number",
			);
			const { files: _stored, ...rest } = part;
			return part.kind === "skill" && files.length ? { ...rest, files } : rest;
		});
	return { repo, parts };
}

export async function fetchPluginSkillFiles(
	repo: string,
	part: PluginPart,
	budget: number,
	fetcher: Fetcher = (url) => fetch(url),
): Promise<{ uploads: SkillFileUpload[]; missing: number }> {
	const folder = part.path.slice(0, part.path.lastIndexOf("/"));
	const files = part.files ?? [];
	const wanted = files.slice(0, Math.max(0, budget));
	const uploads: SkillFileUpload[] = [];
	for (let start = 0; start < wanted.length; start += 6) {
		const batch = await Promise.all(
			wanted.slice(start, start + 6).map(async (file) => {
				const response = await fetcher(
					raw(repo, `${folder}/${file.path}`.split("/").map(encodeURIComponent).join("/")),
				).catch(() => undefined);
				if (!response?.ok) return undefined;
				const bytes = new Uint8Array(await response.arrayBuffer());
				return bytes.byteLength > SKILL_FILE_MAX ? undefined : asUpload(file.path, bytes);
			}),
		);
		for (const upload of batch) if (upload) uploads.push(upload);
	}
	return { uploads, missing: files.length - uploads.length };
}

export async function fetchPluginPart(
	repo: string,
	part: PluginPart,
	fetcher: Fetcher = (url) => fetch(url),
): Promise<{ name: string; description: string; content: string } | undefined> {
	const text = await getText(fetcher, raw(repo, part.path));
	if (!text) return undefined;
	const draft = parseSkillFile(text, part.name);
	const named =
		part.kind === "command"
			? part.name
			: draft.name
					.toLowerCase()
					.replace(/[^a-z0-9._-]+/g, "-")
					.replace(/^-|-$/g, "");
	return { name: NAME.test(named) ? named : part.name, description: draft.description, content: draft.content };
}

export async function pluginEntries(sql: Sql): Promise<CatalogEntry[]> {
	const { rows } = await sql.query<{ entry: CatalogEntry }>("SELECT entry FROM plugin_catalog");
	return rows.map((row) => row.entry);
}
