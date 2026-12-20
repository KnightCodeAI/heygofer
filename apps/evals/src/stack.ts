import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { computerProviders, computerSettingsFrom, connectorSettingsFrom, publicOnlyFetch } from "@heygofer/adapters";
import { type BrowserRequest, type BrowserResult, botUserFor, computerName } from "@heygofer/core/computers";
import { applyBilling, grantCredits, recordUsage } from "@heygofer/core/billing";
import { memoryObjectStorage } from "@heygofer/adapters/testing";
import { jobQueueTemplateVariant, migrateJobQueue, openJobAdder } from "@heygofer/adapters/providers/jobs/graphile";
import type { ObservationProvider } from "@heygofer/core/nudges";
import { NotesStore } from "@heygofer/core/memory";
import { importKek } from "@heygofer/core/vault";
import { openDatabase, openFanout, scopedDatabase } from "@heygofer/db";
import { createTestDatabase, type TestDatabase } from "@heygofer/db/testing";
import { type ApiClient, createApiClient } from "@heygofer/protocol";
import pg from "pg";
import type { ApiComposition } from "../../api/src/composition.ts";
import { type ApiServer, startApi } from "../../api/src/server.ts";
import { ensureSupervisor, evalComputers, hostAddress, ownerComputer, ownerScreen } from "./computer.ts";
import type { World } from "./scenario.ts";
import { chromePolicy, startFixtureProxy } from "./world/fixture-proxy.ts";
import { serveSites, siteWebAccess, type Visit } from "./world/sites.ts";
import { OWNER_CHAT, ownerUpdate, startTelegram, TELEGRAM_SECRET, TELEGRAM_TOKEN, type TelegramWorld } from "./world/telegram.ts";

export const repository = join(import.meta.dirname, "..", "..", "..");

export async function loadEnvironment(): Promise<Record<string, string | undefined>> {
	const file = join(repository, ".env");
	if (!existsSync(file)) return { ...process.env };
	return { ...parseEnv(await readFile(file, "utf8")), ...process.env };
}

const KEYS: Record<string, string> = {
	anthropic: "ANTHROPIC_API_KEY",
	openai: "OPENAI_API_KEY",
	openrouter: "OPENROUTER_API_KEY",
	google: "GEMINI_API_KEY",
	xai: "XAI_API_KEY",
};

export const LOCAL_MODEL_URL = "http://127.0.0.1:11434/v1";

export function parseModel(spec: string, env: Record<string, string | undefined> = process.env): Model {
	const [value = "", endpoint] = spec.split("@");
	const slash = value.indexOf("/");
	if (slash <= 0) throw new Error(`Name a model as provider/model, not "${value}".`);
	const provider = value.slice(0, slash);
	if (endpoint !== undefined && provider !== "openrouter")
		throw new Error(`Only an OpenRouter model takes an @endpoint, not "${spec}".`);
	if (provider === "local")
		return { provider, modelId: value.slice(slash + 1), devUrl: env.BOTS_EVALS_LOCAL_URL?.trim() || LOCAL_MODEL_URL };
	const variable = KEYS[provider] ?? `${provider.toUpperCase().replaceAll("-", "_")}_API_KEY`;
	const apiKey = env[variable]?.trim();
	if (!apiKey) throw new Error(`${variable} is not set for ${provider}.`);
	return { provider, modelId: value.slice(slash + 1), apiKey, ...(endpoint ? { endpoint } : {}) };
}

export interface Model {
	provider: string;
	modelId: string;
	apiKey?: string;
	devUrl?: string;
	endpoint?: string;
}

export interface Client {
	request(method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown; location?: string }>;
	bots: ApiClient;
	cookie(): string;
}

export interface Stack {
	base: string;
	api: ApiServer;
	client: Client;
	accountId: string;
	botId: string;
	world: World;
	visits: Visit[];
	addNotes(notes: Array<{ area: string; text: string }>): Promise<void>;
	chatApp?: { send(text: string): Promise<void>; sent: TelegramWorld["sent"] };
	ownerHome?(): Promise<Record<string, Buffer>>;
	browser?(request: BrowserRequest): Promise<BrowserResult>;
	query<R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values?: unknown[]): Promise<pg.QueryResult<R>>;
	close(): Promise<void>;
}

