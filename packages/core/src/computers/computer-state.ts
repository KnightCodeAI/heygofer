import type { Sql } from "@heygofer/ports";
import { AccountState } from "../account/index.ts";

export const IDLE_MS = 10 * 60_000;
export const BLOCK_MS = 5 * 60_000;
export const HOLD_TTL_MS = 15 * 60_000;
export const MAX_AWAKE_MS = 2 * 60 * 60_000;
export const SAVE_AGAIN_MS = 10 * 60_000;
export const UNSAVED_MS = 24 * 60 * 60_000;
export const LAST_TRIES_MS = 60 * 60_000;

export type HoldKind = "run" | "control" | "viewer";
export type ComputerState = "stopped" | "running" | "maintenance";
export type SleepReason = "idle" | "spending_limit" | "uptime" | "provider";
export type UnsavedReason = SleepReason | "stopped";

export interface Hold {
	id: string;
	botId: string;
	kind: HoldKind;
	expiresAt: number;
}

export async function computerMeta(sql: Sql, computer: string, key: string): Promise<string | undefined> {
	const { rows } = await sql.query<{ value: string }>(
		"SELECT value FROM computer_meta WHERE computer = $1 AND key = $2",
		[computer, key],
	);
	return rows[0]?.value;
}

export async function setComputerMeta(
	sql: Sql,
	accountId: string,
	computer: string,
	key: string,
	value: string | undefined,
): Promise<void> {
	if (value === undefined) {
		await sql.query("DELETE FROM computer_meta WHERE computer = $1 AND key = $2", [computer, key]);
		return;
	}
	await sql.query(
		"INSERT INTO computer_meta (account_id, computer, key, value) VALUES ($1, $2, $3, $4) ON CONFLICT (computer, key) DO UPDATE SET value = excluded.value",
		[accountId, computer, key, value],
	);
}

export async function computerState(sql: Sql, computer: string): Promise<ComputerState> {
	return ((await computerMeta(sql, computer, "state")) as ComputerState | undefined) ?? "stopped";
}

export async function lastBotOf(sql: Sql, accountId: string, computer: string): Promise<string | undefined> {
	const { rows } = await sql.query<{ id: string }>(
		"SELECT id FROM bots ORDER BY id = $1 DESC, sort_order, created_at",
		[(await computerMeta(sql, computer, "last_bot")) ?? ""],
	);
	const { bots } = await new AccountState(sql, accountId).sidebar();
	return (rows.find(({ id }) => !bots[id]?.archived) ?? rows[0])?.id;
}

export async function holdsOf(sql: Sql, computer: string): Promise<Hold[]> {
	const { rows } = await sql.query<{ id: string; bot_id: string; kind: HoldKind; expires_at: string }>(
		"SELECT id, bot_id, kind, expires_at FROM computer_holds WHERE computer = $1",
		[computer],
	);
	return rows.map((row) => ({ id: row.id, botId: row.bot_id, kind: row.kind, expiresAt: Number(row.expires_at) }));
}

export async function addHold(
	sql: Sql,
	accountId: string,
	computer: string,
	botId: string,
	kind: HoldKind,
	now: number,
	ttlMs = HOLD_TTL_MS,
): Promise<string> {
	const id = `hold_${crypto.randomUUID()}`;
	await sql.query(
		"INSERT INTO computer_holds (id, account_id, computer, bot_id, kind, expires_at) VALUES ($1, $2, $3, $4, $5, $6)",
		[id, accountId, computer, botId, kind, now + ttlMs],
	);
	await setComputerMeta(sql, accountId, computer, "last_active", String(now));
	await setComputerMeta(sql, accountId, computer, "last_bot", botId);
	if (kind !== "viewer") await setComputerMeta(sql, accountId, computer, "save_given_up", undefined);
	return id;
}

export async function renewHold(
	sql: Sql,
	accountId: string,
	computer: string,
	holdId: string,
	now: number,
): Promise<boolean> {
	const { rowCount } = await sql.query("UPDATE computer_holds SET expires_at = $1 WHERE id = $2", [
		now + HOLD_TTL_MS,
		holdId,
	]);
	await setComputerMeta(sql, accountId, computer, "last_active", String(now));
	return rowCount === 1;
}

