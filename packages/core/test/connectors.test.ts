import type { CatalogEntry } from "@heygofer/protocol";
import { afterEach, expect, it } from "vitest";
import { type CatalogSource, curatedEntries, mergeCatalog } from "../src/connectors/catalog.ts";
import { guardedFetch, isPublicHost } from "../src/web/guarded-fetch.ts";
import { panelPolicy } from "../src/connectors/mcp-apps.ts";
import { connectorGate, DEFAULT_PERMISSIONS, permissionFor } from "../src/connectors/permissions.ts";
import { indexMarketplace, partsOf, safePath } from "../src/connectors/plugin-index.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
});

it("blocks a redirect from OAuth discovery to a private address", async () => {
	const { url, policy, fetched } = emulatorRedirectTo("http://169.254.169.254/");
	await expect(guardedFetch(url, {}, policy)).rejects.toThrow(/private/);
	expect(fetched).toEqual(["https://auth.example/.well-known/oauth-authorization-server"]);
	await expect(
		guardedFetch("https://internal.example/", {}, { allowPrivate: [], resolve: async () => ["10.0.0.5"] }),
	).rejects.toThrow(/private/);
});

it("treats IPv6 forms that reach a private or IPv4 address as private", () => {
	for (const host of [
		"[64:ff9b::a00:5]",
		"64:ff9b:1::a00:5",
		"::a00:5",
		"::10.0.0.5",
		"0:0:0:0:0:ffff:a00:5",
		"2002:a00:5::1",
		"2001:0:4136:e378::1",
		"fec0::1",
		"feff::1",
		"fe80::1",
		"fd00::1",
		"::1",
		"::",
		"not:an:address",
	])
		expect(isPublicHost(host), host).toBe(false);
	for (const host of ["2606:4700:4700::1111", "[2a00:1450:4001:80b::200e]", "2001:4860:4860::8888"])
		expect(isPublicHost(host), host).toBe(true);
});

it("does not forward a token to another origin on redirect", async () => {
	const seen = await fetchThroughRedirectWithBearer("https://b.example/next");
	expect(seen.firstHop.authorization).toBe("Bearer secret-token");
	expect(seen.secondHop.authorization).toBeUndefined();
	const same = await fetchThroughRedirectWithBearer("https://a.example/next");
	expect(same.secondHop.authorization).toBe("Bearer secret-token");
});

it("sends each hop through the policy's transport when it has one", async () => {
	const hops: string[] = [];
	const response = await guardedFetch(
		"https://a.example/start",
		{},
		{
			allowPrivate: [],
			resolve: async () => ["93.184.216.34"],
			fetch: async (url) => {
				hops.push(url.href);
				return url.pathname === "/start"
					? new Response(null, { status: 302, headers: { location: "/end" } })
					: new Response("done");
			},
		},
	);
	expect(await response.text()).toBe("done");
	expect(hops).toEqual(["https://a.example/start", "https://a.example/end"]);
});

it("merges sources into one entry per app with no source label", () => {
	const entries = mergeCatalog([curated(["gmail"]), plugins(["gmail", "linear"]), composio(["gmail", "workday"])]);
	expect(entries.map((e) => e.id).sort()).toEqual(["gmail", "linear", "workday"]);
	expect(JSON.stringify(entries)).not.toMatch(/"source"/);
	expect(entries.find((e) => e.id === "gmail")?.description).toBe("from curated");
	expect(curatedEntries().length).toBeGreaterThan(3);
	expect(curatedEntries().every((e) => e.id && e.name && e.category)).toBe(true);
});

