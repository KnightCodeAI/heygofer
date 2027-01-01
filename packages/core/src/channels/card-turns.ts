import type { Sql } from "@heygofer/ports";
import { meta } from "../bots/bots.ts";

export interface CardTurn {
	current: boolean;
	marks: Record<string, string>;
	chain?: { hop: number; intent: string };
}

const PREFIX = "card_turn:";

const keyOf = (card: string) => `${PREFIX}${card}`;

export async function readCardTurn(sql: Sql, botId: string, card: string): Promise<CardTurn | undefined> {
	const value = await meta(sql, botId, keyOf(card));
	return value === undefined ? undefined : (JSON.parse(value) as CardTurn);
}

export async function cardTurn(sql: Sql, botId: string, card: string): Promise<CardTurn | undefined> {
	const { rows } = await sql.query<{ value: string }>(
		"SELECT value FROM bot_meta WHERE bot_id = $1 AND key = $2 FOR UPDATE",
		[botId, keyOf(card)],
	);
	return rows[0] && (JSON.parse(rows[0].value) as CardTurn);
}

export async function currentCardTurns(sql: Sql, botId: string): Promise<{ card: string; turn: CardTurn }[]> {
	const { rows } = await sql.query<{ key: string; value: string }>(
		'SELECT key, value FROM bot_meta WHERE bot_id = $1 AND starts_with(key, $2) ORDER BY key COLLATE "C" FOR UPDATE',
		[botId, PREFIX],
	);
	return rows
		.map(({ key, value }) => ({ card: key.slice(PREFIX.length), turn: JSON.parse(value) as CardTurn }))
		.filter(({ turn }) => turn.current);
}

export async function saveCardTurn(
	sql: Sql,
	accountId: string,
	botId: string,
	card: string,
	turn: CardTurn,
): Promise<void> {
	await sql.query(
		"INSERT INTO bot_meta (account_id, bot_id, key, value) VALUES ($1, $2, $3, $4) ON CONFLICT (bot_id, key) DO UPDATE SET value = excluded.value",
		[accountId, botId, keyOf(card), JSON.stringify(turn)],
	);
}

export async function forgetCardTurns(sql: Sql, botId: string, cards: readonly string[]): Promise<void> {
	await sql.query(
		`DELETE FROM bot_meta WHERE bot_id = $1 AND key IN (
			SELECT key FROM bot_meta WHERE bot_id = $1 AND key = ANY(ARRAY(SELECT jsonb_array_elements_text($2::jsonb)))
			ORDER BY key COLLATE "C" FOR UPDATE)`,
		[botId, JSON.stringify(cards.map(keyOf))],
	);
}
