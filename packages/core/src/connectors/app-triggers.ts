import { isDeleted } from "../auth/accounts.ts";
import type { IntegrationProvider, Sql } from "@heygofer/ports";
import { readDoc, writeDoc } from "../account/docs.ts";
import type { ConnectorsConfig } from "./account.ts";
import type { Connection } from "./connection.ts";
import { NoticeWork, tellInbox } from "./sign-in-notices.ts";

type AppEvent = { id: string; name: string; description: string };

const APP_EVENTS_TTL_MS = 24 * 60 * 60_000;

export async function cachedAppEvents(
	scope: <T>(work: (sql: Sql) => Promise<T>) => Promise<T>,
	accountId: string,
	provider: IntegrationProvider,
	appId: string,
): Promise<AppEvent[]> {
	const key = `app-events:${appId}`;
	type Cached = { at: number; events: AppEvent[] } | undefined;
	const cached = await scope((sql) => readDoc<Cached>(sql, accountId, key, () => undefined));
	if (cached && Date.now() - cached.at < APP_EVENTS_TTL_MS) return cached.events;
	try {
		const events = (await provider.triggerTypes(appId))
			.filter((type) => !type.requiresConfig)
			.map((type) => ({
				id: type.slug,
				name: type.name,
				description: type.description.replace(/\s+/g, " ").trim().slice(0, 300),
			}));
		await scope((sql) => writeDoc(sql, accountId, key, { at: Date.now(), events }));
		return events;
	} catch (error) {
		console.error("app events", error);
		return cached?.events ?? [];
	}
}

const syncing = new Map<string, { again: boolean; done: Promise<boolean> }>();

export function syncAccountAppTriggers(
	config: ConnectorsConfig,
	accountId: string,
	connections: (sql: Sql) => Promise<Record<string, Connection>>,
): Promise<boolean> {
	const running = syncing.get(accountId);
	if (running) {
		running.again = true;
		return running.done;
	}
	const entry: { again: boolean; done: Promise<boolean> } = { again: false, done: Promise.resolve(true) };
	entry.done = (async () => {
		try {
			let ok: boolean;
			do {
				entry.again = false;
				ok = await reconcileAppTriggers(config, accountId, connections).catch(
					(error: unknown) => (console.error("app triggers", error), false),
				);
			} while (entry.again);
			if (!ok) await config.retryAppTriggers?.(accountId);
			return ok;
		} finally {
			syncing.delete(accountId);
		}
	})();
	syncing.set(accountId, entry);
	return entry.done;
}

async function reconcileAppTriggers(
	config: ConnectorsConfig,
	accountId: string,
	connections: (sql: Sql) => Promise<Record<string, Connection>>,
): Promise<boolean> {
	const provider = config.integration;
	if (!provider || (await config.database.system("app triggers: deleted?", (sql) => isDeleted(sql, accountId))))
		return true;
	const { ok, notices } = await config.database.account(accountId, async (sql) => {
		await sql.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`app-triggers:${accountId}`]);
		const notices = new NoticeWork(sql, accountId);
		return { ok: await reconcileLocked(sql, provider, accountId, connections, notices), notices };
	});
	tellInbox(config.onInbox, accountId, notices);
	return ok;
}

async function reconcileLocked(
	sql: Sql,
	provider: NonNullable<ConnectorsConfig["integration"]>,
	accountId: string,
	connections: (sql: Sql) => Promise<Record<string, Connection>>,
	notices: NoticeWork,
): Promise<boolean> {
	const prefix = `${accountId}:`;
	const { rows } = await sql.query<{ route_key: string }>(
		"SELECT DISTINCT route_key FROM routine_triggers WHERE kind = 'composio'",
	);
	const wanted = new Set(
		rows.flatMap((row) =>
			row.route_key.startsWith(prefix) && row.route_key.slice(prefix.length).includes(":")
				? [row.route_key.slice(prefix.length)]
				: [],
		),
	);
	const held = await latestIntegrationAccounts(sql);
	if (wanted.size === 0 && held.length === 0) return true;
	const connected = await connections(sql);
	const accounts = held.filter((row) => row.approved && connected[row.app_id]?.status === "connected");
	const appOf = new Map(accounts.map((row) => [row.connected_account_id, row.app_id.toLowerCase()]));
	let ok = true;
	const have = new Set<string>();
	for (const instance of await provider.triggerInstances(accountId)) {
		const app = appOf.get(instance.connectedAccountId);
		const key = `${app}:${instance.slug.toUpperCase()}`;
		if (app && wanted.has(key) && !have.has(key)) {
			if (!instance.disabled) have.add(key);
		} else if (!(await provider.deleteTrigger(instance.id).catch(() => false))) ok = false;
	}
	for (const row of accounts)
		for (const key of wanted) {
			const app = row.app_id.toLowerCase();
			if (!key.startsWith(`${app}:`) || have.has(key)) continue;
			await provider
				.upsertTrigger(key.slice(app.length + 1), {
					connectedAccountId: row.connected_account_id,
					userId: accountId,
				})
				.then(() => have.add(key))
				.catch((error: unknown) => {
					console.error("app trigger", key, error);
					ok = false;
				});
		}
	await notices.eventsOn([...have]);
	return ok;
}

export async function latestIntegrationAccounts(
	sql: Sql,
): Promise<{ connected_account_id: string; app_id: string; approved: boolean }[]> {
	const { rows } = await sql.query<{ connected_account_id: string; app_id: string; approved: boolean }>(
		"SELECT DISTINCT ON (app_id) connected_account_id, app_id, approved FROM integration_accounts WHERE NOT extra AND (approved OR state_until > now()) ORDER BY app_id, seq DESC",
	);
	return rows;
}