export async function dropHold(
	sql: Sql,
	accountId: string,
	computer: string,
	holdId: string,
	now: number,
): Promise<void> {
	await sql.query("DELETE FROM computer_holds WHERE id = $1", [holdId]);
	await setComputerMeta(sql, accountId, computer, "last_active", String(now));
}

export const SAVE_UNREADABLE =
	"The computer's last save can't be read, so it can't start. The owner can choose Reset computer in the Computer tab: it goes back to an older save that can be read, or starts empty when there is none.";

export const NOT_RESET =
	"The computer was not reset, because its files could not be looked up in storage. Its saves are kept. Try again later.";

export const NOT_SAVED = `The computer could not be saved, so it stays awake and tries again every ${SAVE_AGAIN_MS / 60_000} minutes while nobody uses it. If no save works within ${UNSAVED_MS / 3_600_000} hours of the first failure, it goes to sleep the next time it is idle, and the work since its last save is lost.`;

export const NOT_STOPPED = `The computer could not be saved, so it did not stop. It tries again within ${SAVE_AGAIN_MS / 60_000} minutes once nobody uses it. If that fails too, it goes to sleep, and the work since its last save is lost.`;

const WORK_LOST = "The computer stopped without a save. The work since its last save is lost.";

const WORK_LOST_EARLIER =
	"Earlier the computer stopped without a save, and you could not be told then. The work between that stop and the save before it is lost.";

const lockMark = (sql: Sql, computer: string) =>
	sql.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`computer-mark:${computer}`]);

export async function noteUnfilled(sql: Sql, accountId: string, computer: string, attempt: string): Promise<void> {
	await lockMark(sql, computer);
	await setComputerMeta(sql, accountId, computer, "unfilled", attempt);
}

export async function noteRunning(sql: Sql, accountId: string, computer: string): Promise<boolean> {
	await lockMark(sql, computer);
	if ((await computerMeta(sql, computer, "unfilled")) !== undefined) return false;
	await setComputerMeta(sql, accountId, computer, "state", "running");
	await setComputerMeta(sql, accountId, computer, "save_given_up", undefined);
	return true;
}

export async function noteFilled(sql: Sql, accountId: string, computer: string, attempt: string): Promise<void> {
	await sql.query("DELETE FROM computer_meta WHERE computer = $1 AND key = 'unfilled' AND value = $2", [
		computer,
		attempt,
	]);
	await setComputerMeta(sql, accountId, computer, "save_unreadable", undefined);
	await forgetTries(sql, computer);
}

export const saveAgainAt = async (sql: Sql, computer: string): Promise<number> =>
	Number((await computerMeta(sql, computer, "save_again_at")) ?? 0);

const forgetTries = (sql: Sql, computer: string) =>
	sql.query("DELETE FROM computer_meta WHERE computer = $1 AND key IN ('save_again_at', 'save_given_up')", [computer]);

const forgetSavedSince = (sql: Sql, computer: string) =>
	sql.query(
		`DELETE FROM computer_meta WHERE computer = $1 AND key IN ('unsaved_since', 'save_again_at', 'save_given_up')
			AND EXISTS (SELECT 1 FROM computer_saves s JOIN computer_meta m ON m.computer = s.computer AND m.key = 'unsaved_since'
				WHERE s.computer = $1 AND s.state = 'completed' AND s.completed_at > m.value::bigint)`,
		[computer],
	);

const isLongAgo = (due: number, lost: string | undefined, now: number) =>
	due === 0 && lost !== undefined && now - Number(lost) >= UNSAVED_MS;

