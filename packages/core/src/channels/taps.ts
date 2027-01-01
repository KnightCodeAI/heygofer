import type { Sql } from "@heygofer/ports";
import type { Card } from "@heygofer/protocol";
import type { CardTap, InboundMessage } from "./contract.ts";

export const YES_OR_NO = ["Yes", "No"] as const;

export const tapData = (card: string, choice: number) => `${choice}:${card}`;

export function readTap(data: string): Pick<InboundMessage, "text" | "tap"> {
	const [, choice, card] = /^(\d{1,2}):((?:apr_|card-)\S+)$/.exec(data) ?? [];
	return card ? { text: "", tap: { card, choice: Number(choice) } } : { text: data, tap: "bare" };
}

export interface TappedCard {
	botId: string;
	kind: "approval" | "question";
	words?: string;
}

export async function tappedCard(sql: Sql, tap: CardTap, now = Date.now()): Promise<TappedCard | undefined> {
	const { rows } = await sql.query<{ bot_id: string; card: Card | null; open: boolean }>(
		`SELECT bot_id, NULL::jsonb AS card, state = 'pending' AND expires_at > $2 AS open FROM approvals WHERE id = $1
			UNION ALL SELECT bot_id, entry->'card', entry->'card'->>'answer' IS NULL FROM host_entries
				WHERE id = $1 AND entry->'card'->>'type' = 'question'`,
		[tap.card, now],
	);
	const [row] = rows;
	if (!row) return undefined;
	const choices = row.card?.type === "question" ? row.card.choices : YES_OR_NO;
	const words = row.open ? choices[tap.choice] : undefined;
	return { botId: row.bot_id, kind: row.card ? "question" : "approval", ...(words ? { words } : {}) };
}
