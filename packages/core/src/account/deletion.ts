import type { Database, IntegrationProvider, IntegrationTriggerInstance, Sql } from "@heygofer/ports";
import { closedAt, isDeleted } from "../auth/accounts.ts";

export interface DeletionReport {
	bots: number;
	r2Objects: number;
	revoked: { composio: number; stripe: number };
}

export const ACCOUNT_TABLES = [
	"integration_accounts",
	"shared_teams",
	"meetings",
	"api_tasks",
	"api_keys",
	"routine_feeds",
	"channel_replies",
	"chat_messages_heard",
	"channel_links",
	"link_codes",
	"slack_teams",
	"mail_correspondents",
	"mail_sends",
	"mail_health",
	"routine_triggers",
	"source_control_installations",
	"run_inputs",
	"routine_retries",
	"routine_runs",
	"routines",
	"notes",
	"notes_state",
	"note_vectors",
	"open_work",
	"memory_dream_state",
	"history_search",
	"history_search_state",
	"skill_revisions",
	"skill_files",
	"skills",
	"group_turns",
	"group_messages",
	"bot_groups",
	"bot_messages_seen",
	"bot_requests",
	"inbox_items",
	"inbox_tasks",
	"nudge_matters",
	"nudge_closures",
	"nudge_sources",
	"nudge_evidence",
	"nudge_checks",
	"nudge_spend",
	"owed_pushes",
	"push_subscriptions",
	"held_pushes",
	"coding_runs",
	"desktop_requests",
	"usage",
	"purchases",
	"spend_limits",
	"bank_links",
	"billing_journal",
	"credit_grants",
	"reservations",
	"balances",
	"passkeys",
	"shared_pages",
	"page_versions",
	"pages",
	"actions",
	"approvals",
	"host_entries",
	"provenance",
	"bot_frames",
	"bot_inputs",
	"account_events",
	"account_docs",
	"files",
	"vault_items",
	"vault_reveals",
	"provider_credentials",
	"enrollments",
	"sign_in_attempts",
	"security_events",
	"account_keys",
	"bots",
	"handles",
	"identities",
	"sessions",
] as const;

const DURABLE_TABLES = [
	"durable_document_revisions",
	"durable_documents",
	"durable_submissions",
	"durable_tasks",
	"durable_entries",
	"durable_conversations",
	"durable_record_ids",
	"durable_metadata",
	"durable_storages",
] as const;

export async function eachOf<T>(items: readonly T[], work: (item: T) => Promise<unknown>): Promise<void> {
	const failures: unknown[] = [];
	for (const item of items)
		try {
			await work(item);
		} catch (error) {
			failures.push(error);
		}
	if (failures.length)
		throw new AggregateError(
			failures,
			failures.map((error) => (error instanceof Error ? error.message : String(error))).join("; "),
		);
}

const WAITS_FOR_EVENT_MS = 24 * 60 * 60_000;

export async function revokeIntegrations(
	database: Database,
	provider: IntegrationProvider | undefined,
	accountId: string,
): Promise<number> {
	const { rows, closed } = await database.system("delete: integration connections", async (sql) => ({
		...(await sql.query<{ id: string }>(
			"SELECT connected_account_id AS id FROM integration_accounts WHERE account_id = $1",
			[accountId],
		)),
		closed: await closedAt(sql, accountId),
	}));
	if (rows.length === 0) return 0;
	if (!provider) throw new Error("Composio connections cannot be revoked without its key");
	const waitedEnough = closed !== undefined && Date.now() - closed >= WAITS_FOR_EVENT_MS;
	let events: Set<IntegrationTriggerInstance> | undefined;
	const removeEvents = async () => {
		const listed = new Set(await provider.triggerInstances(accountId));
		events = listed;
		await eachOf([...listed], async (event) => {
			if (!(await provider.deleteTrigger(event.id))) throw new Error(`Composio did not remove the event ${event.id}`);
			listed.delete(event);
		});
	};
	const revokeConnections = () =>
		eachOf(rows, async ({ id }) => {
			const eventGone = events !== undefined && ![...events].some((event) => event.connectedAccountId === id);
			if (!eventGone && !waitedEnough) return;
			if (!(await provider.deleteConnection(id))) throw new Error(`Composio did not revoke ${id}`);
		});
	let kept: unknown;
	const removeOrKeepEvents = () =>
		removeEvents().catch((error: unknown) => {
			if (!waitedEnough) throw error;
			kept = error;
		});
	await eachOf([removeOrKeepEvents, revokeConnections], (work) => work());
	if (kept)
		console.error(
			`account ${accountId}: its app connections are gone, but ${events ? `Composio did not remove ${events.size} of its events` : "Composio did not list its events, so any it has are left there"}`,
			kept,
		);
	return rows.length;
}

