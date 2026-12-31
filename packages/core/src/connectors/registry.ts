import { type FetchPolicy, guardedFetch } from "../web/guarded-fetch.ts";

export interface RegistryServer {
	name: string;
	title: string;
	description: string;
	url: string;
	website?: string;
}

export const REGISTRY_URL = "https://registry.modelcontextprotocol.io/v0/servers";
const RESULTS_MAX = 20;
export const REGISTRY_QUERY = { min: 2, max: 100 } as const;

export const registrySearchUrl = (query: string) =>
	`${REGISTRY_URL}?${new URLSearchParams({ search: query.trim(), version: "latest", limit: "50" })}`;

export function registryServers(answer: unknown): RegistryServer[] {
	const servers = (answer as { servers?: unknown })?.servers;
	if (!Array.isArray(servers)) throw new Error("The MCP registry gave an answer that could not be read.");
	const out: RegistryServer[] = [];
	const seen = new Set<string>();
	for (const item of servers) {
		const server = (item as { server?: Record<string, unknown> })?.server;
		if (!server || typeof server.name !== "string") continue;
		const remote = (Array.isArray(server.remotes) ? server.remotes : []).find(
			(entry): entry is { type: string; url: string } =>
				(entry as { type?: unknown })?.type === "streamable-http" &&
				typeof (entry as { url?: unknown }).url === "string" &&
				(entry as { url: string }).url.startsWith("https://"),
		);
		if (!remote || /[{}]/.test(remote.url) || seen.has(remote.url)) continue;
		seen.add(remote.url);
		const title = typeof server.title === "string" && server.title.trim() ? server.title.trim() : server.name;
		out.push({
			name: server.name,
			title: title.slice(0, 60),
			description: typeof server.description === "string" ? server.description.slice(0, 300) : "",
			url: remote.url,
			...(typeof server.websiteUrl === "string" && server.websiteUrl.startsWith("https://")
				? { website: server.websiteUrl }
				: {}),
		});
		if (out.length >= RESULTS_MAX) break;
	}
	return out;
}

export async function searchRegistry(query: string, policy: FetchPolicy): Promise<RegistryServer[]> {
	const words = query.trim();
	if (words.length < REGISTRY_QUERY.min || words.length > REGISTRY_QUERY.max)
		throw new Error(`Search with ${REGISTRY_QUERY.min} to ${REGISTRY_QUERY.max} characters.`);
	const response = await guardedFetch(
		registrySearchUrl(words),
		{ headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) },
		policy,
	);
	if (!response.ok) throw new Error(`The MCP registry answered ${response.status}.`);
	return registryServers(await response.json());
}