const SECRET = "bots-evals-session-secret";
const ENCRYPTION_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

export async function startStack(options: {
	model: Model;
	world: World;
	timeZone?: string;
	botName?: string;
	effort?: string;
	computer?: boolean;
	hermetic?: boolean;
}): Promise<Stack> {
	const { model, world } = options;
	if (model.endpoint) throw new Error("The bot's model runs as the product runs it; only --judge and --persona take an @endpoint.");
	const remote = world.apps?.remote ?? [];
	const servers = [...remote, ...(world.customServers ?? [])];
	const database: TestDatabase = await createTestDatabase({
		variant: jobQueueTemplateVariant(),
		prepare: (url) => migrateJobQueue(url, "bots_app"),
	});
	const owner = new pg.Pool({ connectionString: database.ownerUrl, max: 2 });
	const closers: (() => Promise<unknown>)[] = [() => database.drop(), () => owner.end()];
	const close = async () => {
		for (const closer of closers.splice(0).reverse()) await closer().catch(() => undefined);
	};
	try {
		const origin = await freeOrigin();
		const sites = await serveSites(world.sites ?? {});
		closers.push(() => sites.close());
		let computers: ReturnType<typeof evalComputers> | undefined;
		if (options.computer) {
			await ensureSupervisor();
			const address = await hostAddress();
			const proxy = await startFixtureProxy(sites, { address: address.bind, hermetic: options.hermetic ?? true });
			closers.push(() => proxy.close());
			computers = evalComputers({
				timeZone: options.timeZone ?? "UTC",
				proxy: `http://${address.reach}:${proxy.port}`,
				setup: chromePolicy(proxy.authority),
			});
		}
		const telegram = world.chatApp ? await startTelegram() : undefined;
		if (telegram) closers.push(() => telegram.close());
		const computerSettings = computerSettingsFrom(process.env);
		const opened = openDatabase(database.runtimeUrl, { applicationName: "bots-evals", poolMax: 8 });
		const fanout = await openFanout({ connectionString: database.runtimeUrl });
		const jobs = await openJobAdder(database.runtimeUrl);
		closers.push(async () => {
			await jobs.close();
			await fanout.close();
			await opened.close();
		});
		const composition: ApiComposition = {
			port: 0,
			database: opened,
			fanout,
			jobs,
			expectedMigrations: [],
			sessionSecret: SECRET,
			appOrigin: origin,
			desktopOrigin: "app://desktop",
			oauth: { appOrigin: origin, github: { clientId: "", clientSecret: "" }, google: { clientId: "", clientSecret: "" } },
			models: model.devUrl ? { devModel: { url: model.devUrl, ids: [model.modelId] } } : {},
			storage: memoryObjectStorage(),
			kek: await importKek(ENCRYPTION_KEY),
			devRoutes: true,
			devVaultOrigins: [],
			connectors: {
				...connectorSettingsFrom({ SANDBOX_ORIGIN: "http://sandbox.eval" }, origin),
				...(world.apps ? { integration: world.apps.provider } : {}),
				allowPrivate: servers.map((app) => app.host),
				transport: async (url: URL, init: RequestInit) => {
					const site = servers.find((app) => app.host === url.host)?.site;
					if (!site) throw new Error(`${url.host} is not part of this world.`);
					return site(new Request(url, init));
				},
			},
			channels: {
				mailDomain: "bots.eval.example",
				slack: {},
				...(telegram ? { telegram: { token: TELEGRAM_TOKEN, webhookSecret: TELEGRAM_SECRET, apiUrl: telegram.url } } : {}),
			},
			events: {},
			stripe: {},
			computers: computerSettings,
			...(computers ? { computerProvider: computers } : {}),
			...(sites.hosts.length ? { web: siteWebAccess(sites, publicOnlyFetch()) } : {}),
			async close() {},
		};
		const observations = (world as { observations?: ObservationProvider[] }).observations;
		const api = await startApi(composition, { idleMs: 120_000, ...(observations ? { observations: () => observations } : {}) });
		closers.push(() => api.stop());
		const base = `http://127.0.0.1:${api.port}`;
		const client = session(base);
		const ok = async (method: string, path: string, body?: unknown) => {
			const response = await client.request(method, path, body);
			if (response.status >= 400) throw new Error(`${method} ${path} answered ${response.status}: ${JSON.stringify(response.body)}`);
			return response.body;
		};
		const { accountId } = (await ok("POST", "/__dev/session", {})) as { accountId: string };
		await scopedDatabase(opened.pool).account(accountId, async (sql) => {
			await grantCredits(sql, accountId, 2_000, `evals:${accountId}`);
			await applyBilling(sql, accountId, [{ type: "plan", status: "trialing", at: Date.now() }]);
		});
		if (model.apiKey) await ok("POST", `/api/providers/${encodeURIComponent(model.provider)}`, { apiKey: model.apiKey });
		await ok("PATCH", "/api/account", {
			defaultModel: {
				provider: model.devUrl ? "fake" : model.provider,
				modelId: model.modelId,
				...(options.effort ? { thinking: options.effort } : {}),
			},
			...(options.timeZone ? { timeZone: options.timeZone } : {}),
		});
		const bot = (await ok("POST", "/api/bots", { name: options.botName ?? "Assistant" })) as { id: string };
		closers.push(async () => {
			const providers = computers ?? computerProviders(computerSettings, scopedDatabase(opened.pool));
			for (const name of [computerName(accountId), computerName(accountId, bot.id)])
				await providers(name)
					.stop(name)
					.catch(() => undefined);
		});
		if (world.rules) await ok("PATCH", "/api/settings/approvals", { rules: world.rules });
		if (world.seedUsageUsd)
			await scopedDatabase(opened.pool).account(accountId, (sql) =>
				recordUsage(sql, accountId, [{ botId: bot.id, model: "evals/seeded", input: 0, output: 0, cost: world.seedUsageUsd! }]),
			);
		if (world.screen && world.localFiles) throw new Error("A world has local files or a screen, not both.");
		const ticket = async () => ((await ok("POST", "/api/tickets", { scope: "socket" })) as { ticket: string }).ticket;
		const home = world.localFiles
			? await ownerComputer({ origin: base, accountId, ticket, files: world.localFiles })
			: undefined;
		const screen = world.screen ? await ownerScreen({ origin: base, accountId, ticket, screen: world.screen }) : undefined;
		if (home) closers.push(() => home.close());
		if (screen) closers.push(async () => screen.close());
		if (home || screen) {
			const linked = async () =>
				(await owner.query("SELECT 1 FROM leases WHERE key = $1 AND expires_at > clock_timestamp()", [`desktop:${accountId}`])).rowCount;
			for (let attempt = 0; attempt < 100 && !(await linked()); attempt++) await new Promise((resolve) => setTimeout(resolve, 100));
			if (!(await linked())) throw new Error("The owner's computer did not link.");
		}
		for (const login of world.logins ?? [])
			await ok("POST", "/api/vault", {
				kind: "login",
				name: login.label,
				origin: login.origin,
				value: JSON.stringify({
					username: login.username,
					password: login.password,
					...(login.authenticatorKey ? { authenticator: login.authenticatorKey } : {}),
				}),
			});
		if (world.notificationRule) await ok("PATCH", "/api/settings/preparation", { rule: world.notificationRule });
		const comeBack = async (appId: string, back: string) => {
			const done = await client.request("GET", new URL(back).pathname + new URL(back).search);
			if (done.status !== 302 || done.location?.includes("problem=")) throw new Error(`${appId}'s sign-in answered ${done.status}: ${done.location ?? JSON.stringify(done.body)}`);
		};
		for (const appId of world.apps?.services ?? []) {
			const { authorizeUrl } = (await ok("POST", `/api/connections/${appId}`, { skills: false })) as { authorizeUrl: string };
			await comeBack(appId, new URL(authorizeUrl).searchParams.get("next")!);
		}
		const signIn = async (appId: string, site: (request: Request) => Promise<Response>) => {
			const { authorizeUrl } = (await ok("POST", `/api/connections/${appId}`, { skills: false })) as { authorizeUrl?: string };
			if (!authorizeUrl) throw new Error(`${appId} did not ask for a sign-in.`);
			const back = (await site(new Request(authorizeUrl))).headers.get("location");
			if (!back) throw new Error(`${appId}'s sign-in did not send the owner back.`);
			await comeBack(appId, back);
		};
		for (const app of remote) await signIn(app.appId, app.site);
		const custom: Array<{ appId: string }> = [];
		for (const server of world.customServers ?? []) {
			const { id } = (await ok("POST", "/api/connections", {
				name: server.name,
				url: `https://${server.host}/mcp`,
				auth: { kind: "oauth" },
			})) as { id: string };
			await signIn(id, server.site);
			custom.push({ appId: id });
		}
		const connected = [...remote, ...custom];
		const appIds = [...(world.apps?.services ?? []), ...connected.map((app) => app.appId)];
		if (appIds.length) {
			const catalog = (await ok("POST", "/api/catalog", {})) as { entries: Array<{ id: string; connection?: { status: string } }> };
			for (const app of connected) {
				const status = catalog.entries.find((entry) => entry.id === app.appId)?.connection?.status;
				if (status !== "connected") throw new Error(`${app.appId} is ${status} after its sign-in.`);
			}
			await ok("PUT", `/api/bots/${bot.id}/apps`, { appIds });
		}
		await ok("PATCH", `/api/bots/${bot.id}`, {
			approvals: world.approvals ?? "auto",
			...(options.computer ? { computerAccess: true } : {}),
			...(world.preparation ? { preparation: true } : {}),
		});
		if (telegram)
			await owner.query(
				"INSERT INTO channel_links (channel, external_chat, account_id, bot_id, mode, created_at) VALUES ('telegram', $1, $2, $3, 'direct', $4)",
				[String(OWNER_CHAT), accountId, bot.id, Date.now()],
			);
		let telegramMessage = 0;
		return {
			base,
			api,
			client,
			accountId,
			botId: bot.id,
			...(telegram
				? {
						chatApp: {
							sent: telegram.sent,
							async send(text: string) {
								const response = await fetch(`${base}/hooks/telegram`, {
									method: "POST",
									headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": TELEGRAM_SECRET },
									body: JSON.stringify(ownerUpdate(text, ++telegramMessage)),
								});
								if (response.status >= 400) throw new Error(`The Telegram webhook answered ${response.status}.`);
							},
						},
					}
				: {}),
			world,
			visits: sites.visits,
			addNotes: (notes) =>
				scopedDatabase(opened.pool).account(accountId, async (sql) => {
					const store = new NotesStore(sql, accountId, bot.id);
					for (const [index, note] of notes.entries())
						await store.write({
							name: `${note.area} ${index + 1}: ${note.text.slice(0, 50)}`,
							description: note.text.slice(0, 120),
							body: note.text,
						});
				}),
			...(home ? { ownerHome: () => home.files() } : {}),
			...(computers
				? {
						browser: async (request: BrowserRequest) => {
							const name = computerName(accountId);
							const result = await computers!(name).browser?.(name, await botUserFor(bot.id), request);
							if (!result) throw new Error("The bot's computer has no browser.");
							return result;
						},
					}
				: {}),
			query: (text, values) => owner.query(text, values),
			close,
		};
	} catch (error) {
		await close();
		throw error;
	}
}

