import type { CatalogEntry, InboxItem, ServerAuth, SecurityEvent } from "@heygofer/protocol";
import type { CredentialStore } from "@knightcode/ai";
import type { Database, IntegrationKeyField, IntegrationProvider, ObjectStorage, Sql } from "@heygofer/ports";
import { markOnboarding } from "../account/account.ts";
import { recordSecurityEvent } from "../account/audit.ts";
import { readDoc, updateDoc } from "../account/docs.ts";
import {
	appKey,
	appSkills,
	type CatalogSource,
	CURATED,
	curatedEntries,
	featuredFirst,
	mergeCatalog,
	sourceOf,
} from "./catalog.ts";
import { type FetchPolicy, guardedFetch } from "../web/guarded-fetch.ts";
import { REGISTRY_QUERY, type RegistryServer, registrySearchUrl, registryServers } from "./registry.ts";
import { capped, panelKey, panelResource } from "./mcp-apps.ts";
import { outcomeUnknown } from "./app-tools.ts";
import { SignInNeeded } from "./mcp-failures.ts";
import { McpServers, type ServerKind, type ServerTool } from "./mcp-servers.ts";
import { DEFAULT_PERMISSIONS, permissionFor } from "./permissions.ts";
import { cachedAppEvents, latestIntegrationAccounts, syncAccountAppTriggers } from "./app-triggers.ts";
import { CATALOG_CACHE, integrationEntries, readGlobal } from "./catalog-cache.ts";
import { addAppSkills, addPluginParts, HELPER_PRESETS, type HelperPreset } from "./plugin-parts.ts";
import { pluginEntries, pluginParts } from "./plugin-index.ts";
import { SkillLibrary } from "../skills/library.ts";
import { giveAppToBots } from "../bots/bots.ts";
import { type AppSignIn, newAppSignIn } from "./app-sign-in.ts";
import { CONNECTIONS, MAIN_LABEL, NoticeWork } from "./sign-in-notices.ts";

export interface Connection {
	status: "connected" | "reconnect";
	connectedAt: number;
	usageNote?: string;
	permissions?: CatalogEntry["permissions"];
}

export interface ConnectorsConfig {
	database: Database;
	storage: ObjectStorage;
	integration?: IntegrationProvider;
	appOrigin: string;
	allowPrivate: readonly string[];
	transport?: FetchPolicy["fetch"];
	readYaml(text: string): unknown;
	retryRevokes?(accountId: string): Promise<void>;
	retryAppTriggers?(accountId: string): Promise<void>;
	onConnected?(accountId: string, appId: string): void;
	onInbox?(accountId: string, item: InboxItem): Promise<void>;
}

const APP_ACCOUNTS_MAX = 5;
const ENDED_STATES = new Set(["EXPIRED", "FAILED", "INACTIVE"]);

export interface AppAccount {
	id: string;
	label: string;
	main: boolean;
	status: "connected" | "pending" | "reconnect";
}
const CUSTOM = "custom-servers";
const CUSTOM_MAX = 50;
const SIGN_IN_CHECKS = 3;
const APPROVAL_HOLD_MS = 2_000;

const extraStatus = (row: Pick<AppAccount, "status"> & { approved: boolean; open: boolean }): AppAccount["status"] =>
	row.approved || (row.status === "pending" && row.open) ? row.status : "reconnect";

const mainAccount = <Row extends { extra: boolean; approved: boolean }>(rows: readonly Row[]): Row | undefined =>
	rows.findLast((row) => !row.extra && row.approved) ?? rows.findLast((row) => !row.extra);

const notRevoked = (error: unknown) => console.error("revoke superseded", error);

export class AccountConnectors {
	readonly #config: ConnectorsConfig;
	readonly #accountId: string;
	readonly #credentials: () => CredentialStore;
	#servers?: McpServers;

	constructor(config: ConnectorsConfig, accountId: string, credentials: () => CredentialStore) {
		this.#config = config;
		this.#accountId = accountId;
		this.#credentials = credentials;
	}

