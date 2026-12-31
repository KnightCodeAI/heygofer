import { readDoc, updateDoc, writeDoc } from "@heygofer/core/account";
import { accountModels, localProviderId, type ModelsConfig, withLocalModels } from "@heygofer/core/bots";
import { accountCredentials } from "@heygofer/core/vault";
import type { Credential } from "@knightcode/ai";
import type { MutableModels } from "@knightcode/ai/models";
import type { HomeRouting, LocalModelServer, LocalModels } from "@heygofer/protocol";
import type { Database } from "@heygofer/ports";
import type pg from "pg";
import { BACKUP_MODELS } from "../bots/backup-models.ts";
import { desktopFetch, desktopOnline } from "./desktop.ts";
import { DesktopGone, type DesktopRelay } from "./relay.ts";

const LOCAL_MODELS = "local-models";
const LOCAL_PROBING = "local-probing";
const LOCAL_SERVERS_MAX = 5;
const LOCAL_CONTEXT_DEFAULT = 32_768;
const PROBE_MS = 2 * 60_000;
const HELPER_MS = 10 * 60_000;

export interface LocalModelsConfig {
	pool: pg.Pool;
	database: Database;
	kek: CryptoKey;
	models: ModelsConfig;
	relay?: DesktopRelay;
}

const hostPort = (url: URL) =>
	`${url.hostname.toLowerCase()}:${url.port || (url.protocol === "https:" ? "443" : "80")}`;

function localServerUrl(raw: string): string {
	let url: URL;
	try {
		url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw.trim()) ? raw.trim() : `http://${raw.trim()}`);
	} catch {
		throw new Error("That is not an address. Try http://localhost:11434/v1.");
	}
	if (url.protocol !== "http:")
		throw new Error(
			"Use an http:// address, such as http://localhost:11434/v1. Servers on your own computer do not use https.",
		);
	if (url.username || url.password)
		throw new Error("Leave the user name and password out of the address; put a key in the API key box.");
	return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

export async function localModelServers(database: Database, accountId: string): Promise<LocalModelServer[]> {
	return database.account(accountId, (sql) => readDoc<LocalModelServer[]>(sql, accountId, LOCAL_MODELS, () => []));
}

export async function localModels(config: LocalModelsConfig, accountId: string): Promise<LocalModels> {
	return {
		servers: await localModelServers(config.database, accountId),
		desktopOnline: await desktopOnline(config.pool, accountId),
	};
}

export async function saveLocalServer(
	config: LocalModelsConfig,
	accountId: string,
	input: {
		id?: string;
		name: string;
		url: string;
		key?: string;
		models: string[];
		vision?: string[];
		contextWindow?: number;
	},
): Promise<LocalModels> {
	const url = localServerUrl(input.url);
	const servers = await localModelServers(config.database, accountId);
	const before = input.id ? servers.find((server) => server.id === input.id) : undefined;
	if (input.id && !before) throw new Error("That server is no longer in your list.");
	if (!before && servers.length >= LOCAL_SERVERS_MAX)
		throw new Error(`You can add up to ${LOCAL_SERVERS_MAX} local model servers.`);
	const name = input.name.trim().slice(0, 60);
	if (!name) throw new Error("Give the server a name.");
	if (servers.some((server) => server.id !== before?.id && server.name.toLowerCase() === name.toLowerCase()))
		throw new Error("Another server already has that name.");
	const models = [...new Set(input.models.map((model) => model.trim()).filter(Boolean))];
	if (models.some((model) => model.length > 200 || /\s/.test(model)))
		throw new Error("A model name has no spaces and at most 200 characters.");
	const vision = (input.vision ?? before?.vision ?? []).filter((model) => models.includes(model));
	const id = before?.id ?? crypto.randomUUID().slice(0, 8);
	if (input.key)
		await accountCredentials(config.database, config.kek, accountId).modify(
			`local:${id}`,
			async () => ({ type: "api_key", key: input.key }) as Credential,
		);
	const next: LocalModelServer = {
		id,
		name,
		url,
		models,
		...(vision.length ? { vision } : {}),
		contextWindow: Math.min(
			2_000_000,
			Math.max(2_048, Math.round(input.contextWindow ?? before?.contextWindow ?? LOCAL_CONTEXT_DEFAULT)),
		),
		hasKey: Boolean(input.key) || (before?.hasKey ?? false),
	};
	await config.database.account(accountId, (sql) =>
		writeDoc(
			sql,
			accountId,
			LOCAL_MODELS,
			before ? servers.map((server) => (server.id === id ? next : server)) : [...servers, next],
		),
	);
	return localModels(config, accountId);
}

