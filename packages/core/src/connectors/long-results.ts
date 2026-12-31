import { defineTool, type ToolRegistration } from "@knightcode/durable";
import type { Sql } from "@heygofer/ports";
import { num, obj, opt, str } from "@knightcode/schema";
import { endOfPart, RESULT_ROOM } from "../web/output-size.ts";
import { readOnLine } from "../web/outside-fence.ts";
import { ownWords, withOwnWords } from "../web/own-words.ts";

export const RESULT_SHOWN = RESULT_ROOM.chars;
const KEPT_MAX = 2_000_000;
export const RESULT_KEEP_MS = 24 * 60 * 60_000;
const KEPT_PER_BOT = 5;
const PREFIX = "long_result:";

export interface ShownResult {
	text: string;
	told?: string;
}

interface Kept {
	text: string;
	at: number;
	length: number;
}

export async function shownResult(
	sql: Sql,
	accountId: string,
	botId: string,
	id: string,
	text: string,
	now = Date.now(),
): Promise<ShownResult> {
	const end = endOfPart(text);
	if (end === text.length) return { text };
	const kept: Kept = { text: text.slice(0, KEPT_MAX), at: now, length: text.length };
	await sql.query(
		"INSERT INTO bot_meta (account_id, bot_id, key, value) VALUES ($1, $2, $3, $4) ON CONFLICT (bot_id, key) DO UPDATE SET value = excluded.value",
		[accountId, botId, `${PREFIX}${id}`, JSON.stringify(kept)],
	);
	const { rows } = await sql.query<{ key: string; value: string }>(
		"SELECT key, value FROM bot_meta WHERE bot_id = $1 AND key LIKE $2",
		[botId, `${PREFIX}%`],
	);
	const ages = rows
		.map((row) => ({ key: row.key, at: (JSON.parse(row.value) as Kept).at }))
		.sort((a, b) => b.at - a.at);
	const stale = ages
		.filter((row, index) => index >= KEPT_PER_BOT || now - row.at > RESULT_KEEP_MS)
		.map((row) => row.key);
	for (const key of stale) await sql.query("DELETE FROM bot_meta WHERE bot_id = $1 AND key = $2", [botId, key]);
	return { text: text.slice(0, end), told: readOnLine(id, end, text.length) };
}

export async function dropOldResults(sql: Sql, botId: string, now = Date.now()): Promise<void> {
	await sql.query(
		'DELETE FROM bot_meta WHERE bot_id = $1 AND key LIKE $2 AND substring(value from \'"at":([0-9]+),"length":[0-9]+}$\')::bigint < $3',
		[botId, `${PREFIX}%`, now - RESULT_KEEP_MS],
	);
}

export async function readKeptResult(
	sql: Sql,
	botId: string,
	id: string,
	offset: number | undefined,
	now = Date.now(),
): Promise<ShownResult & { isError?: boolean }> {
	const { rows } = await sql.query<{ value: string }>("SELECT value FROM bot_meta WHERE bot_id = $1 AND key = $2", [
		botId,
		`${PREFIX}${id}`,
	]);
	const kept = rows[0] ? (JSON.parse(rows[0].value) as Kept) : undefined;
	if (!kept || now - kept.at > RESULT_KEEP_MS)
		return { text: "That result is no longer kept. Call the tool again for a fresh one.", isError: true };
	const start = offset === undefined ? endOfPart(kept.text) : Math.max(0, Math.floor(offset));
	if (start >= kept.text.length)
		return {
			text:
				kept.length > kept.text.length
					? `Only the first ${kept.text.length} characters of this result were kept; ask the app for a narrower result (a filter or a page).`
					: `The result has ${kept.length} characters; offset ${start} is past its end.`,
			isError: true,
		};
	const rest = kept.text.slice(start);
	const text = rest.slice(0, endOfPart(rest));
	const end = start + text.length;
	return {
		text,
		told:
			end < kept.text.length
				? readOnLine(id, end, kept.length)
				: kept.length > end
					? `…(only the first ${end} of ${kept.length} characters were kept; ask the app for a narrower result for the rest.)`
					: "…(end of the result.)",
	};
}

export const resultOutput = ({ text, told }: ShownResult) =>
	withOwnWords({ output: [{ type: "text" as const, text }] }, told ? { after: told } : {});

export function readResultTool(
	read: (id: string, offset: number | undefined) => Promise<ShownResult & { isError?: boolean }>,
) {
	return defineTool({
		name: "read_result",
		description: "Read more of a long app result that was cut: the id and offset come from the line where it was cut.",
		deferred: true,
		parameters: obj({ id: str(), offset: opt(num()) }),
		execute: async ({ id, offset }) => {
			const result = await read(id.trim(), offset);
			return result.isError ? ownWords(result.text) : resultOutput(result);
		},
	}) as ToolRegistration;
}