	#scope<T>(work: (sql: Sql) => Promise<T>): Promise<T> {
		return this.#config.database.account(this.#accountId, work);
	}

	get #callbackUrl(): string {
		return `${this.#config.appOrigin}/api/mcp/callback`;
	}

	servers(): McpServers {
		this.#servers ??= new McpServers({
			database: this.#config.database,
			accountId: this.#accountId,
			credentials: this.#credentials,
			redirectUrl: this.#callbackUrl,
			allowPrivate: [...this.#config.allowPrivate],
			builtin: (id) => {
				const server = CURATED.find((curated) => curated.id === id);
				return server
					? { url: server.url, auth: server.auth === "oauth" ? "oauth" : server.auth === "api_key" ? "token" : "none" }
					: undefined;
			},
			...(this.#config.transport ? { transport: this.#config.transport } : {}),
			readYaml: this.#config.readYaml,
			signInSeen: async (sql, id, works) => {
				const notices = new NoticeWork(sql, this.#accountId);
				await (works ? notices.close(id) : notices.serverRefused(id, () => this.#appName(id, sql)));
				return () => this.#tell(notices);
			},
		});
		return this.#servers;
	}

	#tell({ changed }: NoticeWork): void {
		for (const item of changed)
			void this.#config
				.onInbox?.(this.#accountId, item)
				.catch((error: unknown) => console.error("app sign-in: an open Inbox was not refreshed", error));
	}

	async #noticing<T>(work: (sql: Sql, notices: NoticeWork) => Promise<T>): Promise<T> {
		const { done, notices } = await this.#scope(async (sql) => {
			const notices = new NoticeWork(sql, this.#accountId);
			return { done: await work(sql, notices), notices };
		});
		this.#tell(notices);
		return done;
	}

	connections(): Promise<Record<string, Connection>> {
		return this.#scope((sql) => readDoc(sql, this.#accountId, CONNECTIONS, () => ({}) as Record<string, Connection>));
	}

	async #log(kind: SecurityEvent["kind"], text: string): Promise<void> {
		await this.#scope((sql) => recordSecurityEvent(sql, this.#accountId, { kind, text })).catch((error: unknown) =>
			console.error("security log", error),
		);
	}

	async #sources(): Promise<CatalogSource[]> {
		const plugins = await this.#scope((sql) => pluginEntries(sql)).catch(() => [] as CatalogEntry[]);
		return [
			{ kind: "curated", entries: curatedEntries() },
			{ kind: "plugins", entries: plugins },
			{ kind: "composio", entries: await integrationEntries(this.#config) },
		];
	}

	async catalog(
		filter: { q?: string; category?: CatalogEntry["category"]; ids?: readonly string[] } = {},
		signal?: AbortSignal,
	): Promise<CatalogEntry[]> {
		const custom = await this.#scope((sql) => readDoc(sql, this.#accountId, CUSTOM, () => [] as CatalogEntry[]));
		const only = filter.ids && new Set(filter.ids.map(appKey));
		const sources = (await this.#sources()).map((source) =>
			only ? { ...source, entries: source.entries.filter((entry) => only.has(appKey(entry.id))) } : source,
		);
		const sourced = mergeCatalog(sources).map((entry) =>
			entry.skills.length > 0 ? entry : { ...entry, skills: appSkills(entry.id) },
		);
		const known = new Set(sourced.map((entry) => entry.id));
		const merged = featuredFirst([...sourced, ...custom.filter((entry) => !known.has(entry.id))]);
		let connections = await this.connections();
		const provider = this.#config.integration;
		if (provider && Object.values(connections).some((connection) => connection.status === "reconnect")) {
			for (const row of await this.#scope((sql) => latestIntegrationAccounts(sql))) {
				if (connections[row.app_id]?.status !== "reconnect" || !row.approved) continue;
				if ((await provider.connectionStatus(row.connected_account_id, signal).catch(() => "")) !== "ACTIVE") continue;
				const promoted = await this.#noticing(async (sql, notices) => {
					const { rowCount } = await sql.query(
						"SELECT 1 FROM integration_accounts WHERE connected_account_id = $1 AND approved FOR SHARE",
						[row.connected_account_id],
					);
					if (!rowCount) return false;
					await updateDoc(
						sql,
						this.#accountId,
						CONNECTIONS,
						() => ({}) as Record<string, Connection>,
						(current) => {
							if (current[row.app_id]) current[row.app_id] = { ...current[row.app_id]!, status: "connected" };
						},
					);
					await markOnboarding(sql, this.#accountId, "app");
					await giveAppToBots(sql, this.#accountId, row.app_id);
					await notices.close(row.app_id);
					return true;
				});
				if (!promoted) continue;
				void this.syncAppTriggers();
				void this.#revokeSuperseded(row.app_id, row.connected_account_id).catch(notRevoked);
				this.#config.onConnected?.(this.#accountId, row.app_id);
			}
			connections = await this.connections();
		}
		const needle = filter.q?.toLowerCase();
		const ownIds = new Set(custom.map((entry) => entry.id));
		const accountsOf = await this.#scope(async (sql) => {
			const { rows } = await sql.query<{
				id: string;
				app_id: string;
				extra: boolean;
				label: string | null;
				status: AppAccount["status"];
				approved: boolean;
				open: boolean;
			}>(
				"SELECT connected_account_id AS id, app_id, extra, label, status, approved, COALESCE(state_until > now(), false) AS open FROM integration_accounts ORDER BY seq",
			);
			const byApp = new Map<string, typeof rows>();
			for (const row of rows) byApp.set(row.app_id, [...(byApp.get(row.app_id) ?? []), row]);
			return (appId: string, connected: boolean): AppAccount[] | undefined => {
				const held = byApp.get(appId) ?? [];
				const main = mainAccount(held);
				const extras = held.filter((row) => row.extra);
				if (!main || (extras.length === 0 && !main.label)) return undefined;
				return [
					{ id: main.id, label: main.label ?? MAIN_LABEL, main: true, status: connected ? "connected" : "reconnect" },
					...extras.map((row) => ({
						id: row.id,
						label: row.label ?? "Another account",
						main: false,
						status: extraStatus(row),
					})),
				];
			};
		});
		const serverOf = await this.servers().reader();
		return merged
			.filter(
				(entry) =>
					(filter.ids === undefined || filter.ids.includes(entry.id)) &&
					(filter.category === undefined || entry.category === filter.category) &&
					(!needle || `${entry.name} ${entry.maker} ${entry.description}`.toLowerCase().includes(needle)),
			)
			.map((entry) => {
				const server = serverOf(entry.id);
				const direct = server
					? {
							...(ownIds.has(entry.id) ? { custom: true, url: server.url } : {}),
							...(ownIds.has(entry.id) && server.auth === "oauth"
								? {
										signIn: {
											callbackUrl: this.#callbackUrl,
											...(server.clientId ? { clientId: server.clientId } : {}),
										},
									}
								: {}),
							...(server.health ? { health: server.health } : {}),
							...(server.tools
								? {
										tools: server.tools.map(({ name, description, read, destructive }) => ({
											name,
											description: description.slice(0, 200),
											read,
											...(destructive ? { destructive } : {}),
										})),
									}
								: {}),
						}
					: {};
				const connection = connections[entry.id];
				if (!connection) return { ...entry, ...direct };
				const { connectedAt, usageNote, permissions } = connection;
				const status =
					connection.status === "connected" && server?.health?.status === "signin" ? "reconnect" : connection.status;
				const accounts = accountsOf(entry.id, status === "connected");
				return {
					...entry,
					...direct,
					connection: { status, connectedAt },
					...(accounts ? { accounts } : {}),
					...(usageNote ? { usageNote } : {}),
					...(permissions ? { permissions } : {}),
				};
			});
	}

	async #entry(appId: string): Promise<CatalogEntry | undefined> {
		return (await this.catalog({ ids: [appId] }))[0];
	}

	async appKeyFields(appId: string): Promise<IntegrationKeyField[]> {
		const provider = this.#config.integration;
		if (!provider || sourceOf(await this.#sources(), appId) !== "composio") return [];
		return provider.keyFields(appId);
	}

	async connectApp(
		appId: string,
		options: {
			skills: boolean;
			apiKey?: string;
			keys?: Record<string, string>;
			client?: { id: string; secret?: string };
		},
	): Promise<{ entry: CatalogEntry; authorizeUrl?: string }> {
		const entry = await this.#entry(appId);
		if (!entry) throw new Error(`no app ${appId}`);
		if (options.client && !entry.signIn) throw new Error(`${entry.name} takes no client ID.`);
		const source = sourceOf(await this.#sources(), appId);
		const server = source === "composio" ? undefined : await this.servers().config(appId);
		if (server) {
			const connected = await this.#connectServer(appId, server.auth, options);
			await addAppSkills(this.#config, this.#accountId, connected.entry, options.skills);
			return connected;
		}
		let authorizeUrl: string | undefined;
		const provider = source === "composio" ? this.#config.integration : undefined;
		if (options.apiKey && !provider)
			await this.#credentials().modify(`app:${appId}`, async () => ({ type: "api_key", key: options.apiKey! }));
		if (provider) {
			const key = options.keys ?? options.apiKey;
			if (entry.auth === "api_key" && !key) throw new Error(`${entry.name} needs an API key.`);
			const signIn = await newAppSignIn(this.#config.appOrigin);
			const started: { connectionId: string; redirectUrl?: string } =
				entry.auth === "api_key"
					? await provider.connectWithKey(appId, this.#accountId, key!)
					: await provider.connect(appId, this.#accountId, signIn.callbackUrl);
			await this.#scope((sql) =>
				sql.query(
					"INSERT INTO integration_accounts (connected_account_id, account_id, app_id, approved, state_hash, state_until) VALUES ($1, $2, $3, $4, $5, now() + interval '1 hour') ON CONFLICT (connected_account_id) DO UPDATE SET app_id = excluded.app_id, approved = excluded.approved, state_hash = excluded.state_hash, state_until = excluded.state_until",
					[
						started.connectionId,
						this.#accountId,
						appId,
						!started.redirectUrl,
						started.redirectUrl ? signIn.stateHash : null,
					],
				),
			);
			authorizeUrl = started.redirectUrl;
		}
		await this.#noticing(async (sql, notices) => {
			await updateDoc(
				sql,
				this.#accountId,
				CONNECTIONS,
				() => ({}) as Record<string, Connection>,
				(connections) => {
					connections[appId] = {
						...connections[appId],
						status: authorizeUrl ? "reconnect" : "connected",
						connectedAt: Date.now(),
					};
				},
			);
			if (!authorizeUrl) await markOnboarding(sql, this.#accountId, "app");
			if (!authorizeUrl) await notices.close(appId);
		});
		if (!(source === "plugins" && options.skills && (await addPluginParts(this.#config, this.#accountId, appId))))
			await addAppSkills(this.#config, this.#accountId, entry, options.skills);
		return { entry: (await this.#entry(appId))!, ...(authorizeUrl ? { authorizeUrl } : {}) };
	}

	async #setConnection(appId: string, status: "connected" | "reconnect"): Promise<void> {
		const first = status === "connected" && (await this.connections())[appId]?.status !== "connected";
		if (first) await this.#log("app", `Connected ${await this.#appName(appId)}`);
		await this.#noticing(async (sql, notices) => {
			await updateDoc(
				sql,
				this.#accountId,
				CONNECTIONS,
				() => ({}) as Record<string, Connection>,
				(connections) => {
					connections[appId] = {
						...connections[appId],
						status,
						connectedAt: connections[appId]?.connectedAt ?? Date.now(),
					};
				},
			);
			if (status === "connected") await markOnboarding(sql, this.#accountId, "app");
			if (status === "connected") await notices.close(appId);
			if (first) await giveAppToBots(sql, this.#accountId, appId);
		});
		if (first) this.#config.onConnected?.(this.#accountId, appId);
	}

	async #appName(appId: string, within?: Sql): Promise<string> {
		const ownServers = (sql: Sql) => readDoc(sql, this.#accountId, CUSTOM, () => [] as CatalogEntry[]);
		const custom = await (within ? ownServers(within) : this.#scope(ownServers));
		return (
			CURATED.find((server) => server.id === appId)?.name ?? custom.find((entry) => entry.id === appId)?.name ?? appId
		);
	}

	async #connectServer(
		appId: string,
		auth: ServerAuth["kind"],
		options: { skills: boolean; apiKey?: string; client?: { id: string; secret?: string } },
	): Promise<{ entry: CatalogEntry; authorizeUrl?: string }> {
		const servers = this.servers();
		if (options.apiKey) await servers.setToken(appId, options.apiKey);
		if (options.client) {
			await servers.setClient(appId, options.client);
			if ((await this.connections())[appId]) await this.#setConnection(appId, "reconnect");
		}
		const authorizeUrl = auth === "oauth" ? await servers.startSignIn(appId) : undefined;
		if (authorizeUrl) await this.#setConnection(appId, "reconnect");
		else {
			const health = await servers.check(appId);
			if (health.status !== "ok") throw new Error(health.error ?? "The server did not answer.");
			await this.#setConnection(appId, "connected");
		}
		return { entry: (await this.#entry(appId))!, ...(authorizeUrl ? { authorizeUrl } : {}) };
	}

	async finishServerSignIn(state: string, code: string, iss?: string): Promise<string> {
		const appId = await this.servers().finishSignIn(state, code, iss);
		await this.servers().check(appId);
		await this.#setConnection(appId, "connected");
		return appId;
	}

	async searchRegistry(query: string): Promise<RegistryServer[]> {
		const words = query.trim();
		if (words.length < REGISTRY_QUERY.min || words.length > REGISTRY_QUERY.max)
			throw new Error(`Search with ${REGISTRY_QUERY.min} to ${REGISTRY_QUERY.max} characters.`);
		const response = await guardedFetch(
			registrySearchUrl(words),
			{ headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) },
			this.servers().policy(),
		);
		if (!response.ok) throw new Error(`The MCP registry answered ${response.status}.`);
		return registryServers(await response.json());
	}

	testServer(
		url: string,
		auth: ServerAuth,
		kind: ServerKind = "mcp",
	): Promise<{ ok: boolean; tools: string[]; needsSignIn?: boolean; error?: string }> {
		return this.servers().test(url, auth, kind);
	}

	async checkConnection(appId: string): Promise<CatalogEntry> {
		if (!(await this.servers().config(appId))) throw new Error("This app is checked by its provider.");
		await this.servers().check(appId);
		return (await this.#entry(appId))!;
	}

	async removeCustomServer(appId: string) {
		const custom = await this.#scope((sql) => readDoc(sql, this.#accountId, CUSTOM, () => [] as CatalogEntry[]));
		if (!custom.some((entry) => entry.id === appId)) throw new Error("Only your own servers can be removed.");
		await this.#log("app", `Removed your server ${await this.#appName(appId)}`);
		const signedOut = await this.disconnectApp(appId);
		await this.servers().remove(appId);
		await this.#scope((sql) =>
			updateDoc(
				sql,
				this.#accountId,
				CUSTOM,
				() => [] as CatalogEntry[],
				(list) => list.filter((entry) => entry.id !== appId),
			),
		);
		return signedOut;
	}

	async disconnectApp(appId: string) {
		if ((await this.connections())[appId]) await this.#log("app", `Disconnected ${await this.#appName(appId)}`);
		await this.#noticing(async (sql, notices) => {
			await updateDoc(
				sql,
				this.#accountId,
				CONNECTIONS,
				() => ({}) as Record<string, Connection>,
				(connections) => {
					delete connections[appId];
				},
			);
			await sql.query(
				"UPDATE integration_accounts SET approved = false, state_hash = NULL, state_until = NULL WHERE app_id = $1",
				[appId],
			);
			await notices.closeAll(appId);
		});
		await this.syncAppTriggers();
		const revoked = await this.revokeLeftovers();
		if (!revoked) await this.#config.retryRevokes?.(this.#accountId);
		const signedOut = await this.servers().signOut(appId);
		await this.#scope(async (sql) => {
			const plugin = await pluginParts(sql, appId);
			const library = new SkillLibrary(sql, this.#accountId);
			if (plugin?.parts.length)
				for (const skill of await library.list({ scope: "app" }))
					if (skill.appId === appId) await library.delete(skill.id);
			await updateDoc(
				sql,
				this.#accountId,
				HELPER_PRESETS,
				() => [] as HelperPreset[],
				(presets) => presets.filter((preset) => preset.appId !== appId),
			);
		});
		return signedOut;
	}

	async revokeLeftovers(): Promise<boolean> {
		const provider = this.#config.integration;
		if (!provider) return true;
		const connections = await this.connections();
		const held = await this.#scope((sql) =>
			sql.query<{ id: string; app_id: string; unused: boolean }>(
				"SELECT connected_account_id AS id, app_id, NOT approved AND COALESCE(state_until < now(), true) AS unused FROM integration_accounts",
			),
		);
		let clean = true;
		for (const { id, app_id, unused } of held.rows) {
			if (connections[app_id] && !unused) continue;
			if (await provider.deleteConnection(id).catch(() => false))
				await this.#scope((sql) => sql.query("DELETE FROM integration_accounts WHERE connected_account_id = $1", [id]));
			else clean = false;
		}
		return clean;
	}

	async #revokeSuperseded(appId: string, keep: string): Promise<void> {
		const provider = this.#config.integration;
		if (!provider) return;
		const older = await this.#scope((sql) =>
			sql.query<{ id: string }>(
				`UPDATE integration_accounts SET approved = false, state_hash = NULL, state_until = NULL WHERE app_id = $1 AND NOT extra AND connected_account_id <> $2
				   AND (seq < (SELECT seq FROM integration_accounts WHERE connected_account_id = $2 AND approved) OR (NOT approved AND COALESCE(state_until < now(), true)))
				 RETURNING connected_account_id AS id`,
				[appId, keep],
			),
		);
		for (const { id } of older.rows)
			if (await provider.deleteConnection(id).catch(() => false))
				await this.#scope((sql) => sql.query("DELETE FROM integration_accounts WHERE connected_account_id = $1", [id]));
			else await this.#config.retryRevokes?.(this.#accountId);
	}

	async finishAppSignIn(signIn: AppSignIn): Promise<{ changed: boolean }> {
		if (signIn.approved) return { changed: false };
		const provider = this.#config.integration;
		for (let tries = 1; ; tries++) {
			const status = await provider?.connectionStatus(signIn.connectionId).catch((error: unknown) => {
				if (tries === 1) throw error;
				return "";
			});
			if (status === "ACTIVE") break;
			if (tries >= SIGN_IN_CHECKS) {
				await this.#dropAppSignIn(signIn);
				throw new Error("The sign-in did not finish. Connect the app again.");
			}
			await new Promise((resolve) => setTimeout(resolve, 1_000));
		}
		await new Promise((resolve) => setTimeout(resolve, APPROVAL_HOLD_MS));
		const { rowCount } = await this.#scope((sql) =>
			sql.query(
				"UPDATE integration_accounts SET approved = true, state_until = now() + interval '10 minutes' WHERE connected_account_id = $1 AND state_hash IS NOT NULL AND state_until > now()",
				[signIn.connectionId],
			),
		);
		if (!rowCount) {
			await this.#dropAppSignIn(signIn);
			throw new Error("This sign-in has ended. If the app is not connected, connect it again.");
		}
		if (signIn.extra) return this.refreshAppAccounts(signIn.appId);
		await this.#scope((sql) =>
			sql.query(
				"UPDATE integration_accounts SET state_hash = NULL, state_until = NULL WHERE app_id = $1 AND NOT extra AND NOT approved",
				[signIn.appId],
			),
		);
		void this.#revokeSuperseded(signIn.appId, signIn.connectionId).catch(notRevoked);
		await this.catalog({ ids: [signIn.appId] });
		return { changed: false };
	}

	async refuseAppSignIn(signIn: AppSignIn): Promise<void> {
		await this.#dropAppSignIn(signIn);
		await this.#log(
			"app",
			`Refused a sign-in to ${await this.#appName(signIn.appId)}: it was finished in a browser that is not signed in to this account`,
		);
	}

	async #dropAppSignIn({ connectionId, appId }: AppSignIn): Promise<void> {
		const wasCurrent = await this.#scope(async (sql) => {
			await sql.query("SELECT 1 FROM integration_accounts WHERE connected_account_id = $1 FOR UPDATE", [connectionId]);
			const { rows } = await sql.query<{ id: string }>(
				"SELECT connected_account_id AS id FROM integration_accounts WHERE app_id = $1 AND NOT extra AND approved ORDER BY seq DESC LIMIT 1",
				[appId],
			);
			await sql.query(
				"UPDATE integration_accounts SET approved = false, state_hash = NULL, state_until = NULL, status = 'reconnect' WHERE connected_account_id = $1",
				[connectionId],
			);
			return rows[0]?.id === connectionId;
		});
		if (wasCurrent) await this.#setConnection(appId, "reconnect");
		if (await this.#config.integration?.deleteConnection(connectionId).catch(() => false))
			await this.#scope((sql) =>
				sql.query("DELETE FROM integration_accounts WHERE connected_account_id = $1", [connectionId]),
			);
		else await this.#config.retryRevokes?.(this.#accountId);
	}

	async updateConnection(
		appId: string,
		patch: { usageNote?: string; permissions?: CatalogEntry["permissions"]; name?: string },
	): Promise<CatalogEntry> {
		const name = patch.name?.trim().slice(0, 60);
		if (patch.name !== undefined) {
			if (!name) throw new Error("A server needs a name.");
			await this.#scope((sql) =>
				updateDoc(
					sql,
					this.#accountId,
					CUSTOM,
					() => [] as CatalogEntry[],
					(custom) => {
						const own = custom.find((entry) => entry.id === appId);
						if (!own) throw new Error("Only a server you added yourself can be renamed.");
						own.name = name;
					},
				),
			);
		}
		if (patch.usageNote === undefined && patch.permissions === undefined) return (await this.#entry(appId))!;
		await this.#scope((sql) =>
			updateDoc(
				sql,
				this.#accountId,
				CONNECTIONS,
				() => ({}) as Record<string, Connection>,
				(connections) => {
					const current = connections[appId];
					if (!current) throw new Error(`${appId} is not connected`);
					connections[appId] = {
						...current,
						...(patch.usageNote !== undefined ? { usageNote: patch.usageNote } : {}),
						...(patch.permissions ? { permissions: patch.permissions } : {}),
					};
				},
			),
		);
		return (await this.#entry(appId))!;
	}

	async addCustomServer(
		name: string,
		rawUrl: string,
		auth: ServerAuth = { kind: "none" },
		kind: ServerKind = "mcp",
	): Promise<CatalogEntry> {
		const servers = this.servers();
		const url = servers.checkUrl(rawUrl).href;
		const custom = await this.#scope((sql) => readDoc(sql, this.#accountId, CUSTOM, () => [] as CatalogEntry[]));
		if (custom.length >= CUSTOM_MAX) throw new Error(`You can add up to ${CUSTOM_MAX} servers. Remove one first.`);
		const base =
			name
				.toLowerCase()
				.replace(/[^a-z0-9]+/g, "-")
				.replace(/^-|-$/g, "") || "server";
		const existing = new Set((await this.catalog()).map((entry) => entry.id));
		let id = base;
		for (let n = 2; existing.has(id); n++) id = `${base}-${n}`;
		const entry: CatalogEntry = {
			id,
			name: name.trim().slice(0, 60),
			maker: new URL(url).host,
			category: "developer",
			icon: "",
			description:
				kind === "openapi"
					? "Your own API, from its OpenAPI document."
					: kind === "graphql"
						? "Your own GraphQL API."
						: "Your own MCP server.",
			auth: auth.kind === "oauth" ? "oauth" : auth.kind === "none" ? "none" : "api_key",
			skills: [],
			permissions: DEFAULT_PERMISSIONS,
		};
		await servers.addWorking(id, url, auth, kind);
		await this.#log("app", `Added your server ${name.trim().slice(0, 60)} (${new URL(url).host})`);
		await this.#scope((sql) =>
			updateDoc(
				sql,
				this.#accountId,
				CUSTOM,
				() => [] as CatalogEntry[],
				(list) => [...list, entry],
			),
		);
		if (auth.kind !== "oauth") await this.#setConnection(id, "connected");
		return (await this.#entry(id))!;
	}

	async mcpTools(
		appIds: readonly string[],
	): Promise<{ appId: string; name: string; usageNote?: string; tools: ServerTool[] }[]> {
		const connections = await this.connections();
		const configOf = await this.servers().reader();
		const wanted = appIds.filter((id) => connections[id]?.status === "connected" && configOf(id));
		if (wanted.length === 0) return [];
		const catalog = await this.catalog({ ids: wanted });
		const out = [];
		for (const appId of wanted) {
			let config = configOf(appId)!;
			if (!config.tools) {
				await this.servers()
					.check(appId)
					.catch((error: unknown) => console.error("server check", error));
				config =
					(await this.servers()
						.config(appId)
						.catch(() => undefined)) ?? config;
			} else if (Date.now() - (config.health?.checkedAt ?? 0) > 6 * 60 * 60_000)
				void this.servers()
					.check(appId)
					.catch((error: unknown) => console.error("server check", error));
			const entry = catalog.find((candidate) => candidate.id === appId);
			if (!entry || !config.tools) continue;
			out.push({
				appId,
				name: entry.name,
				...(connections[appId]?.usageNote ? { usageNote: connections[appId]!.usageNote } : {}),
				tools: config.tools,
			});
		}
		return out;
	}

	async mcpPermission(appId: string, tool: string): Promise<"auto" | "approval" | "blocked" | undefined> {
		const config = await this.servers().config(appId);
		const connection = (await this.connections())[appId];
		if (!config || connection?.status !== "connected") return undefined;
		const known = config.tools?.find((candidate) => candidate.name === tool);
		if (!known) return "blocked";
		return permissionFor(connection.permissions ?? DEFAULT_PERMISSIONS, {
			name: tool,
			annotations: { readOnlyHint: known.read, destructiveHint: known.destructive === true },
		});
	}

	async mcpPanelMayCall(appId: string, tool: string): Promise<boolean> {
		const known = (await this.servers().config(appId))?.tools?.find((candidate) => candidate.name === tool);
		return known !== undefined && (known.app?.visibility ?? ["model", "app"]).includes("app");
	}

	async mcpCall(
		appId: string,
		tool: string,
		args: Record<string, unknown>,
		approval: "approved" | "automatic",
	): Promise<{ text: string; isError: boolean; panel?: { resource: string; input?: string; result?: string } }> {
		const permission = await this.mcpPermission(appId, tool);
		if (permission === undefined) throw new Error(`${appId} needs to be connected first.`);
		if (permission === "blocked") throw new Error(`${tool} is blocked in this app's permissions.`);
		if (permission === "approval" && approval !== "approved")
			throw new Error("This app tool needs the owner's approval.");
		const read = (await this.servers().config(appId))?.tools?.find((known) => known.name === tool)?.read === true;
		const { text, isError, result, panel } = await this.servers()
			.call(appId, tool, args)
			.catch((error: unknown) => {
				throw read || error instanceof SignInNeeded ? error : outcomeUnknown(error);
			});
		if (!panel) return { text, isError };
		const resource = await this.#keepPanel(panel.html).catch((error: unknown) => {
			console.error("app panel", error);
			return undefined;
		});
		if (!resource) return { text, isError };
		const input = capped(args);
		const output = capped(result);
		return {
			text,
			isError,
			panel: {
				resource,
				...(input !== undefined ? { input } : {}),
				...(output !== undefined ? { result: output } : {}),
			},
		};
	}

	async #keepPanel(html: string): Promise<string> {
		const resource = await panelResource(html);
		const key = panelKey(this.#accountId, resource);
		if (!(await this.#config.storage.has(key))) await this.#config.storage.put(key, new TextEncoder().encode(html));
		return resource;
	}

	latestConnection(appId: string): Promise<string | undefined> {
		return this.#scope(async (sql) => {
			const { rows } = await sql.query<{ id: string }>(
				"SELECT connected_account_id AS id FROM integration_accounts WHERE app_id = $1 AND NOT extra AND approved ORDER BY seq DESC LIMIT 1",
				[appId],
			);
			return rows[0]?.id;
		});
	}

	async appAccounts(appId: string): Promise<AppAccount[]> {
		return (await this.refreshAppAccounts(appId)).accounts;
	}

	async refreshAppAccounts(appId: string): Promise<{ accounts: AppAccount[]; changed: boolean }> {
		let changed = false;
		const rows = await this.#scope(
			async (sql) =>
				(
					await sql.query<{
						id: string;
						extra: boolean;
						label: string | null;
						status: AppAccount["status"];
						approved: boolean;
						open: boolean;
					}>(
						"SELECT connected_account_id AS id, extra, label, status, approved, COALESCE(state_until > now(), false) AS open FROM integration_accounts WHERE app_id = $1 ORDER BY seq",
						[appId],
					)
				).rows,
		);
		const main = mainAccount(rows);
		if (!main) return { accounts: [], changed };
		const status = (await this.connections())[appId]?.status;
		const accounts: AppAccount[] = [
			{
				id: main.id,
				label: main.label ?? MAIN_LABEL,
				main: true,
				status: status === "connected" ? "connected" : "reconnect",
			},
		];
		const provider = this.#config.integration;
		for (const row of rows.filter((one) => one.extra)) {
			let state = extraStatus(row);
			if (state === "pending" && row.approved && provider) {
				const now = await provider.connectionStatus(row.id).catch(() => "");
				if (now === "ACTIVE" || ENDED_STATES.has(now)) {
					state = now === "ACTIVE" ? "connected" : "reconnect";
					changed = true;
					const next = state;
					await this.#scope((sql) =>
						sql.query("UPDATE integration_accounts SET status = $2 WHERE connected_account_id = $1", [row.id, next]),
					);
					if (state === "connected")
						await this.#log(
							"app",
							`Connected another ${await this.#appName(appId)} account: ${row.label ?? "unnamed"}`,
						);
				}
			}
			accounts.push({ id: row.id, label: row.label ?? "Another account", main: false, status: state });
		}
		return { accounts, changed };
	}

	async addAppAccount(
		appId: string,
		label: string,
		key?: string | Record<string, string>,
	): Promise<{ authorizeUrl?: string }> {
		const provider = this.#config.integration;
		const name = label.trim().slice(0, 40);
		if (!name) throw new Error("Name the account, such as Work or Personal.");
		if (!provider || sourceOf(await this.#sources(), appId) !== "composio")
			throw new Error("Only apps connected through Connect apps' sign-in can have more than one account.");
		const entry = await this.#entry(appId);
		if (!entry || entry.connection?.status !== "connected")
			throw new Error(`Connect ${entry?.name ?? appId} first; then add another account.`);
		const accounts = await this.appAccounts(appId);
		if (accounts.some((account) => account.label.toLowerCase() === name.toLowerCase()))
			throw new Error(`${entry.name} already has an account named ${name}.`);
		if (accounts.length >= APP_ACCOUNTS_MAX) throw new Error(`An app can have up to ${APP_ACCOUNTS_MAX} accounts.`);
		if (entry.auth === "api_key" && !key) throw new Error(`${entry.name} needs an API key for each account.`);
		const signIn = await newAppSignIn(this.#config.appOrigin);
		const started: { connectionId: string; redirectUrl?: string } =
			entry.auth === "api_key"
				? await provider.connectWithKey(appId, this.#accountId, key!)
				: await provider.connect(appId, this.#accountId, signIn.callbackUrl);
		await this.#scope((sql) =>
			sql.query(
				"INSERT INTO integration_accounts (connected_account_id, account_id, app_id, extra, label, status, approved, state_hash, state_until) VALUES ($1, $2, $3, true, $4, $5, $6, $7, now() + interval '1 hour')",
				[
					started.connectionId,
					this.#accountId,
					appId,
					name,
					started.redirectUrl ? "pending" : "connected",
					!started.redirectUrl,
					started.redirectUrl ? signIn.stateHash : null,
				],
			),
		);
		if (!started.redirectUrl) await this.#log("app", `Connected another ${entry.name} account: ${name}`);
		return started.redirectUrl ? { authorizeUrl: started.redirectUrl } : {};
	}

	async labelAppAccount(appId: string, id: string, label: string): Promise<void> {
		const name = label.trim().slice(0, 40);
		if (!name) throw new Error("Name the account, such as Work or Personal.");
		const accounts = await this.appAccounts(appId);
		if (!accounts.some((account) => account.id === id)) throw new Error("No such account.");
		if (accounts.some((account) => account.id !== id && account.label.toLowerCase() === name.toLowerCase()))
			throw new Error(`Another account is already named ${name}.`);
		await this.#scope((sql) =>
			sql.query("UPDATE integration_accounts SET label = $3 WHERE connected_account_id = $1 AND app_id = $2", [
				id,
				appId,
				name,
			]),
		);
	}

	async removeAppAccount(appId: string, id: string): Promise<void> {
		const account = (await this.appAccounts(appId)).find((one) => one.id === id);
		if (!account) throw new Error("No such account.");
		if (account.main) throw new Error("The main account goes when you disconnect the app.");
		const provider = this.#config.integration;
		if (provider && !(await provider.deleteConnection(id).catch(() => false)))
			throw new Error("The account could not be signed out at the provider. Try again in a minute.");
		await this.#noticing(async (sql, notices) => {
			await sql.query("DELETE FROM integration_accounts WHERE connected_account_id = $1", [id]);
			await notices.close(appId, id);
		});
		await this.#log("app", `Removed the ${await this.#appName(appId)} account ${account.label}`);
	}

	async connectionFor(
		appId: string,
		account?: string,
	): Promise<{ id: string; label: string; main: boolean } | undefined> {
		const wanted = account?.trim().toLowerCase();
		if (!wanted) {
			const id = await this.latestConnection(appId);
			if (!id) return undefined;
			const label = (await this.appAccounts(appId))[0]?.label ?? MAIN_LABEL;
			return { id, label, main: true };
		}
		const accounts = await this.appAccounts(appId);
		const found = accounts.find((one) => one.label.toLowerCase() === wanted);
		if (!found)
			throw new Error(
				`No ${appId} account is named "${account}". Its accounts: ${accounts.map((one) => one.label).join(", ") || "none"}.`,
			);
		if (found.status === "pending") throw new Error(`The ${found.label} account has not finished signing in yet.`);
		if (found.status === "reconnect")
			throw new Error(`The ${found.label} account needs to be reconnected in Connect apps.`);
		return { id: found.id, label: found.label, main: found.main };
	}

	helperPresets(): Promise<HelperPreset[]> {
		return this.#scope((sql) => readDoc(sql, this.#accountId, HELPER_PRESETS, () => [] as HelperPreset[]));
	}

	async appEvents(appId: string): Promise<{ id: string; name: string; description: string }[]> {
		const provider = this.#config.integration;
		if (!provider || sourceOf(await this.#sources(), appId) !== "composio") return [];
		return cachedAppEvents((work) => this.#scope(work), this.#accountId, provider, appId);
	}

	async appEventTitle(appId: string, slug?: string): Promise<string> {
		const catalog = await this.#config.database.system("integration catalog: read", (sql) =>
			readGlobal<{ entries: CatalogEntry[] }>(sql, CATALOG_CACHE),
		);
		const app = catalog?.entries.find((entry) => entry.id === appId)?.name ?? (await this.#appName(appId));
		if (!slug) return app;
		const events = await this.#scope((sql) =>
			readDoc<{ events: { id: string; name: string }[] } | undefined>(
				sql,
				this.#accountId,
				`app-events:${appId}`,
				() => undefined,
			),
		);
		return `${app}: ${events?.events.find((event) => event.id === slug)?.name ?? slug}`;
	}

	syncAppTriggers(): Promise<boolean> {
		return syncAccountAppTriggers(this.#config, this.#accountId, (sql) =>
			readDoc(sql, this.#accountId, CONNECTIONS, () => ({}) as Record<string, Connection>),
		);
	}

	async appSignInEnded(appId: string, connectionId?: string): Promise<void> {
		const name = await this.appEventTitle(appId);
		await this.#noticing((_sql, notices) => notices.appEnded({ id: appId, name }, connectionId));
	}
}

export const REVOKE_RETRY_MS = 10 * 60_000;
