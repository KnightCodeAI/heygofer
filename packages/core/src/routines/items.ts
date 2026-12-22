import type { Sql } from "@heygofer/ports";
import { jsonbText } from "@heygofer/protocol";
import { meta, setMeta } from "../bots/bots.ts";
import { redactSecrets } from "../memory/redact.ts";

export type ItemDecision = "reported" | "skipped";

export interface RoutineItem {
	key: string;
	decision: ItemDecision;
	note?: string;
}

export const ITEMS_KEPT_MS = 30 * 86_400_000;
export const ITEMS_PER_RUN = 100;
const KEY_MAX = 200;
const NOTE_MAX = 200;

const stagedKey = (requestId: string) => `routine_items:${requestId}`;

async function stagedItems(sql: Sql, botId: string, requestId: string): Promise<RoutineItem[]> {
	try {
		const parsed: unknown = JSON.parse((await meta(sql, botId, stagedKey(requestId))) || "[]");
		return Array.isArray(parsed)
			? (JSON.parse(jsonbText(parsed)) as RoutineItem[]).filter(
					(item): item is RoutineItem =>
						typeof item?.key === "string" &&
						item.key.length > 0 &&
						(item.decision === "reported" || item.decision === "skipped"),
				)
			: [];
	} catch {
		return [];
	}
}

export function itemProblem(item: { key: string; note?: string | undefined }): string | undefined {
	const key = item.key.trim();
	if (!key) return "an item needs a key";
	if (key.length > KEY_MAX) return `keep keys under ${KEY_MAX} characters (an id or a link, not the item's text)`;
	const written = `${key}\n${item.note ?? ""}`;
	if (redactSecrets(written) !== written) return "keys and notes cannot hold a password, code or a link with a login";
	return undefined;
}

export async function stageItems(
	sql: Sql,
	accountId: string,
	botId: string,
	requestId: string,
	items: readonly RoutineItem[],
): Promise<number | undefined> {
	const staged = new Map((await stagedItems(sql, botId, requestId)).map((item) => [item.key, item]));
	for (const item of items)
		staged.set(item.key.trim(), {
			key: item.key.trim(),
			decision: item.decision,
			...(item.note?.trim() ? { note: item.note.replace(/\s+/g, " ").trim().slice(0, NOTE_MAX) } : {}),
		});
	if (staged.size > ITEMS_PER_RUN) return undefined;
	await setMeta(sql, accountId, botId, stagedKey(requestId), JSON.stringify([...staged.values()]));
	return staged.size;
}

export async function settleRunItems(
	sql: Sql,
	accountId: string,
	botId: string,
	routineId: string,
	requestId: string,
	keep: boolean,
	now = Date.now(),
): Promise<number> {
	const staged = await stagedItems(sql, botId, requestId);
	await sql.query("DELETE FROM bot_meta WHERE bot_id = $1 AND key = $2", [botId, stagedKey(requestId)]);
	await sql.query("DELETE FROM routine_items WHERE routine_id = $1 AND decided_at < $2", [
		routineId,
		now - ITEMS_KEPT_MS,
	]);
	if (!keep || staged.length === 0) return 0;
	const { rows } = await sql.query<{ id: string }>("SELECT id FROM routines WHERE id = $1", [routineId]);
	if (rows.length === 0) return 0;
	for (const item of staged)
		await sql.query(
			`INSERT INTO routine_items (routine_id, account_id, key, decision, note, decided_at) VALUES ($1, $2, $3, $4, $5, $6)
			 ON CONFLICT (routine_id, key) DO UPDATE SET decision = excluded.decision, note = excluded.note, decided_at = excluded.decided_at`,
			[routineId, accountId, item.key, item.decision, item.note ?? null, now],
		);
	return staged.length;
}

export async function itemsSeen(
	sql: Sql,
	routineId: string,
	keys: readonly string[],
	now = Date.now(),
): Promise<Map<string, { decision: ItemDecision; note?: string; at: number }>> {
	const wanted = [...new Set(keys.map((key) => key.trim()).filter(Boolean))];
	if (wanted.length === 0) return new Map();
	const { rows } = await sql.query<{ key: string; decision: ItemDecision; note: string | null; decided_at: string }>(
		"SELECT key, decision, note, decided_at FROM routine_items WHERE routine_id = $1 AND key IN (SELECT jsonb_array_elements_text($2::jsonb)) AND decided_at >= $3",
		[routineId, JSON.stringify(wanted), now - ITEMS_KEPT_MS],
	);
	return new Map(
		rows.map((row) => [
			row.key,
			{ decision: row.decision, ...(row.note ? { note: row.note } : {}), at: Number(row.decided_at) },
		]),
	);
}

export function seenText(
	keys: readonly string[],
	seen: Map<string, { decision: ItemDecision; note?: string; at: number }>,
) {
	const day = (at: number) => new Date(at).toISOString().slice(0, 10);
	return [...new Set(keys.map((key) => key.trim()).filter(Boolean))]
		.map((key) => {
			const found = seen.get(key);
			return found
				? `- ${key}: ${found.decision} ${day(found.at)}${found.note ? ` (${found.note})` : ""}`
				: `- ${key}: new`;
		})
		.join("\n");
}
