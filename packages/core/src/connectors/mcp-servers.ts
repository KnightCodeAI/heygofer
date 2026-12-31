import type { Credential, CredentialStore } from "@knightcode/ai";
import type { ServerAuth, ServerHealth } from "@heygofer/protocol";
import {
	authorizeMcp,
	discoverOAuthServerInfo,
	type McpOAuthProviderOptions,
	type McpOAuthState,
} from "@knightcode/mcp/oauth";
import type { Database, Sql } from "@heygofer/ports";
import { eachOf } from "../account/deletion.ts";
import { isDeleted } from "../auth/accounts.ts";
import { readDoc, updateDoc } from "../account/docs.ts";
import { type FetchPolicy, guardedFetch, guardedFetcher } from "../web/guarded-fetch.ts";
import { readBytes } from "../web/web-tools.ts";
import { connectMcp, type McpConnection } from "./mcp.ts";
import { importGraphql, introspection } from "./graphql.ts";
import {
	describeFailure,
	failedOnOurSide,
	fromDatabase,
	patiently,
	refusedSignIn,
	SignInNeeded,
} from "./mcp-failures.ts";
import { type ConnectionSignIn, RotationSafeProvider, type SharedRenewal, sharedRenewal } from "./mcp-renewals.ts";
import { Unreadable } from "../vault/envelope.ts";
import { awaitsSignIn, sameSignIn, secretOf, type ServerSecret, withStoredTokens } from "./mcp-secrets.ts";
import { endSignIn, sharedTokens, type SignInEnd } from "./mcp-revoke.ts";
import { importOpenApi, type OpenApiOperation, openApiRequest } from "./openapi.ts";
import { mcpAppOf, PANEL_HTML_MAX, type ToolApp } from "./mcp-apps.ts";
import type { CallToolResult, McpClient } from "@knightcode/mcp";
import { destroysByName } from "@heygofer/protocol";

export interface ServerTool {
	name: string;
	description: string;
	read: boolean;
	destructive?: boolean;
	inputSchema: unknown;
	app?: ToolApp;
	op?: OpenApiOperation;
	graphql?: string;
}

export type ServerKind = "mcp" | "openapi" | "graphql";

export interface ServerConfig {
	url: string;
	kind?: ServerKind;
	base?: string;
	auth: ServerAuth["kind"];
	header?: string;
	clientId?: string;
	tools?: ServerTool[];
	health?: ServerHealth;
}

export interface McpServersDeps {
	database: Database;
	accountId: string;
	credentials(): CredentialStore;
	redirectUrl: string;
	allowPrivate: string[];
	builtin(id: string): { url: string; auth: ServerAuth["kind"] } | undefined;
	transport?: FetchPolicy["fetch"];
	readYaml(text: string): unknown;
}

const DOC = "mcp-servers";
const PENDING = "mcp-oauth-pending";
const PENDING_TTL_MS = 15 * 60_000;
const CHECK_TIMEOUT_MS = 20_000;
const CALL_TIMEOUT_MS = 5 * 60_000;
const TOOLS_MAX = 200;
const DOCUMENT_MAX = 5 * 1024 * 1024;

const withoutFiles = (key: string, value: unknown) =>
	(key === "data" || key === "blob") && typeof value === "string"
		? `(${Math.ceil((value.length * 3) / 4 / 1024)} KB, left out)`
		: value;

async function bodyOf(response: Response): Promise<{ text: string; tooLong: boolean }> {
	const bytes = await readBytes(response, DOCUMENT_MAX + 1);
	return { text: new TextDecoder().decode(bytes), tooLong: bytes.length > DOCUMENT_MAX };
}

const FORBIDDEN_HEADERS = /^(host|content-length|content-type|connection|transfer-encoding|cookie|accept|mcp-.*)$/i;

const UNREACHABLE_AFTER = 2;

export const ENDED_MEANWHILE = "This app was disconnected before its sign-in was finished. Connect it again.";

function readDocument(text: string, readYaml: (text: string) => unknown): unknown {
	try {
		return JSON.parse(text);
	} catch {
		try {
			return readYaml(text);
		} catch {
			throw new Error("The OpenAPI document is neither JSON nor YAML.");
		}
	}
}

const authHeaders = (kind: ServerAuth["kind"], header: string | undefined, token: string): Record<string, string> =>
	kind === "header" && header ? { [header.trim()]: token } : { authorization: `Bearer ${token}` };

function sendable(token: string): string {
	const text = token.trim();
	if (/[^\t\x20-\x7e\x80-\xff]/.test(text))
		throw new Error(
			"The token holds a character that cannot be sent. Copy it again, without line breaks or curly quotes.",
		);
	return text;
}