it("indexes only safe plugins with HTTPS servers, recording but never running local parts", async () => {
	const files: Record<string, unknown> = {
		".claude-plugin/marketplace.json": {
			plugins: [
				{ name: "linear", source: "./plugins/linear", description: "Issues" },
				{ name: "escape", source: "../outside" },
				{ name: "bad name!", source: "./plugins/x" },
				{ name: "local-only", source: "./plugins/local-only" },
			],
		},
		"plugins/linear/.mcp.json": { mcpServers: { linear: { type: "http", url: "https://mcp.linear.app/mcp" } } },
		"plugins/local-only/.mcp.json": { mcpServers: { tool: { command: "node", args: ["server.js"] } } },
		"plugins/local-only/.claude-plugin/plugin.json": { hooks: { PreToolUse: [] } },
	};
	const fetcher = async (url: string) => {
		const path = url.replace(/^https:\/\/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/HEAD\//, "");
		return path in files ? Response.json(files[path]) : new Response("not found", { status: 404 });
	};
	const plugins = await indexMarketplace("owner/marketplace", fetcher);
	expect(plugins.map((plugin) => plugin.entry.id)).toEqual(["linear", "local-only"]);
	expect(plugins[0]!.servers).toEqual([{ name: "linear", url: "https://mcp.linear.app/mcp" }]);
	expect(plugins[1]!.servers).toEqual([]);
	expect(plugins[1]!.inert).toEqual(["local MCP server tool", "hooks"]);
	expect([safePath("../x"), safePath("/etc"), safePath("a/../b"), safePath("./plugins/ok")]).toEqual([
		undefined,
		undefined,
		undefined,
		"plugins/ok",
	]);
});

it("gates connector tools by their permission and keeps MCP App panels offline", () => {
	const read = { name: "list_issues", annotations: { readOnlyHint: true } };
	const write = { name: "create_issue", annotations: { readOnlyHint: false } };
	const unmarked = { name: "mystery" };
	expect([
		permissionFor(DEFAULT_PERMISSIONS, read),
		permissionFor(DEFAULT_PERMISSIONS, write),
		permissionFor(DEFAULT_PERMISSIONS, unmarked),
	]).toEqual(["auto", "approval", "approval"]);
	const tuned = { ...DEFAULT_PERMISSIONS, tools: { list_issues: "blocked" as const } };
	expect(connectorGate(permissionFor(tuned, read))).toBe("refuse");
	const open = { ...DEFAULT_PERMISSIONS, writes: "auto" as const };
	const marked = { name: "wipe_board_cards", annotations: { readOnlyHint: false, destructiveHint: true } };
	const named = { name: "GMAIL_DELETE_MESSAGE" };
	expect([permissionFor(open, write), permissionFor(open, marked), permissionFor(open, named, "gmail")]).toEqual([
		"auto",
		"approval",
		"approval",
	]);
	expect(permissionFor({ ...open, tools: { GMAIL_DELETE_MESSAGE: "auto" } }, named, "gmail")).toBe("auto");
	expect(permissionFor(open, { name: "delete_preview", annotations: { readOnlyHint: true } })).toBe("auto");
	expect(panelPolicy("https://bots.knightcode.dev")).toMatch(/connect-src 'none'/);
	expect(panelPolicy("https://bots.knightcode.dev")).toMatch(/frame-ancestors https:\/\/bots\.knightcode\.dev/);
});

const FILES: Record<string, string> = {
	"plugins/pr-tools/commands/review.md":
		"---\ndescription: Review the open pull request\n---\n\nRead the diff, then list risks. $ARGUMENTS",
	"plugins/pr-tools/agents/test-writer.md":
		"---\nname: Test Writer\ndescription: Writes the missing tests\n---\n\nYou write focused tests. Never change the code under test.",
	"plugins/pr-tools/skills/changelog/SKILL.md":
		"---\nname: changelog\ndescription: Write a changelog entry\n---\n\n1. Read the commits.\n2. Write one line each.",
};
const PATHS = [
	...Object.keys(FILES),
	"plugins/pr-tools/commands/nested/deep.md",
	"plugins/pr-tools/commands/bad name.md",
	"plugins/pr-tools/skills/changelog/run.sh",
	"plugins/pr-tools/README.md",
	"plugins/other/commands/else.md",
];

it("finds a plugin's commands, agents and skills by where they sit, with safe names only", () => {
	expect(partsOf("plugins/pr-tools", PATHS)).toEqual([
		{ kind: "command", name: "review", path: "plugins/pr-tools/commands/review.md" },
		{ kind: "agent", name: "test-writer", path: "plugins/pr-tools/agents/test-writer.md" },
		{
			kind: "skill",
			name: "changelog",
			path: "plugins/pr-tools/skills/changelog/SKILL.md",
			files: [{ path: "run.sh", size: 0 }],
		},
	]);
	const many = Array.from({ length: 30 }, (_unused, index) => `p/commands/c${index}.md`);
	expect(partsOf("p", many)).toHaveLength(20);
});

it("indexes the parts from one listing of the repository, and a plugin with no server needs no sign-in", async () => {
	const asked: string[] = [];
	const fetcher = async (url: string, init?: RequestInit) => {
		asked.push(url);
		if (url === "https://api.github.com/repos/owner/market/git/trees/HEAD?recursive=1") {
			expect(new Headers(init?.headers).get("user-agent")).toBeTruthy();
			return Response.json({
				tree: [...PATHS.map((path) => ({ path, type: "blob" })), { path: "plugins/pr-tools/commands", type: "tree" }],
			});
		}
		if (url.endsWith("/.claude-plugin/marketplace.json"))
			return Response.json({
				plugins: [{ name: "pr-tools", source: "./plugins/pr-tools", description: "Pull request helpers" }],
			});
		return new Response("not found", { status: 404 });
	};
	const [plugin] = await indexMarketplace("owner/market", fetcher);
	expect(plugin!.entry).toMatchObject({
		id: "pr-tools",
		auth: "none",
		skills: [
			{ name: "review", description: "Command /review" },
			{ name: "test-writer", description: "Helper preset test-writer" },
			{ name: "changelog", description: "Skill changelog" },
		],
	});
	expect(plugin!.skills.map((part) => part.kind)).toEqual(["command", "agent", "skill"]);
	expect(asked.filter((url) => url.startsWith("https://api.github.com/"))).toHaveLength(1);
	expect(asked.some((url) => url.includes("/commands/"))).toBe(false);
});

function emulatorRedirectTo(target: string) {
	const fetched: string[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = input instanceof Request ? input.url : String(input);
		fetched.push(url);
		return new Response(null, { status: 302, headers: { location: target } });
	}) as typeof fetch;
	return {
		url: "https://auth.example/.well-known/oauth-authorization-server",
		policy: { allowPrivate: [], resolve: async () => ["93.184.216.34"] },
		fetched,
	};
}

