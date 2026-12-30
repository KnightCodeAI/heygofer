import {
	closeAccount,
	deleteAccountRows,
	type DeletionReport,
	eachOf,
	revokeIntegrations,
	unfinishedDeletions,
} from "@heygofer/core/account";
import { isDeleted } from "@heygofer/core/auth";
import type { ComputerProvider } from "@heygofer/core/computers";
import type { AccountConnectors } from "@heygofer/core/connectors";
import { deleteAccountObjects } from "@heygofer/core/files";
import { inAccount, LeaseHeldError, topics, withLease } from "@heygofer/db";
import { type Database, type IntegrationProvider, jobKeys, type ObjectStorage } from "@heygofer/ports";
import type pg from "pg";
import type { AddJobOptions, JobAdder } from "../providers/jobs/graphile/index.ts";
import type { StripeSettings } from "../providers/payment-wallet/stripe/index.ts";
import type { BotRunner } from "../runs/runner.ts";
import { wakeRun } from "../runs/wake.ts";
import { revokeBilling } from "../bots/billing.ts";
import { withComputer } from "../bots/computers.ts";

export interface DeletionConfig {
	pool: pg.Pool;
	database: Database;
	storage: ObjectStorage;
	jobs: Pick<JobAdder, "add" | "remove">;
	runner(): BotRunner;
	computer(computer: string): Pick<ComputerProvider, "destroy">;
	stripe: StripeSettings;
	connectors(accountId: string): AccountConnectors;
	integration?: IntegrationProvider;
	answerWithinMs?: number;
}

const STOP_WITHIN_MS = 60_000;
export const DELETION_RETRY_MS = 10 * 60_000;
const ANSWER_WITHIN_MS = 30_000;
const SWEPT_AFTER_MS = 60 * 60_000;
const NEVER_GIVES_UP = 32_767;

export async function deleteAccount(config: DeletionConfig, accountId: string): Promise<DeletionReport | undefined> {
	await queueDeletion(config, accountId, { runAt: new Date(Date.now() + DELETION_RETRY_MS) });
	await config.database.system("delete: close", (sql) => closeAccount(sql, accountId));
	const pass = tryDeletion(config, accountId).then(
		async (report) => {
			await config.jobs
				.remove(jobKeys.accountDelete(accountId))
				.catch((error: unknown) =>
					console.error(`account ${accountId}: its deletion job was left, and finds nothing`, error),
				);
			return report;
		},
		(error: unknown) =>
			void console.error(`account ${accountId}: its deletion stopped, and its job finishes it`, error),
	);
	const late = Promise.withResolvers<undefined>();
	const timer = setTimeout(late.resolve, config.answerWithinMs ?? ANSWER_WITHIN_MS);
	return Promise.race([pass, late.promise]).finally(() => clearTimeout(timer));
}

export async function finishDeletion(config: DeletionConfig, accountId: string): Promise<void> {
	if (!(await config.database.system("delete: confirmed?", (sql) => isDeleted(sql, accountId)))) return;
	await config.database.system("delete: close", (sql) => closeAccount(sql, accountId));
	await tryDeletion(config, accountId).catch((error: unknown) => {
		console.error(`account ${accountId}: its deletion stopped, and is tried again later`, error);
		throw error;
	});
}

export async function sweepDeletions(config: Pick<DeletionConfig, "database" | "jobs">): Promise<number> {
	const unfinished = await config.database.system("delete: unfinished", (sql) =>
		unfinishedDeletions(sql, Date.now() - SWEPT_AFTER_MS),
	);
	for (const accountId of unfinished) await queueDeletion(config, accountId, { onlyIfMissing: true });
	return unfinished.length;
}

const queueDeletion = (
	config: Pick<DeletionConfig, "jobs">,
	accountId: string,
	when: Pick<AddJobOptions, "runAt" | "onlyIfMissing">,
) =>
	config.jobs.add(
		"account-delete",
		{ accountId },
		{ jobKey: jobKeys.accountDelete(accountId), maxAttempts: NEVER_GIVES_UP, ...when },
	);

async function tryDeletion(config: DeletionConfig, accountId: string): Promise<DeletionReport> {
	const { database } = config;
	let revoked = { composio: 0, stripe: 0 };
	const steps = [
		async () => void (revoked = { ...revoked, ...(await revokeBilling(database, config.stripe, accountId)) }),
		() => stopAccountBots(config, accountId),
		() => config.connectors(accountId).servers().signOutAll(),
		async () => void (revoked.composio = await revokeIntegrations(database, config.integration, accountId)),
		() => destroyComputers(config, accountId),
	];
	await eachOf(steps, (step) => step()).catch((error: unknown) => {
		throw new Error(`account ${accountId}: its deletion stopped: ${(error as Error).message}`, { cause: error });
	});
	const r2Objects = await deleteAccountObjects(config.storage, accountId);
	const report = await database.system("delete: rows", (sql) => deleteAccountRows(sql, accountId));
	return { ...report, r2Objects, revoked: { ...report.revoked, ...revoked } };
}

async function destroyComputers(config: DeletionConfig, accountId: string): Promise<void> {
	const { rows } = await config.database.account(accountId, (sql) =>
		sql.query<{ computer: string }>("SELECT DISTINCT computer FROM computer_meta WHERE account_id = $1", [accountId]),
	);
	await eachOf(rows, ({ computer }) =>
		withComputer(config, computer, () => config.computer(computer).destroy(computer)),
	);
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
				if (Date.now() > deadline) throw new Error(`bot ${id} is still running`);
				await new Promise((resolve) => setTimeout(resolve, 250));
			}
		}),
	);
}
