import type { ComputerState } from "@heygofer/protocol";
import type { Sql } from "@heygofer/ports";
import { computerMeta, setComputerMeta } from "./computer-state.ts";

export type FailedJob = NonNullable<ComputerState["failed"]>;

export const SAVE_TRIES_MS = 60 * 60_000;

export const noteFailedJob = (sql: Sql, accountId: string, computer: string, failed: FailedJob): Promise<void> =>
	setComputerMeta(sql, accountId, computer, "job_failed", JSON.stringify(failed));

export async function failedJob(sql: Sql, computer: string): Promise<FailedJob | undefined> {
	const failed = await computerMeta(sql, computer, "job_failed");
	return failed === undefined ? undefined : (JSON.parse(failed) as FailedJob);
}

export async function forgetFailedJob(
	sql: Sql,
	accountId: string,
	computer: string,
	which: "job" | "sleep",
): Promise<void> {
	const failed = await failedJob(sql, computer);
	if (failed && (failed.action === "sleep") === (which === "sleep"))
		await setComputerMeta(sql, accountId, computer, "job_failed", undefined);
}

export async function noteSaved(sql: Sql, accountId: string, computer: string): Promise<void> {
	await setComputerMeta(sql, accountId, computer, "save_failing", undefined);
	await forgetFailedJob(sql, accountId, computer, "sleep");
}

export async function staysToSave(sql: Sql, accountId: string, computer: string, now: number): Promise<boolean> {
	const failing = JSON.parse((await computerMeta(sql, computer, "save_failing")) ?? "null") as {
		since: number;
		tried: number;
	} | null;
	const unused = failing && Number(await computerMeta(sql, computer, "last_active")) === failing.tried;
	const since = unused ? failing.since : now;
	if (now - since >= SAVE_TRIES_MS) return false;
	await setComputerMeta(sql, accountId, computer, "last_active", String(now));
	await setComputerMeta(sql, accountId, computer, "save_failing", JSON.stringify({ since, tried: now }));
	await noteFailedJob(sql, accountId, computer, { action: "sleep", at: now, emptied: false });
	return true;
}