export async function noteUnsaved(
	sql: Sql,
	accountId: string,
	computer: string,
	reason: UnsavedReason,
	now: number,
): Promise<{ stays: boolean; begins: boolean; first: boolean; lastTry: boolean }> {
	await forgetSavedSince(sql, computer);
	const due = await saveAgainAt(sql, computer);
	const lost = await computerMeta(sql, computer, "lost_at");
	const failing = isLongAgo(due, lost, now) ? undefined : await computerMeta(sql, computer, "unsaved_since");
	const first = failing === undefined;
	const inTime = now - Number(failing ?? now) < UNSAVED_MS;
	if (first)
		await setComputerMeta(sql, accountId, computer, "unsaved_since", reason === "provider" ? undefined : String(now));
	const givenUp = due !== 0 && (await computerMeta(sql, computer, "save_given_up")) === String(due);
	const oneMore = !givenUp && (now < due || now - due >= LAST_TRIES_MS);
	const stays = reason !== "provider" && reason !== "spending_limit" && (inTime || oneMore);
	const again = now < due ? due : now + SAVE_AGAIN_MS;
	await setComputerMeta(sql, accountId, computer, "save_again_at", String(stays ? again : now));
	if (!stays) await setComputerMeta(sql, accountId, computer, "save_given_up", String(now));
	return { stays, begins: inTime && due === 0, first, lastTry: !inTime };
}

export async function noteUnsavable(sql: Sql, accountId: string, computer: string, now: number): Promise<void> {
	await forgetSavedSince(sql, computer);
	if (isLongAgo(await saveAgainAt(sql, computer), await computerMeta(sql, computer, "lost_at"), now))
		await setComputerMeta(sql, accountId, computer, "unsaved_since", undefined);
	await setComputerMeta(sql, accountId, computer, "save_again_at", String(now));
}

export async function noteSaved(sql: Sql, accountId: string, computer: string): Promise<{ failed: boolean }> {
	const failed = (await computerMeta(sql, computer, "unsaved_since")) !== undefined;
	await setComputerMeta(sql, accountId, computer, "unsaved_since", undefined);
	await forgetTries(sql, computer);
	return { failed };
}

export async function lossToTell(
	sql: Sql,
	computer: string,
	now: number,
): Promise<{ text: string; push: boolean } | undefined> {
	await forgetSavedSince(sql, computer);
	const lost = (await saveAgainAt(sql, computer)) !== 0;
	const untold = (await computerMeta(sql, computer, "loss_untold")) !== undefined;
	if (!lost && !untold) return undefined;
	return {
		text: [...(untold ? [WORK_LOST_EARLIER] : []), ...(lost ? [WORK_LOST] : [])].join(" "),
		push: now - Number((await computerMeta(sql, computer, "loss_pushed_at")) ?? 0) >= UNSAVED_MS,
	};
}

export async function noteLoss(
	sql: Sql,
	accountId: string,
	computer: string,
	{ told, push, now }: { told: boolean; push: boolean; now: number },
): Promise<void> {
	const due = await saveAgainAt(sql, computer);
	if (due !== 0) await setComputerMeta(sql, accountId, computer, "lost_at", String(Math.min(due, now)));
	if (told && push) await setComputerMeta(sql, accountId, computer, "loss_pushed_at", String(now));
	await setComputerMeta(sql, accountId, computer, "loss_untold", told ? undefined : "yes");
	await forgetTries(sql, computer);
}

export async function nextDue(sql: Sql, computer: string, idleMs: number, now: number): Promise<number | undefined> {
	if ((await computerState(sql, computer)) !== "running") return undefined;
	const holds = await holdsOf(sql, computer);
	const block = await computerMeta(sql, computer, "block");
	const times = [
		...(block ? [(JSON.parse(block) as { endsAt: number }).endsAt] : []),
		...(holds.length === 0
			? [
					Math.max(
						Number((await computerMeta(sql, computer, "last_active")) ?? now) + idleMs,
						await saveAgainAt(sql, computer),
					),
				]
			: []),
		...holds.map((hold) => hold.expiresAt),
	];
	return Math.min(...times);
}

export async function holdsComputer(sql: Sql, computer: string, botId: string): Promise<boolean> {
	if ((await computerState(sql, computer)) !== "running") return false;
	return (await holdsOf(sql, computer)).some((hold) => hold.botId === botId);
}
