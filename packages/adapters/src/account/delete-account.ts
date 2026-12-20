import { closeAccount, deleteAccountRows, type DeletionReport, revokeIntegrations } from "@heygofer/core/account";
import { isDeleted } from "@heygofer/core/auth";
import type { ComputerProvider } from "@heygofer/core/computers";
import { deleteAccountObjects } from "@heygofer/core/files";
import { inAccount, LeaseHeldError, topics, withLease } from "@heygofer/db";
import { type Database, type IntegrationProvider, jobKeys, type ObjectStorage } from "@heygofer/ports";
import type pg from "pg";
import type { JobAdder } from "../providers/jobs/graphile/index.ts";
import type { StripeSettings } from "../providers/payment-wallet/stripe/index.ts";
import type { BotRunner } from "../runs/runner.ts";
import { wakeRun } from "../runs/wake.ts";
import { revokeBilling } from "../bots/billing.ts";

export interface DeletionConfig {
	pool: pg.Pool;
	database: Database;
	storage: ObjectStorage;
	jobs: Pick<JobAdder, "add" | "remove">;
	runner(): BotRunner;
	computer(computer: string): Pick<ComputerProvider, "destroy">;
	stripe: StripeSettings;
	integration?: IntegrationProvider;
}

const STOP_WITHIN_MS = 60_000;
export const DELETION_RETRY_MS = 10 * 60_000;

export async function deleteAccount(config: DeletionConfig, accountId: string): Promise<DeletionReport | undefined> {
	await queueDeletion(config, accountId);
	await config.database.system("delete: close", (sql) => closeAccount(sql, accountId));
	const report = await tryDeletion(config, accountId);
	if (report) await config.jobs.remove(jobKeys.accountDelete(accountId));
	return report;
}

export async function finishDeletion(config: DeletionConfig, accountId: string): Promise<void> {
	if (!(await config.database.system("delete: confirmed?", (sql) => isDeleted(sql, accountId)))) return;
	if (!(await tryDeletion(config, accountId))) await queueDeletion(config, accountId);
}

const queueDeletion = (config: DeletionConfig, accountId: string) =>
	config.jobs.add(
		"account-delete",
		{ accountId },
		{ jobKey: jobKeys.accountDelete(accountId), runAt: new Date(Date.now() + DELETION_RETRY_MS) },
	);

async function tryDeletion(config: DeletionConfig, accountId: string): Promise<DeletionReport | undefined> {
	const { database } = config;
	try {
		await stopAccountBots(config, accountId);
		const composio = await revokeIntegrations(database, config.integration, accountId);
		const billing = await revokeBilling(database, config.stripe, accountId);
		const { rows } = await database.account(accountId, (sql) =>
			sql.query<{ computer: string }>("SELECT DISTINCT computer FROM computer_meta"),
		);
		for (const { computer } of rows) await config.computer(computer).destroy(computer);
		const r2Objects = await deleteAccountObjects(config.storage, accountId);
		const report = await database.system("delete: rows", (sql) => deleteAccountRows(sql, accountId));
		return { ...report, r2Objects, revoked: { ...report.revoked, composio, ...billing } };
	} catch (error) {
		console.error(`account ${accountId}: its deletion stopped and is tried again`, error);
		return undefined;
	}
}

async function stopAccountBots({ pool, runner }: DeletionConfig, accountId: string): Promise<void> {
	const { rows } = await inAccount(pool, accountId, (db) =>
		db.query<{ id: string }>("SELECT id FROM bots WHERE account_id = $1", [accountId]),
	);
	const deadline = Date.now() + STOP_WITHIN_MS;
	const free = (id: string) =>
		withLease(pool, topics.bot(id), { ttlMs: 5_000 }, async () => true).catch((error: unknown) => {
			if (error instanceof LeaseHeldError) return false;
			throw error;
		});
	await Promise.all(
		rows.map(async ({ id }) => {
			if (await free(id)) return;
			const stop = { kind: "stop" as const, requestId: crypto.randomUUID() };
			await wakeRun(pool, runner(), accountId, id, stop).catch(() => undefined);
			while (!(await free(id))) {
				if (Date.now() > deadline) throw new Error(`bot ${id} is still running; deletion stopped`);
				await new Promise((resolve) => setTimeout(resolve, 250));
			}
		}),
	);
}