export async function staysOpen(sql: Sql, accountId: string): Promise<boolean> {
	await sql.query("SELECT 1 FROM accounts WHERE id = $1 FOR SHARE", [accountId]);
	return !(await isDeleted(sql, accountId));
}

export async function closeAccount(sql: Sql, accountId: string): Promise<void> {
	await sql.query("SELECT 1 FROM accounts WHERE id = $1 FOR NO KEY UPDATE", [accountId]);
	await sql.query("INSERT INTO deleted_accounts (account_id, deleted_at) VALUES ($1, $2) ON CONFLICT DO NOTHING", [
		accountId,
		Date.now(),
	]);
	await sql.query("UPDATE sessions SET revoked_at = $2 WHERE account_id = $1 AND revoked_at IS NULL", [
		accountId,
		Date.now(),
	]);
	for (const table of ["shared_pages", "shared_teams", "routine_feeds", "link_codes", "desktop_codes", "held_pushes"])
		await sql.query(`DELETE FROM ${table} WHERE account_id = $1`, [accountId]);
	await sql.query("SELECT 1 FROM push_subscriptions WHERE account_id = $1 ORDER BY endpoint FOR UPDATE", [accountId]);
	await sql.query("DELETE FROM push_subscriptions WHERE account_id = $1", [accountId]);
}

export async function unfinishedDeletions(sql: Sql, before: number): Promise<string[]> {
	const { rows } = await sql.query<{ account_id: string }>(
		"SELECT d.account_id FROM deleted_accounts d JOIN accounts a ON a.id = d.account_id WHERE d.deleted_at < $1",
		[before],
	);
	return rows.map((row) => row.account_id);
}

export async function deleteAccountRows(sql: Sql, accountId: string): Promise<DeletionReport> {
	await sql.query("SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE", [accountId]);
	const { rows: bots } = await sql.query<{ id: string }>("SELECT id FROM bots WHERE account_id = $1", [accountId]);
	const { rows: storages } = await sql.query<{ storage_key: string }>(
		"SELECT storage_key FROM durable_storages WHERE account_id = $1",
		[accountId],
	);
	const { rows: emails } = await sql.query<{ email: string }>(
		"SELECT email FROM identities WHERE account_id = $1 AND email IS NOT NULL",
		[accountId],
	);
	await sql.query(
		`UPDATE deleted_accounts SET credited_top_ups = ARRAY(SELECT key FROM credit_grants WHERE account_id = $1 AND key LIKE 'topup:%')
		 WHERE account_id = $1 AND credited_top_ups IS NULL AND EXISTS (SELECT 1 FROM accounts WHERE id = $1)`,
		[accountId],
	);
	for (const { storage_key } of storages)
		for (const table of DURABLE_TABLES) await sql.query(`DELETE FROM ${table} WHERE storage_key = $1`, [storage_key]);
	for (const table of ACCOUNT_TABLES) await sql.query(`DELETE FROM ${table} WHERE account_id = $1`, [accountId]);
	for (const { email } of emails) await sql.query("DELETE FROM email_codes WHERE email = $1", [email]);
	await sql.query("DELETE FROM accounts WHERE id = $1", [accountId]);
	return { bots: bots.length, r2Objects: 0, revoked: { composio: 0, stripe: 0 } };
}
