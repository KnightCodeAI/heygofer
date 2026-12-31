import { clearOutside, markOutside, type OutsideSource } from "@heygofer/core/approvals";
import { meta, setMeta } from "@heygofer/core/bots";
import { type CardTurn, cardTurn, currentCardTurns, saveCardTurn } from "@heygofer/core/channels";
import type { Sql } from "@heygofer/ports";

export const RUN_KEY = "current-run";

export const OTHERS_KEY = "current-run:others";

export const COMPUTER_ALLOWED_KEY = "current-run:computer";

export const MARKED_UNTIL = "marked_until";

export type Chain = NonNullable<CardTurn["chain"]>;

export async function markFromOthers(sql: Sql, accountId: string, botId: string, source: OutsideSource): Promise<void> {
	await markOutside(sql, accountId, botId, RUN_KEY, source);
	await markOutside(sql, accountId, botId, OTHERS_KEY, source);
}

async function marksOf(sql: Sql, botId: string): Promise<Record<string, OutsideSource>> {
	const { rows } = await sql.query<{ run_id: string; source: OutsideSource }>(
		"SELECT run_id, source FROM provenance WHERE bot_id = $1 AND run_id IN ($2, $3, $4)",
		[botId, RUN_KEY, OTHERS_KEY, COMPUTER_ALLOWED_KEY],
	);
	return Object.fromEntries(rows.map((row) => [row.run_id, row.source]));
}

function together(...turns: CardTurn["marks"][]): CardTurn["marks"] {
	const { [COMPUTER_ALLOWED_KEY]: allowed, ...marks }: CardTurn["marks"] = Object.assign({}, ...turns);
	const everyAllowed = turns.every((turn) => !turn[OTHERS_KEY] || turn[COMPUTER_ALLOWED_KEY]);
	return allowed && everyAllowed ? { ...marks, [COMPUTER_ALLOWED_KEY]: allowed } : marks;
}

export async function chainOf(sql: Sql, botId: string): Promise<Chain | undefined> {
	const hop = Number((await meta(sql, botId, "chain_hop")) || 0);
	const intent = await meta(sql, botId, "chain_intent");
	return hop > 0 && intent ? { hop, intent } : undefined;
}

export async function setChain(sql: Sql, accountId: string, botId: string, chain: Chain | undefined): Promise<void> {
	if (!chain) {
		await sql.query("DELETE FROM bot_meta WHERE bot_id = $1 AND key IN ('chain_hop', 'chain_intent')", [botId]);
		return;
	}
	await setMeta(sql, accountId, botId, "chain_hop", String(chain.hop));
	await setMeta(sql, accountId, botId, "chain_intent", chain.intent);
}

export async function keepForCards(
	sql: Sql,
	accountId: string,
	botId: string,
	cards: readonly string[],
	chain: Chain | undefined,
): Promise<void> {
	const marks = await marksOf(sql, botId);
	for (const card of cards.toSorted()) {
		const before = await cardTurn(sql, botId, card);
		const [deepest] = [chain, before?.chain].filter((one) => one !== undefined).sort((a, b) => b.hop - a.hop);
		await saveCardTurn(sql, accountId, botId, card, {
			current: true,
			marks: together(marks, before?.marks ?? {}),
			...(deepest ? { chain: deepest } : {}),
		});
	}
}

export async function keepForPressedCards(
	sql: Sql,
	accountId: string,
	botId: string,
	cards: readonly string[],
): Promise<void> {
	for (const card of cards.toSorted())
		if (!(await cardTurn(sql, botId, card)))
			await saveCardTurn(sql, accountId, botId, card, { current: false, marks: {} });
}

export async function clearMarks(sql: Sql, accountId: string, botId: string, until: number | undefined): Promise<void> {
	const marks = await marksOf(sql, botId);
	for (const { card, turn } of await currentCardTurns(sql, botId))
		await saveCardTurn(sql, accountId, botId, card, {
			...turn,
			current: false,
			marks: together(marks, turn.marks),
		});
	if (marks[RUN_KEY] && until !== undefined) await setMeta(sql, accountId, botId, MARKED_UNTIL, String(until));
	await clearOutside(sql, botId, [RUN_KEY, OTHERS_KEY, COMPUTER_ALLOWED_KEY]);
}

export async function goOnAfterCard(sql: Sql, accountId: string, botId: string, card: string): Promise<void> {
	const turn = await cardTurn(sql, botId, card);
	if (!turn) return;
	const marks = together(await marksOf(sql, botId), turn.marks);
	await clearOutside(sql, botId, [COMPUTER_ALLOWED_KEY]);
	for (const [key, source] of Object.entries(marks))
		await markOutside(sql, accountId, botId, key, source as OutsideSource);
	await saveCardTurn(sql, accountId, botId, card, { ...turn, current: true });
	const { rows } = await sql.query(
		`SELECT 1 FROM actions a JOIN approvals p ON p.id = a.approval_id
			WHERE a.id = $1 AND a.bot_id = $2 AND a.intent ->> 'tool' = 'computer.use'
				AND a.state <> 'failed' AND p.state = 'allowed'`,
		[card, botId],
	);
	if (rows.length > 0) await markOutside(sql, accountId, botId, COMPUTER_ALLOWED_KEY, "web");
}