export async function removeLocalServer(
	config: LocalModelsConfig,
	accountId: string,
	id: string,
): Promise<LocalModels> {
	const servers = await localModelServers(config.database, accountId);
	if (!servers.some((server) => server.id === id)) return localModels(config, accountId);
	await config.database.account(accountId, async (sql) => {
		await writeDoc(
			sql,
			accountId,
			LOCAL_MODELS,
			servers.filter((server) => server.id !== id),
		);
		await updateDoc<{ provider: string }[]>(
			sql,
			accountId,
			BACKUP_MODELS,
			() => [],
			(models) => models.filter((model) => model.provider !== localProviderId(id)),
		);
	});
	await accountCredentials(config.database, config.kek, accountId).delete(`local:${id}`);
	return localModels(config, accountId);
}

const localKey = async (config: OwnModelsConfig, accountId: string, id: string) => {
	const stored = await accountCredentials(config.database, config.kek, accountId).read(`local:${id}`);
	return stored?.type === "api_key" ? stored.key : undefined;
};

export async function findLocalModels(
	config: LocalModelsConfig,
	accountId: string,
	rawUrl: string,
	key?: string,
	id?: string,
): Promise<string[]> {
	if (!config.relay) throw new Error("Local models are not available on this server.");
	const url = localServerUrl(rawUrl);
	const secret = key || (id ? await localKey(config, accountId, id) : undefined);
	const host = hostPort(new URL(url));
	const probing = (change: (hosts: Record<string, number>) => Record<string, number>) =>
		config.database.account(accountId, (sql) =>
			updateDoc<Record<string, number>>(sql, accountId, LOCAL_PROBING, () => ({}), change),
		);
	await probing((hosts) => ({ ...hosts, [host]: Date.now() + PROBE_MS }));
	let response: Response;
	let text: string;
	try {
		response = await desktopFetch(config.relay, accountId, new URL(`${url}/models`), {
			method: "GET",
			headers: { accept: "application/json", ...(secret ? { authorization: `Bearer ${secret}` } : {}) },
		});
		text = await response.text();
	} finally {
		await probing(({ [host]: _gone, ...rest }) => rest);
	}
	if (response.status === 401 || response.status === 403)
		throw new Error("The server wants an API key, or did not accept this one.");
	if (!response.ok)
		throw new Error(`The server answered ${response.status}. Check the address: it usually ends in /v1.`);
	let listed: unknown;
	try {
		listed = (JSON.parse(text) as { data?: unknown }).data;
	} catch {
		listed = undefined;
	}
	if (!Array.isArray(listed))
		throw new Error("That address did not answer like a model server. It usually ends in /v1.");
	return listed
		.flatMap((entry) => (typeof (entry as { id?: unknown })?.id === "string" ? [(entry as { id: string }).id] : []))
		.slice(0, 500);
}

export async function homeRoutingForDesktop(
	config: LocalModelsConfig,
	accountId: string,
	routing: HomeRouting,
): Promise<HomeRouting> {
	return {
		...routing,
		allowedPrivateHosts: [...new Set([...routing.allowedPrivateHosts, ...(await localHosts(config, accountId))])],
	};
}