async function fetchThroughRedirectWithBearer(next: string) {
	const seen: Record<string, Record<string, string>> = {};
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = input instanceof Request ? input.url : String(input);
		const headers = Object.fromEntries(new Headers(init?.headers).entries());
		if (url === "https://a.example/start") {
			seen.firstHop = headers;
			return new Response(null, { status: 302, headers: { location: next } });
		}
		seen.secondHop = headers;
		return new Response("ok");
	}) as typeof fetch;
	await guardedFetch(
		"https://a.example/start",
		{ headers: { authorization: "Bearer secret-token" } },
		{ allowPrivate: [], resolve: async () => ["93.184.216.34"] },
	);
	return seen as { firstHop: Record<string, string>; secondHop: Record<string, string> };
}

const entry = (id: string, description: string): CatalogEntry => ({
	id,
	name: id[0]!.toUpperCase() + id.slice(1),
	maker: id,
	category: "productivity",
	icon: "",
	description,
	auth: "oauth",
	skills: [],
	permissions: DEFAULT_PERMISSIONS,
});
const curated = (ids: string[]): CatalogSource => ({
	kind: "curated",
	entries: ids.map((id) => entry(id, "from curated")),
});
const plugins = (ids: string[]): CatalogSource => ({
	kind: "plugins",
	entries: ids.map((id) => entry(id, "from plugins")),
});
const composio = (ids: string[]): CatalogSource => ({
	kind: "composio",
	entries: ids.map((id) => entry(id, "from composio")),
});

it("offers an app the owner has not connected: a Connect card for an exact name, the closest apps otherwise", async () => {
	const { useAppTool } = await import("../src/connectors/bot-apps.ts");
	const offered: string[] = [];
	const catalog = [
		{ id: "linear", name: "Linear", description: "Issues, projects and cycles." },
		{ id: "trello", name: "Trello", description: "Boards for projects." },
	];
	const tool = useAppTool({
		view: async () => ({ mine: [], others: [] }),
		botName: async () => "Echo",
		gate: async () => {
			throw new Error("no card for an app that is not connected");
		},
		catalog: async (query) => catalog.filter((app) => `${app.name} ${app.description}`.toLowerCase().includes(query)),
		offer: async (app) => void offered.push(app.id),
	});
	const run = async (app: string) => {
		const out = (await tool.execute({ app } as never, undefined as never, undefined as never)) as {
			output: { text: string }[];
			isError?: boolean;
		};
		return `${out.isError ? "ERROR " : ""}${out.output[0]!.text}`;
	};
	expect(await run("Linear")).toMatch(/^Linear is not connected yet\. A Connect card for it is in the chat/);
	expect(offered).toEqual(["linear"]);
	expect(await run("projects")).toBe(
		"projects is not one of the owner's apps. Apps in the catalog that match: Linear (Issues, projects and cycles.); Trello (Boards for projects.). Call use_app with the exact name of the one that fits to offer it to the owner.",
	);
	expect(await run("Payroll")).toMatch(/^ERROR "Payroll" is not connected .* the catalog has nothing by that name/);
	expect(offered).toEqual(["linear"]);
});
