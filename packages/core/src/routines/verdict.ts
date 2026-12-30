import type { Sql } from "@heygofer/ports";
import { storedText } from "@heygofer/protocol";
import { meta, setMeta } from "../bots/bots.ts";

export type RunVerdict = { quiet: true } | { failed: string; unread?: string };

const UNREAD_REASON = "Could not check everything.";

export const FAIL_REASON_MAX = 300;

const keyOf = (requestId: string) => `routine_verdict:${requestId}`;
const readsOf = (requestId: string) => `routine_reads:${requestId}`;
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

export async function unreadApps(sql: Sql, botId: string, requestId: string): Promise<string | undefined> {
	const apps = (await failedReads(sql, botId, requestId)).map(([app]) => app).join(", ");
	return storedText(apps.slice(0, FAIL_REASON_MAX)) || undefined;
}

export const reasonForBot = (reason: string) =>
	reason.startsWith(UNREAD_REASON) ? UNREAD_REASON : reason.slice(0, 80);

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
): Promise<RunVerdict | undefined> {
	const verdict = await runVerdict(sql, botId, requestId);
	const failed = await failedReads(sql, botId, requestId);
	await sql.query("DELETE FROM bot_meta WHERE bot_id = $1 AND key IN ($2, $3)", [
		botId,
		keyOf(requestId),
		readsOf(requestId),
	]);
	const said = verdict ? "failed" in verdict : !silent;
	if (said || failed.length === 0) return verdict;
	const each = Math.max(20, Math.floor(FAIL_REASON_MAX / failed.length) - 2);
	const unread = storedText(
		failed
			.map(([app, reason]) => storedText(`${app}: ${reason}`.slice(0, each)))
			.join("; ")
			.slice(0, FAIL_REASON_MAX),
	);
	return { failed: `${UNREAD_REASON} ${unread}`, unread };
}