async function freeOrigin(): Promise<string> {
	const probe = createServer();
	await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
	const origin = `http://127.0.0.1:${(probe.address() as AddressInfo).port}`;
	await new Promise((resolve) => probe.close(resolve));
	return origin;
}

function session(base: string): Client {
	const jar = new Map<string, string>();
	const cookie = () => [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
	const send = async (url: string | URL | Request, init: RequestInit = {}) => {
		const response = await fetch(url, {
			...init,
			headers: { ...(init.headers as Record<string, string> | undefined), cookie: cookie(), origin: base },
			redirect: "manual",
		}).catch((cause: Error) => {
			throw new Error(cause.message, { cause });
		});
		for (const header of response.headers.getSetCookie()) {
			const [pair] = header.split(";");
			const [name, ...value] = pair!.split("=");
			if (value.join("=") === "") jar.delete(name!);
			else jar.set(name!, value.join("="));
		}
		return response;
	};
	return {
		cookie,
		bots: createApiClient(send as typeof fetch, base),
		async request(method, path, body) {
			const response = await send(`${base}${path}`, {
				method,
				headers: { "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			});
			const text = await response.text();
			let parsed: unknown = text;
			try {
				parsed = text ? JSON.parse(text) : undefined;
			} catch {}
			return { status: response.status, body: parsed, location: response.headers.get("location") ?? undefined };
		},
	};
}
