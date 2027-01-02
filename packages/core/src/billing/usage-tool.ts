import type { Database, Sql } from "@heygofer/ports";
import { defineTool, type ToolRegistration } from "@knightcode/durable";
import { lit, obj, opt, union } from "@knightcode/schema";
import { capName, capResets, capStates } from "./caps.ts";

export type UsagePeriod = "month" | "30d" | "7d";

const DAY_MS = 86_400_000;
const SHOWN = 8;

export function periodStart(period: UsagePeriod, now = Date.now()): number {
	if (period === "7d") return now - 7 * DAY_MS;
	if (period === "30d") return now - 30 * DAY_MS;
	const day = new Date(now);
	return Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), 1);
}

const usd = (value: number) => `$${value < 0.01 && value > 0 ? value.toFixed(4) : value.toFixed(2)}`;
const tokens = (value: number) =>
	value >= 1_000_000
		? `${(value / 1_000_000).toFixed(1)}M`
		: value >= 1000
			? `${Math.round(value / 1000)}k`
			: `${value}`;

type Total = { key: string; runs: number; tokens: number; cost: number };

async function totals(sql: Sql, column: "bot_id" | "routine_id" | "model", since: number): Promise<Total[]> {
	const { rows } = await sql.query<{ key: string; runs: string; tokens: string; cost: number | string }>(
		`SELECT ${column} AS key, COUNT(*) FILTER (WHERE NOT helper) AS runs, SUM(input + output) AS tokens, SUM(cost) AS cost FROM usage
		 WHERE at >= $1 AND ${column} IS NOT NULL GROUP BY ${column} ORDER BY SUM(cost) DESC, SUM(input + output) DESC`,
		[since],
	);
	return rows.map((row) => ({
		key: row.key,
		runs: Number(row.runs),
		tokens: Number(row.tokens),
		cost: Number(row.cost),
	}));
}

export async function usageReport(sql: Sql, accountId: string, period: UsagePeriod, now = Date.now()): Promise<string> {
	const since = periodStart(period, now);
	const [byBot, byRoutine, byModel] = [
		await totals(sql, "bot_id", since),
		await totals(sql, "routine_id", since),
		await totals(sql, "model", since),
	];
	const label =
		period === "month"
			? `this month (since ${new Date(since).toISOString().slice(0, 10)}, UTC)`
			: `the last ${period.replace("d", " days")}`;
	const spent = byBot.reduce((sum, row) => sum + row.cost, 0);
	const used = byBot.reduce((sum, row) => sum + row.tokens, 0);
	if (byBot.length === 0) return `No model use recorded for ${label}.`;
	const bots = new Map(
		(await sql.query<{ id: string; name: string }>("SELECT id, name FROM bots")).rows.map((row) => [row.id, row.name]),
	);
	const routines = new Map(
		(await sql.query<{ id: string; name: string; bot_id: string }>("SELECT id, name, bot_id FROM routines")).rows.map(
			(row) => [row.id, row],
		),
	);
	const outcomes = new Map(
		(
			await sql.query<{ routine_id: string; runs: string; reported: string; quiet: string; failed: string }>(
				`SELECT routine_id, COUNT(*) AS runs,
				   COUNT(*) FILTER (WHERE ended_at IS NOT NULL AND NOT quiet AND NOT failed AND NOT stopped) AS reported,
				   COUNT(*) FILTER (WHERE quiet) AS quiet, COUNT(*) FILTER (WHERE failed) AS failed
				 FROM routine_runs WHERE fired_at >= $1 AND NOT withdrawn GROUP BY routine_id`,
				[since],
			)
		).rows.map((row) => [
			row.routine_id,
			{ runs: Number(row.runs), reported: Number(row.reported), quiet: Number(row.quiet), failed: Number(row.failed) },
		]),
	);
	const lines = [
		`Model use for ${label}: ${usd(spent)}, ${tokens(used)} tokens. Costs are what the providers charge for the models; models on the owner's own plan count as $0.`,
		"",
		"By bot:",
		...byBot
			.slice(0, SHOWN)
			.map((row) => `- ${bots.get(row.key) ?? "A deleted bot"}: ${usd(row.cost)}, ${tokens(row.tokens)} tokens`),
	];
	if (byRoutine.length) {
		lines.push("", "By routine (runs that reported / found nothing / failed; the rest were stopped or are running):");
		for (const row of byRoutine.slice(0, SHOWN)) {
			const routine = routines.get(row.key);
			const runs = outcomes.get(row.key);
			const said = runs ? `; ${runs.reported} / ${runs.quiet} / ${runs.failed} of ${runs.runs} runs` : "";
			lines.push(
				`- "${routine?.name ?? "A deleted routine"}"${routine ? ` (${bots.get(routine.bot_id) ?? "a bot"}, ${routine.id})` : ""}: ${usd(row.cost)}, ${tokens(row.tokens)} tokens${said}`,
			);
		}
		const share = byRoutine.reduce((sum, row) => sum + row.cost, 0);
		if (spent > 0) lines.push(`Routines are ${Math.round((share / spent) * 100)}% of the spend.`);
	}
	lines.push(
		"",
		"By model:",
		...byModel.slice(0, SHOWN).map((row) => `- ${row.key}: ${usd(row.cost)}, ${tokens(row.tokens)} tokens`),
	);
	const caps = await capStates(sql, accountId, now);
	if (caps.length) {
		lines.push("", "Caps:");
		for (const cap of caps)
			lines.push(
				`- ${capName(cap, bots.get(cap.botId ?? "") ?? "the bot")}: ${Math.round(cap.percent)}% used${cap.reached ? ", reached" : ""}; resets ${capResets(cap)}`,
			);
	}
	lines.push(
		"",
		"To cut cost, look first at routines that cost most while mostly finding nothing (a less frequent schedule, a page or price watch so runs wake only on change, or a cheaper model for that routine), and at failed runs.",
	);
	return lines.join("\n");
}

export function usageTool(context: { database: Database; accountId: string }): ToolRegistration {
	return defineTool({
		name: "my_usage",
		description:
			"What the owner's bots have spent on models: the total, by bot, by routine (with how many runs reported, found nothing or failed) and by model, and any usage caps. Use it when the owner asks what they spent or why, or how to spend less. period: month (this calendar month, the default), 30d or 7d.",
		deferred: true,
		parameters: obj({ period: opt(union([lit("month"), lit("30d"), lit("7d")])) }),
		execute: async (args) => ({
			output: [
				{
					type: "text" as const,
					text: await context.database.account(context.accountId, (sql) =>
						usageReport(sql, context.accountId, args.period ?? "month"),
					),
				},
			],
		}),
	}) as ToolRegistration;
}
