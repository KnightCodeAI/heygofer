import type { OutsideSource } from "@heygofer/core/approvals";
import {
	accountConnectors,
	type BotActionsConfig,
	type BotHost,
	type BotComputersConfig,
	computerProviders,
	computerSettingsFrom,
	type BotRunner,
	type BotNudgesConfig,
	type BotRoutinesConfig,
	type DeletionConfig,
	channelSettingsFrom,
	connectorSettingsFrom,
	eventSettingsFrom,
	createBotHost,
	createDesktopRelay,
	inputHooks,
	noteInput,
	objectStorageFrom,
	openChannels,
	pushKeysFrom,
	wakeBot,
	wakeRun,
} from "@heygofer/adapters";
import type { ManagedTemplate } from "@heygofer/adapters/providers/computer/e2b";
import { type JobAdder, openJobAdder } from "@heygofer/adapters/providers/jobs/graphile";
import { stripeSettingsFrom } from "@heygofer/adapters/providers/payment-wallet/stripe";
import { modelsConfigFrom } from "@heygofer/core/bots";
import { type AccountConnectors, type ConnectorsConfig, REVOKE_RETRY_MS } from "@heygofer/core/connectors";
import { jobKeys } from "@heygofer/ports";
import { openKek } from "@heygofer/core/vault";
import { appendAccountEvent, databaseUrls, type Fanout, openDatabase, openFanout, scopedDatabase, type Database } from "@heygofer/db";
import type { InboxItem } from "@heygofer/protocol";
import type pg from "pg";

export interface WorkerComposition {
	connectionString: string;
	healthPort: number;
	concurrency: number;
	pool: pg.Pool;
	fanout: Fanout;
	jobs: JobAdder;
	host: BotHost;
	actions: BotActionsConfig;
	connectors(accountId: string): AccountConnectors;
	useRunner(bots: BotRunner): void;
	inputs: ReturnType<typeof inputHooks>;
	routines: BotRoutinesConfig;
	computers: BotComputersConfig;
	nudges: BotNudgesConfig;
	deletion: DeletionConfig;
	computerTemplate?: ManagedTemplate;
	close(): Promise<void>;
}

export async function composeWorker(env: Readonly<Record<string, string | undefined>>): Promise<WorkerComposition> {
	const urls = databaseUrls(env);
	const storage = objectStorageFrom(env);
	const database: Database = openDatabase(urls.url, { applicationName: "bots-worker", poolMax: positive(env.DB_POOL_MAX) ?? 8 });
	const scoped = scopedDatabase(database.pool);
	const kek = await openKek(env, scoped);
	const fanout = await openFanout({ connectionString: urls.url });
	const jobs = await openJobAdder(urls.url);
	const runner: { current?: BotRunner } = {};
	const tellBot = (accountId: string, botId: string, note: string, requestId: string, carries?: OutsideSource) =>
		wakeRun(database.pool, runner.current!, accountId, botId, noteInput(note, requestId, { carries }));
	const wake = (accountId: string, botId: string) => wakeBot(database.pool, runner.current!, accountId, botId);
	const appOrigin = env.APP_ORIGIN?.trim() || "https://bots.knightcode.dev";
	const channelSettings = channelSettingsFrom(env);
	const channels = openChannels(channelSettings, { database: scoped, kek, sessionSecret: env.SESSION_SECRET?.trim() ?? "", appOrigin });
	const botChannels = {
		senders: channels.senders,
		appOrigin,
		mailDomain: channelSettings.mailDomain,
		voiceNotes: { database: scoped, storage, kek },
	};
	const { sandboxOrigin: _sandbox, panelAncestors: _ancestors, ...edges } = connectorSettingsFrom(env, appOrigin);
	const connectorConfig = {
		...edges,
		appOrigin,
		retryRevokes: (accountId: string) =>
			jobs.add("connector-revoke", { accountId }, { jobKey: jobKeys.connectorRevoke(accountId), runAt: new Date(Date.now() + REVOKE_RETRY_MS) }),
		retryAppTriggers: (accountId: string) =>
			jobs.add("app-triggers", { accountId }, { jobKey: jobKeys.appTriggers(accountId), runAt: new Date(Date.now() + REVOKE_RETRY_MS) }),
		onInbox: (accountId: string, item: InboxItem) => appendAccountEvent(database.pool, accountId, { kind: "inbox", item }),
	};
	const events = eventSettingsFrom(env);
	const push = pushKeysFrom(env);
	const connectors: ConnectorsConfig = { ...connectorConfig, database: scoped, storage };
	const computerSettings = computerSettingsFrom(env);
	const desktop = createDesktopRelay(database.pool, fanout);
	const computers: BotComputersConfig = {
		pool: database.pool,
		database: scoped,
		jobs,
		storage,
		kek,
		provider: computerProviders(computerSettings, scoped),
		metered: Boolean(stripeSettingsFrom(env).secretKey),
		home: { pool: database.pool, database: scoped, kek, models: modelsConfigFrom(env), relay: desktop },
		...(computerSettings.idleMs ? { idleMs: computerSettings.idleMs } : {}),
		...(push ? { push } : {}),
	};
	const host = createBotHost(database.pool, { desktop, models: modelsConfigFrom(env), storage, kek, fanout, jobs, tellBot, wakeBot: wake, connectors: connectorConfig, channels: botChannels, runner: () => runner.current!, ...(events.githubApp ? { githubApp: events.githubApp } : {}), ...(push ? { push } : {}), computers, ...(env.EXA_API_KEY?.trim() ? { searchKey: env.EXA_API_KEY.trim() } : {}), ...(env.TRANSCRIBE_API_URL?.trim() ? { transcribeUrl: env.TRANSCRIBE_API_URL.trim() } : {}) });
	return {
		host,
		connectionString: urls.url,
		healthPort: positive(env.WORKER_HEALTH_PORT) ?? 8081,
		concurrency: positive(env.WORKER_CONCURRENCY) ?? 4,
		pool: database.pool,
		fanout,
		jobs,
		actions: { pool: database.pool, database: scoped, models: modelsConfigFrom(env), kek, jobs, tellBot, wakeBot: wake, connectors, channels: botChannels, harnessOf: (botId) => runner.current?.held(botId)?.harness, ...(events.githubApp ? { githubApp: events.githubApp } : {}), ...(push ? { push } : {}) },
		routines: { pool: database.pool, database: scoped, runner: () => runner.current!, jobs, ...(push ? { push } : {}) },
		connectors: (accountId) => accountConnectors(connectors, kek, accountId),
		computers,
		...(computerSettings.managedTemplate ? { computerTemplate: computerSettings.managedTemplate } : {}),
		nudges: { pool: database.pool, database: scoped, models: modelsConfigFrom(env), kek, jobs, runner: () => runner.current!, connectors, ...(push ? { push } : {}) },
		deletion: { pool: database.pool, database: scoped, storage, jobs, runner: () => runner.current!, computer: computers.provider, stripe: stripeSettingsFrom(env), connectors: (accountId) => accountConnectors(connectors, kek, accountId), ...(edges.integration ? { integration: edges.integration } : {}) },
		useRunner: (bots) => void (runner.current = bots),
		inputs: inputHooks(database.pool, fanout, host.inputHooks),
		async close() {
			await jobs.close();
			await fanout.close();
			await database.close();
		},
	};
}


function positive(value: string | undefined): number | undefined {
	if (value === undefined || value.trim() === "") return undefined;
	const number = Number(value);
	if (!Number.isInteger(number) || number <= 0) throw new Error(`expected a positive whole number, got "${value}"`);
	return number;
}