export async function localHosts(config: LocalModelsConfig, accountId: string): Promise<string[]> {
	const servers = await localModelServers(config.database, accountId);
	const probing = await config.database.account(accountId, (sql) =>
		readDoc<Record<string, number>>(sql, accountId, LOCAL_PROBING, () => ({})),
	);
	const now = Date.now();
	return [
		...new Set([
			...servers.map((server) => hostPort(new URL(server.url))),
			...Object.entries(probing).flatMap(([host, until]) => (until > now ? [host] : [])),
		]),
	];
}

export type OwnModelsConfig = Omit<LocalModelsConfig, "pool">;

export async function accountModelsWithLocal(
	config: OwnModelsConfig,
	accountId: string,
	background = false,
): Promise<MutableModels> {
	const models = accountModels(config.models, accountCredentials(config.database, config.kek, accountId));
	const relay = config.relay;
	if (!relay) return models;
	const servers = await localModelServers(config.database, accountId);
	return withLocalModels(models, servers, (server) => localFetch(config, relay, accountId, server, background));
}

function localFetch(
	config: OwnModelsConfig,
	relay: DesktopRelay,
	accountId: string,
	server: LocalModelServer,
	background: boolean,
): typeof globalThis.fetch {
	return async (input, init) => {
		const request = new Request(input as RequestInfo, init);
		const refuse = (message: string) =>
			Response.json({ error: { message, type: "local_model_unreachable" } }, { status: 424 });
		const url = new URL(request.url);
		const base = new URL(server.url);
		if (url.protocol !== "http:" || url.host !== base.host || !url.pathname.startsWith(base.pathname))
			return refuse(`${server.name}: not this server's address.`);
		const key = server.hasKey ? await localKey(config, accountId, server.id) : undefined;
		const headers = Object.fromEntries([...request.headers].filter(([name]) => name.toLowerCase() !== "authorization"));
		try {
			return await desktopFetch(relay, accountId, url, {
				method: request.method,
				headers: { ...headers, ...(key ? { authorization: `Bearer ${key}` } : {}) },
				...(request.method === "GET" || request.method === "HEAD" ? {} : { body: await request.text() }),
				...(background
					? { background, signal: AbortSignal.any([request.signal, AbortSignal.timeout(HELPER_MS)]) }
					: { signal: request.signal }),
			});
		} catch (error) {
			return refuse(`${server.name}: ${error instanceof Error ? error.message : String(error)}`);
		}
	};
}

const HOME_ROUTING = "home-routing";

export async function homeRouting(database: Database, accountId: string): Promise<HomeRouting> {
	return database.account(accountId, (sql) =>
		readDoc<HomeRouting>(sql, accountId, HOME_ROUTING, () => ({
			enabled: false,
			route: "desktop",
			failClosed: true,
			allowedPrivateHosts: [],
		})),
	);
}

export async function homeFetch(
	config: LocalModelsConfig,
	accountId: string,
	url: string,
): Promise<{ ok: true; status: number; body: string } | { ok: false; error: string } | undefined> {
	const routing = await homeRouting(config.database, accountId);
	if (!routing.enabled || routing.route !== "desktop") return undefined;
	const target = new URL(url);
	if ((await localHosts(config, accountId)).includes(hostPort(target)))
		return { ok: false, error: "That address is your local model server. Bots reach it only as a model." };
	if (target.protocol !== "http:" && target.protocol !== "https:")
		return { ok: false, error: "Only http:// and https:// pages load through the home route." };
	const offline = () =>
		routing.failClosed
			? { ok: false as const, error: "Home routing is on and the desktop app is offline, so traffic is stopped." }
			: undefined;
	if (!config.relay || !(await desktopOnline(config.pool, accountId))) return offline();
	try {
		const response = await desktopFetch(config.relay, accountId, target, {
			method: "GET",
			headers: { "user-agent": "HeyGofer" },
			signal: AbortSignal.timeout(30_000),
		});
		return { ok: true, status: response.status, body: await response.text() };
	} catch (error) {
		if (error instanceof DesktopGone && !(await desktopOnline(config.pool, accountId))) return offline();
		return {
			ok: false,
			error: `The home route could not reach ${target.host} (${error instanceof Error ? error.message : String(error)}).`,
		};
	}
}