export function validateAuth(auth: ServerAuth): void {
	if ((auth.kind === "token" || auth.kind === "header") && !sendable(auth.token ?? ""))
		throw new Error("Enter the token.");
	if (auth.kind === "header") {
		const name = auth.header?.trim() ?? "";
		if (!/^[A-Za-z0-9-]{1,100}$/.test(name) || FORBIDDEN_HEADERS.test(name))
			throw new Error("That header name cannot be used.");
	}
}

/**
 * A server's input schema, minus regex patterns JavaScript cannot compile (servers written for other regex dialects
 * send them, and one bad pattern makes a provider refuse every request that offers the tool), with its own `$ref`s
 * written out (some providers refuse references, and every provider tried refuses a schema that refers to itself, so
 * one such tool failed every request). Everything else stays: integer types, numeric bounds and length limits all
 * reach the model.
 */
export function cleanSchema(schema: unknown): unknown {
	return clean(inlineRefs(schema));
}

type SchemaNode = Record<string, unknown>;
const isSchemaNode = (value: unknown): value is SchemaNode =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const REF_DEPTH = 4;
const REF_NODES_MAX = 5_000;

const DATA_KEYS = new Set(["const", "default", "enum", "examples"]);
const NAMED_SCHEMAS = new Set(["properties", "patternProperties", "dependentSchemas"]);

export function inlineRefs(schema: unknown): unknown {
	if (!isSchemaNode(schema) || !JSON.stringify(schema).includes('"$ref"')) return schema;
	const budget = { nodes: 0 };
	const target = (ref: string): unknown => {
		if (ref === "#") return schema;
		if (!ref.startsWith("#/")) return undefined;
		let node: unknown = schema;
		for (const part of ref.slice(2).split("/"))
			node = isSchemaNode(node) ? node[decodeURIComponent(part).replace(/~1/g, "/").replace(/~0/g, "~")] : undefined;
		return node;
	};
	const walk = (node: unknown, depth: number): unknown => {
		if (++budget.nodes > REF_NODES_MAX) return {};
		if (Array.isArray(node)) return node.map((item) => walk(item, depth));
		if (!isSchemaNode(node)) return node;
		if (typeof node.$ref === "string") {
			const found = target(node.$ref);
			const { $ref: _ref, ...beside } = node;
			if (depth >= REF_DEPTH || !isSchemaNode(found)) return walk(beside, depth);
			const { $defs: _defs, definitions: _definitions, ...referenced } = found;
			return walk({ ...referenced, ...beside }, depth + 1);
		}
		const out: SchemaNode = {};
		for (const [key, value] of Object.entries(node)) {
			if (DATA_KEYS.has(key)) out[key] = value;
			else if (NAMED_SCHEMAS.has(key) && isSchemaNode(value))
				out[key] = Object.fromEntries(Object.entries(value).map(([name, sub]) => [name, walk(sub, depth)]));
			else out[key] = walk(value, depth);
		}
		return out;
	};
	const { $defs: _defs, definitions: _definitions, ...root } = schema;
	return walk(root, 0);
}

function clean(schema: unknown): unknown {
	if (Array.isArray(schema)) return schema.map(clean);
	if (!schema || typeof schema !== "object") return schema;
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
		if (key === "pattern" && typeof value === "string" && !compiles(value)) continue;
		if (key === "patternProperties" && value && typeof value === "object") {
			const kept = Object.fromEntries(
				Object.entries(value)
					.filter(([pattern]) => compiles(pattern))
					.map(([pattern, sub]) => [pattern, clean(sub)]),
			);
			if (Object.keys(kept).length > 0) out[key] = kept;
			continue;
		}
		out[key] = clean(value);
	}
	return out;
}

function compiles(pattern: string): boolean {
	try {
		new RegExp(pattern, "u");
		return true;
	} catch {
		return false;
	}
}

const toTools = (
	tools: {
		name: string;
		description?: string;
		inputSchema?: unknown;
		annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
		_meta?: Record<string, unknown>;
	}[],
): ServerTool[] =>
	tools.slice(0, TOOLS_MAX).map((tool) => {
		const app = mcpAppOf(tool);
		return {
			name: tool.name,
			description: (tool.description ?? "").slice(0, 1000),
			read: tool.annotations?.readOnlyHint === true,
			...(tool.annotations?.readOnlyHint !== true &&
			(tool.annotations?.destructiveHint === true || destroysByName(tool.name))
				? { destructive: true }
				: {}),
			inputSchema: cleanSchema(tool.inputSchema ?? { type: "object", properties: {} }),
			...(app ? { app } : {}),
		};
	});

export class McpServers {
	readonly #deps: McpServersDeps;

	constructor(deps: McpServersDeps) {
		this.#deps = deps;
	}

