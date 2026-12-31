import type { Sql } from "@heygofer/ports";
import { preparationSettings } from "./settings.ts";

export interface Prices {
	input: number;
	output: number;
	cacheRead?: number;
	cacheWrite?: number;
	tiers?: readonly { input: number; output: number; cacheRead?: number; cacheWrite?: number }[];
}

export interface Reservation {
	month: string;
	usd: number;
}

export const monthOf = (at = Date.now()) => new Date(at).toISOString().slice(0, 7);

export function maxRequestCost(prices: Prices, inputChars: number, maxOutputTokens: number): number {
	const rates = [prices, ...(prices.tiers ?? [])];
	const input = Math.max(...rates.map((rate) => Math.max(rate.input, rate.cacheWrite ?? 0)));
	const output = Math.max(...rates.map((rate) => rate.output));
	return (inputChars * input + maxOutputTokens * output) / 1_000_000;
}

export async function reserveSpend(
	sql: Sql,
	accountId: string,
	usd: number,
	now = Date.now(),
): Promise<Reservation | undefined> {
	const month = monthOf(now);
	await sql.query("INSERT INTO nudge_spend (account_id, month) VALUES ($1, $2) ON CONFLICT DO NOTHING", [
		accountId,
		month,
	]);
	const { rows } = await sql.query<{ reserved: string; spent: string }>(
		"SELECT reserved, spent FROM nudge_spend WHERE account_id = $1 AND month = $2 FOR UPDATE",
		[accountId, month],
	);
	const settings = await preparationSettings(sql, accountId);
	if (settings.paused) return undefined;
	if (usd > 0 && Number(rows[0]!.reserved) + Number(rows[0]!.spent) + usd > settings.allowanceUsd) return undefined;
	await sql.query("UPDATE nudge_spend SET reserved = reserved + $3 WHERE account_id = $1 AND month = $2", [
		accountId,
		month,
		usd,
	]);
	return { month, usd };
}

export async function settleSpend(
	sql: Sql,
	accountId: string,
	reservation: Reservation,
	costUsd: number,
): Promise<void> {
	await sql.query(
		"UPDATE nudge_spend SET reserved = GREATEST(0, reserved - $3), spent = spent + $4 WHERE account_id = $1 AND month = $2",
		[accountId, reservation.month, reservation.usd, Math.max(0, costUsd)],
	);
}

export async function spentThisMonth(sql: Sql, accountId: string, now = Date.now()): Promise<number> {
	const { rows } = await sql.query<{ total: string }>(
		"SELECT reserved + spent AS total FROM nudge_spend WHERE account_id = $1 AND month = $2",
		[accountId, monthOf(now)],
	);
	return Number(rows[0]?.total ?? 0);
}
