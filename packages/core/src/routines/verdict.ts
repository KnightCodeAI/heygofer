import type { Sql } from "@heygofer/ports";
import { storedText } from "@heygofer/protocol";
import { meta, setMeta } from "../bots/bots.ts";

export type RunVerdict = { quiet: true } | { failed: string; tell?: true } | { note: string };

const UNREAD_REASON = "Could not check everything.";
const UNDONE_REASON = "Could not do everything.";

export const FAIL_REASON_MAX = 300;

const keyOf = (requestId: string) => `routine_verdict:${requestId}`;
const readsOf = (requestId: string) => `routine_reads:${requestId}`;
const writesOf = (requestId: string) => `routine_writes:${requestId}`;
const reasonOf = (text: string) => storedText(text.replace(/\s+/g, " ").trim().slice(0, FAIL_REASON_MAX));

export async function noteAppRead(
	sql: Sql,
	accountId: string,
	botId: string,
	requestId: string,
	app: string,
	failure?: string,
): Promise<void> {
	const [first, second] = failure === undefined ? ["bot_meta", "excluded"] : ["excluded", "bot_meta"];
	await sql.query(
		`INSERT INTO bot_meta (account_id, bot_id, key, value) VALUES ($1, $2, $3, $4) ON CONFLICT (bot_id, key) DO UPDATE SET value = (${first}.value::jsonb || ${second}.value::jsonb)::text`,
		[
			accountId,
			botId,
			readsOf(requestId),
			JSON.stringify({ [reasonOf(app)]: failure === undefined ? "" : reasonOf(failure) || "no reason given" }),
		],
	);
}

async function failedReads(sql: Sql, botId: string, requestId: string): Promise<[app: string, reason: string][]> {
	const reads = JSON.parse((await meta(sql, botId, readsOf(requestId))) || "{}") as Record<string, string>;
	return Object.entries(reads).filter(([, reason]) => reason);
}

type FailedWrite = { what: string; why: string };

export async function noteAppWrite(
	sql: Sql,
	accountId: string,
	botId: string,
	requestId: string,
	{ tool, what }: { tool: string; what: string },
	failure?: string,
): Promise<void> {
	await sql.query(
		"INSERT INTO bot_meta (account_id, bot_id, key, value) VALUES ($1, $2, $3, $4) ON CONFLICT (bot_id, key) DO UPDATE SET value = (bot_meta.value::jsonb || excluded.value::jsonb)::text",
		[
			accountId,
			botId,
			writesOf(requestId),
			JSON.stringify({
				[reasonOf(tool)]:
					failure === undefined
						? null
						: ({ what: reasonOf(what), why: reasonOf(failure) || "no reason given" } satisfies FailedWrite),
			}),
		],
	);
}

async function failedWrites(sql: Sql, botId: string, requestId: string): Promise<FailedWrite[]> {
	const writes = JSON.parse((await meta(sql, botId, writesOf(requestId))) || "{}") as Record<
		string,
		FailedWrite | null
	>;
	return Object.values(writes).filter((write) => write !== null);
}

export async function unfinishedWork(sql: Sql, botId: string, requestId: string): Promise<string | undefined> {
	const named = (names: string[]) => storedText(names.join(", ").slice(0, FAIL_REASON_MAX));
	const undone = await failedWrites(sql, botId, requestId);
	if (undone.length > 0) return `could not do this: ${named(undone.map((write) => write.what))}`;
	const unread = await failedReads(sql, botId, requestId);
	return unread.length > 0 ? `could not read ${named(unread.map(([app]) => app))}` : undefined;
}

export const reasonForBot = (reason: string) =>
	[UNREAD_REASON, UNDONE_REASON].find((said) => reason.startsWith(said)) ?? reason.slice(0, 80);

function reasons(lead: string, failures: FailedWrite[]): string {
	const each = Math.max(20, Math.floor(FAIL_REASON_MAX / failures.length) - 2);
	const said = failures.map(({ what, why }) => storedText(`${what}: ${why}`.slice(0, each))).join("; ");
	return `${lead} ${storedText(said.slice(0, FAIL_REASON_MAX))}`;
}

export async function runVerdict(sql: Sql, botId: string, requestId: string): Promise<RunVerdict | undefined> {
	const saved = await meta(sql, botId, keyOf(requestId));
	return saved ? (JSON.parse(saved) as RunVerdict) : undefined;
}

export async function setRunVerdict(
	sql: Sql,
	accountId: string,
	botId: string,
	requestId: string,
	verdict: RunVerdict,
): Promise<RunVerdict> {
	const current = await runVerdict(sql, botId, requestId);
	const kept =
		current && "failed" in current && "quiet" in verdict
			? current
			: "failed" in verdict
				? { failed: reasonOf(verdict.failed) }
				: verdict;
	await setMeta(sql, accountId, botId, keyOf(requestId), JSON.stringify(kept));
	return kept;
}

export async function takeRunVerdict(
	sql: Sql,
	botId: string,
	requestId: string,
	silent: boolean,
	stopped = false,
): Promise<RunVerdict | undefined> {
	const verdict = await runVerdict(sql, botId, requestId);
	const undone = await failedWrites(sql, botId, requestId);
	const unread = (await failedReads(sql, botId, requestId)).map(([what, why]) => ({ what, why }));
	await sql.query("DELETE FROM bot_meta WHERE bot_id = $1 AND key IN ($2, $3, $4)", [
		botId,
		keyOf(requestId),
		readsOf(requestId),
		writesOf(requestId),
	]);
	if (stopped || (verdict && "failed" in verdict)) return verdict;
	if (!verdict && !silent) return undone.length > 0 ? { note: reasons(UNDONE_REASON, undone) } : undefined;
	const failed = [...undone, ...unread];
	if (failed.length === 0) return verdict;
	return { failed: reasons(undone.length > 0 ? UNDONE_REASON : UNREAD_REASON, failed), tell: true };
}