	#doc<T>(work: (sql: Sql) => Promise<T>): Promise<T> {
		return this.#deps.database.account(this.#deps.accountId, work);
	}

	#stored(): Promise<Record<string, ServerConfig>> {
		return this.#doc((sql) => readDoc(sql, this.#deps.accountId, DOC, () => ({})));
	}

	async config(id: string): Promise<ServerConfig | undefined> {
		return (await this.reader())(id);
	}

	async reader(): Promise<(id: string) => ServerConfig | undefined> {
		const all = await this.#stored();
		return (id) => {
			const stored = all[id];
			const builtin = this.#deps.builtin(id);
			if (builtin) return { ...stored, url: builtin.url, auth: builtin.auth };
			return stored;
		};
	}

	async #patch(id: string, patch: Partial<ServerConfig>): Promise<void> {
		const builtin = this.#deps.builtin(id);
		await this.#doc((sql) =>
			updateDoc(
				sql,
				this.#deps.accountId,
				DOC,
				() => ({}) as Record<string, ServerConfig>,
				(servers) => {
					const current = servers[id] ?? (builtin ? { url: builtin.url, auth: builtin.auth } : undefined);
					if (current) servers[id] = { ...current, ...patch };
				},
			),
		);
	}

	policy(): FetchPolicy {
		return { allowPrivate: this.#deps.allowPrivate, ...(this.#deps.transport ? { fetch: this.#deps.transport } : {}) };
	}

	checkUrl(raw: string): URL {
		let url: URL;
		try {
			url = new URL(raw);
		} catch {
			throw new Error("That is not a URL.");
		}
		if (url.protocol !== "https:" && !this.#deps.allowPrivate.includes(url.host))
			throw new Error("A remote MCP server is reached over https.");
		if (url.username || url.password) throw new Error("Put the sign-in in the fields below, not in the address.");
		return url;
	}

	async #secret(id: string): Promise<ServerSecret> {
		return secretOf(await this.#deps.credentials().read(`app:${id}`));
	}

	async #saveSecret(id: string, change: (secret: ServerSecret) => ServerSecret | undefined): Promise<void> {
		await this.#deps.credentials().modify(`app:${id}`, async (current) => {
			const next = change(secretOf(current));
			return next && ({ type: "api_key", key: JSON.stringify(next) } as Credential);
		});
	}

	async add(id: string, url: string, auth: ServerAuth, kind: ServerKind = "mcp"): Promise<void> {
		validateAuth(auth);
		if (kind !== "mcp" && auth.kind === "oauth") throw new Error("An API signs in with a token or a header.");
		const config: ServerConfig = {
			url,
			...(kind !== "mcp" ? { kind } : {}),
			auth: auth.kind,
			...(auth.kind === "header" ? { header: auth.header!.trim() } : {}),
			...(auth.kind === "oauth" && auth.clientId?.trim() ? { clientId: auth.clientId.trim() } : {}),
		};
		await this.#doc((sql) =>
			updateDoc(
				sql,
				this.#deps.accountId,
				DOC,
				() => ({}) as Record<string, ServerConfig>,
				(servers) => {
					servers[id] = config;
				},
			),
		);
		const secret: ServerSecret = {
			...(auth.kind === "token" || auth.kind === "header" ? { token: auth.token!.trim() } : {}),
			...(auth.kind === "oauth" && auth.clientSecret?.trim() ? { clientSecret: auth.clientSecret.trim() } : {}),
		};
		if (Object.keys(secret).length > 0) await this.#saveSecret(id, () => secret);
	}

	async addWorking(id: string, url: string, auth: ServerAuth, kind: ServerKind): Promise<void> {
		try {
			await this.add(id, url, auth, kind);
			if (auth.kind === "oauth") return;
			const health = await this.check(id);
			if (health.status !== "ok") throw new Error(health.error ?? "The server did not answer.");
		} catch (error) {
			await patiently(() => this.remove(id)).catch((left: unknown) =>
				console.error(`app ${id}: it was not removed again`, left),
			);
			throw error;
		}
	}

	async remove(id: string): Promise<void> {
		await this.#doc((sql) =>
			updateDoc(
				sql,
				this.#deps.accountId,
				DOC,
				() => ({}) as Record<string, ServerConfig>,
				(servers) => {
					delete servers[id];
				},
			),
		);
		await this.#deps.credentials().delete(`app:${id}`);
	}

	async signOut(id: string): Promise<{ ended: Promise<SignInEnd> }> {
		const config = await this.config(id);
		await this.#doc((sql) =>
			updateDoc(
				sql,
				this.#deps.accountId,
				PENDING,
				() => ({}) as Record<string, { id: string; at: number }>,
				(pending) => {
					for (const [key, value] of Object.entries(pending)) if (value.id === id) delete pending[key];
				},
			),
		);
		const taken = await this.#takeSecret(id, ({ clientSecret }) => (config && clientSecret ? { clientSecret } : {}));
		const ended = this.#endTaken(id, taken, config);
		if (!config || !taken?.clientSecret) await this.#deps.credentials().delete(`app:${id}`);
		await this.#patch(id, { health: undefined, tools: undefined });
		return { ended };
	}

	async signOutAll(): Promise<void> {
		const stored = (await this.#deps.credentials().list()).filter(({ providerId }) => providerId.startsWith("app:"));
		const ending: Promise<SignInEnd>[] = [];
		const configOf = await this.reader();
		await eachOf(stored, async ({ providerId }) => {
			const id = providerId.slice("app:".length);
			const config = configOf(id);
			const taken = await this.#takeSecret(id, () => ({}));
			ending.push(this.#endTaken(id, taken, config));
			await this.#deps.credentials().delete(providerId);
		}).finally(() => Promise.all(ending));
	}

	#noteKept(id: string, config: ServerConfig | undefined, end: SignInEnd): void {
		if (end === "kept")
			console.warn(
				`account ${this.#deps.accountId}: the service of app ${id}${config ? ` (${new URL(config.url).host})` : ""} may still list HeyGofer as allowed`,
			);
	}

	async #endTaken(id: string, taken: ServerSecret | undefined, config: ServerConfig | undefined): Promise<SignInEnd> {
		const unread = config?.auth === "oauth" ? "kept" : "none";
		const end = taken ? await this.#endSignIn(taken.oauth, config, taken.clientSecret) : unread;
		this.#noteKept(id, config, end);
		return end;
	}

	async #takeSecret(id: string, leave: (secret: ServerSecret) => ServerSecret): Promise<ServerSecret | undefined> {
		let taken: ServerSecret = {};
		try {
			await this.#saveSecret(id, (current) => {
				taken = current;
				const left = leave(current);
				return Object.keys({ ...current, ...left }).length ? left : undefined;
			});
			return taken;
		} catch (error) {
			if (!(error instanceof Unreadable)) throw error;
			console.error(`app ${id}: its stored sign-in could not be read`, error);
			await this.#deps.credentials().delete(`app:${id}`);
			const left = leave({});
			if (Object.keys(left).length) await this.#saveSecret(id, () => left);
			return undefined;
		}
	}

	async #endUnstored(
		id: string,
		config: ServerConfig,
		clientSecret: string | undefined,
		given: McpOAuthState,
		stored: McpOAuthState | undefined,
	): Promise<void> {
		const shared = sharedTokens(given, stored);
		if (shared === "all") return;
		this.#noteKept(id, config, shared === "one" ? "kept" : await this.#endSignIn(given, config, clientSecret));
	}

	#endSignIn(
		oauth: McpOAuthState | undefined,
		config: ServerConfig | undefined,
		clientSecret: string | undefined,
	): Promise<SignInEnd> {
		const own = config?.clientId
			? { id: config.clientId, ...(clientSecret ? { secret: clientSecret } : {}) }
			: undefined;
		return endSignIn(oauth, own, this.policy());
	}

	async setToken(id: string, token: string): Promise<void> {
		await this.#saveSecret(id, (secret) => ({ ...secret, token: sendable(token) }));
	}

	async setClient(id: string, client: { id: string; secret?: string }): Promise<void> {
		const clientId = client.id.trim();
		const clientSecret = clientId && client.secret?.trim();
		const config = await this.config(id);
		const taken = await this.#takeSecret(id, () => (clientSecret ? { clientSecret } : {}));
		await this.#patch(id, { clientId: clientId || undefined });
		const ended = this.#endTaken(id, taken, config);
		if (clientId === config?.clientId) await ended;
	}

	#oauth(
		id: string,
		config: ServerConfig,
		secret: ServerSecret,
		options: Pick<McpOAuthProviderOptions, "store"> & Partial<Pick<McpOAuthProviderOptions, "onRedirect">>,
	): RotationSafeProvider {
		return new RotationSafeProvider({
			serverUrl: config.url,
			redirectUrl: this.#deps.redirectUrl,
			clientMetadata: { client_name: "HeyGofer", client_uri: new URL(this.#deps.redirectUrl).origin },
			...(config.clientId
				? { clientId: config.clientId, ...(secret.clientSecret ? { clientSecret: secret.clientSecret } : {}) }
				: {}),
			onRedirect: () => {},
			...options,
		});
	}

	async #storeRenewed(
		id: string,
		config: ServerConfig,
		began: ServerSecret,
		state: McpOAuthState,
		signIn = began.signIn,
	): Promise<boolean> {
		let replacedBy: ServerSecret | undefined;
		await this.#saveSecret(id, (current) => {
			replacedBy = sameSignIn(current, began) ? undefined : current;
			return replacedBy ? undefined : { ...current, oauth: state, signIn };
		});
		if (!replacedBy) return true;
		if (state.tokens)
			await this.#endUnstored(id, config, began.clientSecret, { ...began.oauth, ...state }, replacedBy.oauth);
		return false;
	}

	#renewal(id: string, config: ServerConfig, secret: ServerSecret): SharedRenewal {
		const key = [
			this.#deps.accountId,
			id,
			config.url,
			config.clientId ?? "",
			secret.clientSecret ?? "",
			secret.signIn ?? "",
		].join("\n");
		return sharedRenewal(key, {
			provider: (store) => this.#oauth(id, config, secret, { store }),
			store: {
				load: async () => {
					const kept = await this.#secret(id);
					return sameSignIn(kept, secret) ? kept.oauth : undefined;
				},
				save: async (state) => void (await this.#storeRenewed(id, config, secret, state)),
			},
		});
	}

	async #connection(
		id: string,
		config: ServerConfig,
		timeoutMs?: number,
	): Promise<McpConnection & { authProvider?: ConnectionSignIn }> {
		const secret = await this.#secret(id);
		const base = { url: config.url, ...(timeoutMs ? { timeoutMs } : {}) };
		if (config.auth === "token") {
			if (!secret.token) throw new SignInNeeded();
			return { ...base, token: sendable(secret.token) };
		}
		if (config.auth === "header") {
			if (!secret.token || !config.header) throw new SignInNeeded();
			return { ...base, headers: { [config.header]: sendable(secret.token) } };
		}
		if (config.auth === "oauth") {
			if (!secret.oauth?.tokens) throw new SignInNeeded();
			return { ...base, authProvider: this.#renewal(id, config, secret).connection() };
		}
		return base;
	}

	async #connected<T>(
		id: string,
		config: ServerConfig,
		timeoutMs: number,
		work: (client: McpClient) => Promise<T>,
	): Promise<T> {
		const connection = await this.#connection(id, config, timeoutMs);
		try {
			const client = await connectMcp(connection, this.policy());
			try {
				return await work(client);
			} finally {
				await client.close().catch(() => {});
			}
		} catch (error) {
			throw connection.authProvider?.storageFailureBehind(error) ?? error;
		}
	}

	async #stillSignedIn(id: string): Promise<void> {
		if ((await this.#secret(id)).signIn === undefined) throw new Error(ENDED_MEANWHILE);
	}

	async startSignIn(id: string): Promise<string | undefined> {
		const config = await this.config(id);
		if (!config) throw new Error(`no server ${id}`);
		let redirect: URL | undefined;
		const secret = await this.#secret(id);
		let known = secret.oauth;
		const provider: RotationSafeProvider = this.#oauth(id, config, secret, {
			store: {
				load: async () => (await this.#secret(id)).oauth,
				save: async (state) => {
					known = { ...known, ...state };
					if (!provider.storingTokens)
						return this.#saveSecret(id, (current) => ({
							...current,
							oauth: provider.droppingTokens ? state : withStoredTokens(state, current),
						}));
					const signIn = secret.signIn ?? crypto.randomUUID();
					const began = { ...secret, oauth: known };
					if (!(await this.#storeRenewed(id, config, began, state, signIn))) await this.#stillSignedIn(id);
				},
			},
			onRedirect: (url) => {
				redirect = url;
			},
		});
		const result = await authorizeMcp(provider, {
			serverUrl: config.url,
			fetch: guardedFetcher(this.policy()),
		}).catch((error: unknown) => {
			if (fromDatabase(error) || this.#deps.builtin(id)) throw error;
			const said = describeFailure(error, `app ${id}: its sign-in`);
			throw new Error(said, failedOnOurSide(error) ? {} : { cause: error });
		});
		if (result === "AUTHORIZED" || !redirect) return undefined;
		const state = redirect.searchParams.get("state");
		if (!state) throw new Error("The server's sign-in page has no state; it cannot be completed safely.");
		const now = Date.now();
		await this.#doc((sql) =>
			updateDoc(
				sql,
				this.#deps.accountId,
				PENDING,
				() => ({}) as Record<string, { id: string; at: number }>,
				(pending) => {
					for (const [key, value] of Object.entries(pending)) if (now - value.at > PENDING_TTL_MS) delete pending[key];
					pending[state] = { id, at: now };
				},
			),
		);
		return redirect.href;
	}

	async finishSignIn(state: string, code: string, iss?: string): Promise<string> {
		let pending: { id: string; at: number } | undefined;
		await this.#doc((sql) =>
			updateDoc(
				sql,
				this.#deps.accountId,
				PENDING,
				() => ({}) as Record<string, { id: string; at: number }>,
				(all) => {
					pending = all[state];
					delete all[state];
				},
			),
		);
		if (!pending || Date.now() - pending.at > PENDING_TTL_MS)
			throw new Error("This sign-in has expired. Start it again.");
		const config = await this.config(pending.id);
		if (!config) throw new Error("The server was removed.");
		const { id } = pending;
		const secret = await this.#secret(id);
		if (!awaitsSignIn(secret, state)) throw new Error(ENDED_MEANWHILE);
		const signIn = crypto.randomUUID();
		let saved: McpOAuthState | undefined;
		const provider: RotationSafeProvider = this.#oauth(id, config, secret, {
			store: {
				load: async () => (await this.#secret(id)).oauth,
				save: async (next) => {
					saved = { ...saved, ...next };
					let ended = false;
					await this.#saveSecret(id, (current) => {
						ended = !awaitsSignIn(current, state);
						if (ended) return undefined;
						if (provider.storingTokens)
							return { ...current, oauth: { ...next, oauthState: undefined }, signIn, finished: state };
						return { ...current, oauth: provider.droppingTokens ? next : withStoredTokens(next, current) };
					});
					if (ended && provider.storingTokens) throw new Error(ENDED_MEANWHILE);
				},
			},
		});
		const issued = (): McpOAuthState | undefined =>
			provider.issued && { serverUrl: config.url, ...secret.oauth, ...saved, tokens: provider.issued };
		const endAll = async (states: readonly (McpOAuthState | undefined)[]) => {
			const known: Partial<McpOAuthState> = Object.assign({}, secret.oauth, saved, ...states);
			const byTokens = new Map(
				states.flatMap((state) =>
					state?.tokens ? [[JSON.stringify([state.tokens.access_token, state.tokens.refresh_token]), state]] : [],
				),
			);
			await Promise.all(
				[...byTokens.values()].map(async (state) =>
					this.#noteKept(id, config, await this.#endSignIn({ ...known, ...state }, config, secret.clientSecret)),
				),
			);
		};
		const removeAll = async () => {
			const stored = await this.#takeSecret(id, () => ({})).catch(() => undefined);
			await endAll([secret.oauth, stored?.oauth, issued()]);
			await this.#deps.credentials().delete(`app:${id}`);
		};
		const accountDeleted = () =>
			this.#deps.database.system("server sign-in: account deleted?", (sql) => isDeleted(sql, this.#deps.accountId));
		try {
			await authorizeMcp(provider, {
				serverUrl: config.url,
				authorizationCode: code,
				...(iss ? { iss } : {}),
				fetch: guardedFetcher(this.policy()),
			});
		} catch (error) {
			const given = issued();
			if (!given) throw (await this.#secret(id).catch(() => secret)).oauth ? error : new Error(ENDED_MEANWHILE);
			if (await accountDeleted().catch(() => false)) {
				await removeAll().catch((left: unknown) => console.error(`app ${id}: its sign-in was not removed`, left));
				throw error;
			}
			const stored = await this.#secret(id).catch(() => secret);
			await this.#endUnstored(id, config, secret.clientSecret, given, stored.oauth);
			throw error;
		}
		if (await accountDeleted()) {
			await removeAll();
			throw new Error("This account was deleted, so nothing was connected.");
		}
		return id;
	}

	async checkSignedIn(id: string): Promise<ServerHealth> {
		const health = await this.check(id);
		await this.#stillSignedIn(id);
		return health;
	}

	async check(id: string): Promise<ServerHealth> {
		const config = await this.config(id);
		if (!config) throw new Error(`no server ${id}`);
		let health: ServerHealth;
		let tools: ServerTool[] | undefined;
		let base: string | undefined;
		let signIn: string | undefined;
		try {
			signIn = await this.#signInOf(id, config);
			if (config.kind === "graphql") {
				tools = await this.#graphqlTools(config.url, await this.#headers(id, config));
				health = { status: "ok", checkedAt: Date.now(), toolCount: tools.length };
				await this.#patch(id, { health, tools });
				return health;
			}
			if (config.kind === "openapi") {
				({ base, tools } = await this.#openApi(config.url, await this.#headers(id, config)));
				health = { status: "ok", checkedAt: Date.now(), toolCount: tools.length };
				await this.#patch(id, { health, tools, base });
				return health;
			}
			tools = toTools(await this.#connected(id, config, CHECK_TIMEOUT_MS, (client) => client.listTools()));
			health = { status: "ok", checkedAt: Date.now(), toolCount: tools.length };
		} catch (error) {
			if (fromDatabase(error)) throw error;
			const signin = refusedSignIn(error);
			const said = describeFailure(error, `app ${id}: its check`);
			health = { status: signin ? "signin" : "error", checkedAt: Date.now(), error: said };
		}
		const now = await this.#signInOf(id, config).catch((error: unknown) => {
			if (error instanceof Unreadable) return signIn;
			throw error;
		});
		if (now !== signIn) return (await this.config(id))?.health ?? health;
		await this.#patch(id, { health, ...(tools ? { tools } : {}) });
		return health;
	}

	async test(
		rawUrl: string,
		auth: ServerAuth,
		kind: ServerKind = "mcp",
	): Promise<{ ok: boolean; tools: string[]; needsSignIn?: boolean; error?: string }> {
		try {
			const url = this.checkUrl(rawUrl).href;
			validateAuth(auth);
			if (kind !== "mcp") {
				if (auth.kind === "oauth") throw new Error("An API signs in with a token or a header.");
				const headers = auth.kind === "none" ? {} : authHeaders(auth.kind, auth.header, auth.token!.trim());
				const tools =
					kind === "graphql" ? await this.#graphqlTools(url, headers) : (await this.#openApi(url, headers)).tools;
				return { ok: true, tools: tools.map((tool) => tool.name) };
			}
			if (auth.kind === "oauth") {
				await discoverOAuthServerInfo(url, { fetch: guardedFetcher(this.policy()) });
				return { ok: true, tools: [], needsSignIn: true };
			}
			const connection: McpConnection = {
				url,
				timeoutMs: CHECK_TIMEOUT_MS,
				...(auth.kind === "token" ? { token: auth.token!.trim() } : {}),
				...(auth.kind === "header" ? { headers: { [auth.header!.trim()]: auth.token!.trim() } } : {}),
			};
			const client = await connectMcp(connection, this.policy());
			try {
				return { ok: true, tools: (await client.listTools()).slice(0, TOOLS_MAX).map((tool) => tool.name) };
			} finally {
				await client.close().catch(() => {});
			}
		} catch (error) {
			if (refusedSignIn(error))
				return {
					ok: false,
					tools: [],
					needsSignIn: true,
					error:
						auth.kind === "none"
							? "This server needs a sign-in. Choose how to sign in below."
							: "The server refused that sign-in.",
				};
			return { ok: false, tools: [], error: describeFailure(error) };
		}
	}

	async call(
		id: string,
		tool: string,
		args: Record<string, unknown>,
	): Promise<{ text: string; isError: boolean; result?: CallToolResult; panel?: { html: string } }> {
		const config = await this.config(id);
		if (!config) throw new Error(`no server ${id}`);
		let signIn: string | undefined;
		let answered: Awaited<ReturnType<McpServers["call"]>>;
		try {
			signIn = await this.#signInOf(id, config);
			answered = await this.#callOnce(id, config, tool, args);
		} catch (error) {
			if (fromDatabase(error)) throw error;
			const signin = refusedSignIn(error);
			const said = describeFailure(error, `app ${id}: ${JSON.stringify(tool)}`);
			const failures = signin ? 0 : (config.health?.failures ?? 0) + 1;
			const down = signin || failures >= UNREACHABLE_AFTER;
			await this.#noteHealth(id, async () => {
				if (signin && (await this.#signInOf(id, config)) !== signIn) return undefined;
				return {
					...(config.health ?? { status: "ok" as const }),
					...(down ? { status: signin ? ("signin" as const) : ("error" as const), error: said } : {}),
					checkedAt: Date.now(),
					failures,
				};
			});
			throw error;
		}
		await this.#noteHealth(id, async () => {
			if (config.health && config.health.status !== "ok")
				return {
					status: "ok",
					checkedAt: Date.now(),
					...(config.health.toolCount !== undefined ? { toolCount: config.health.toolCount } : {}),
				};
			return config.health?.failures ? { ...config.health, failures: 0 } : undefined;
		});
		return answered;
	}

	async #noteHealth(id: string, next: () => Promise<ServerHealth | undefined>): Promise<void> {
		try {
			const health = await next();
			if (health) await this.#patch(id, { health });
		} catch (error) {
			console.error(`app ${id}: its health was not stored`, error);
		}
	}

	#signInOf = async (id: string, config: ServerConfig): Promise<string | undefined> =>
		config.auth === "oauth" ? (await this.#secret(id)).signIn : undefined;

	async #callOnce(
		id: string,
		config: ServerConfig,
		tool: string,
		args: Record<string, unknown>,
	): Promise<{ text: string; isError: boolean; result?: CallToolResult; panel?: { html: string } }> {
		if (config.kind === "openapi") return this.#callOpenApi(id, config, tool, args);
		if (config.kind === "graphql") return this.#callGraphql(id, config, tool, args);
		return this.#connected(id, config, CALL_TIMEOUT_MS, async (client) => {
			const result = await client.callTool(tool, args);
			const parts = (result.content ?? []).map((block) =>
				block?.type === "text" ? block.text : JSON.stringify(block, withoutFiles),
			);
			const structured =
				result.structuredContent && parts.length === 0 ? [JSON.stringify(result.structuredContent)] : [];
			const text = [...parts, ...structured].join("\n") || "(no content)";
			const app = config.tools?.find((candidate) => candidate.name === tool)?.app;
			const html = app ? await this.#panelHtml(client, app.resourceUri) : undefined;
			return { text, isError: result.isError === true, ...(html !== undefined ? { result, panel: { html } } : {}) };
		});
	}

	async #headers(id: string, config: ServerConfig): Promise<Record<string, string>> {
		if (config.auth === "none") return {};
		const secret = await this.#secret(id);
		if (!secret.token) throw new SignInNeeded();
		return authHeaders(config.auth, config.header, sendable(secret.token));
	}

	async #openApi(url: string, headers: Record<string, string>): Promise<{ base: string; tools: ServerTool[] }> {
		const response = await guardedFetch(
			url,
			{
				// A document may be served as YAML: a server that matches strictly refuses a JSON-only request with 406.
				headers: { accept: "application/json, application/yaml, text/yaml;q=0.9, */*;q=0.8", ...headers },
				signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
			},
			{ ...this.policy(), sameOrigin: true },
		);
		if (response.status === 401 || response.status === 403) throw new SignInNeeded();
		if (!response.ok) throw new Error(`The OpenAPI document answered ${response.status}.`);
		const { text, tooLong } = await bodyOf(response);
		if (tooLong) throw new Error("The OpenAPI document is larger than 5 MB.");
		const document = readDocument(text, this.#deps.readYaml);
		const imported = importOpenApi(document, url);
		if (new URL(imported.base).origin !== new URL(url).origin && Object.keys(headers).length > 0)
			throw new Error("The API is on another site than its document, so the sign-in would go elsewhere.");
		this.checkUrl(imported.base);
		return {
			base: imported.base,
			tools: imported.tools.map((tool) => ({ ...tool, inputSchema: cleanSchema(tool.inputSchema) })),
		};
	}

	async #graphql(url: string, headers: Record<string, string>, body: unknown, timeoutMs: number): Promise<unknown> {
		const response = await guardedFetch(
			url,
			{
				method: "POST",
				headers: { accept: "application/json", "content-type": "application/json", ...headers },
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(timeoutMs),
			},
			{ ...this.policy(), sameOrigin: true },
		);
		if (response.status === 401 || response.status === 403) throw new SignInNeeded();
		const { text, tooLong } = await bodyOf(response);
		if (tooLong) throw new Error("The GraphQL answer is larger than 5 MB.");
		try {
			return JSON.parse(text);
		} catch {
			throw new Error(`The GraphQL server answered ${response.status} without JSON.`);
		}
	}

	async #graphqlTools(url: string, headers: Record<string, string>): Promise<ServerTool[]> {
		const ask = (levels: number) => this.#graphql(url, headers, { query: introspection(levels) }, CHECK_TIMEOUT_MS);
		let answer = await ask(3);
		if (!(answer as { data?: { __schema?: unknown } })?.data?.__schema) answer = await ask(2);
		const tools = importGraphql(answer);
		return tools.map((tool) => ({ ...tool, inputSchema: cleanSchema(tool.inputSchema) }));
	}

	async #callGraphql(
		id: string,
		config: ServerConfig,
		tool: string,
		args: Record<string, unknown>,
	): Promise<{ text: string; isError: boolean }> {
		const document = config.tools?.find((candidate) => candidate.name === tool)?.graphql;
		if (!document) throw new Error(`${tool} is not one of this API's fields.`);
		const answer = (await this.#graphql(
			config.url,
			await this.#headers(id, config),
			{ query: document, variables: args },
			CALL_TIMEOUT_MS,
		)) as { data?: unknown; errors?: ({ message?: string } | null)[] };
		const errors = Array.isArray(answer.errors)
			? answer.errors.map((error) => error?.message ?? "error").join("; ")
			: "";
		const text = (errors ? `Errors: ${errors}\n` : "") + (answer.data === undefined ? "" : JSON.stringify(answer.data));
		return { text: text || "(no content)", isError: errors !== "" && answer.data == null };
	}

	async #callOpenApi(
		id: string,
		config: ServerConfig,
		tool: string,
		args: Record<string, unknown>,
	): Promise<{ text: string; isError: boolean }> {
		const op = config.tools?.find((candidate) => candidate.name === tool)?.op;
		if (!op || !config.base) throw new Error(`${tool} is not one of this API's operations.`);
		const request = openApiRequest(config.base, op, args);
		const response = await guardedFetch(
			request.url,
			{
				method: request.method,
				headers: {
					accept: "application/json",
					...(request.body !== undefined ? { "content-type": "application/json" } : {}),
					...(await this.#headers(id, config)),
				},
				...(request.body !== undefined ? { body: request.body } : {}),
				signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
			},
			{ ...this.policy(), sameOrigin: true },
		);
		const text = (await bodyOf(response)).text || "(no content)";
		return { text: response.ok ? text : `HTTP ${response.status}: ${text}`, isError: !response.ok };
	}

	async #panelHtml(client: McpClient, uri: string): Promise<string | undefined> {
		try {
			const read = await client.readResource(uri);
			const content = read.contents.find((item) => item.uri === uri) ?? read.contents[0];
			if (!content || !("text" in content) || !content.mimeType?.startsWith("text/html")) return undefined;
			return content.text.length <= PANEL_HTML_MAX ? content.text : undefined;
		} catch (error) {
			console.error("MCP app resource", error);
			return undefined;
		}
	}
}
