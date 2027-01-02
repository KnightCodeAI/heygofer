import type { UsageRow } from "@heygofer/protocol";
import type { Sql } from "@heygofer/ports";

export interface UsageDelta {
	botId: string;
	routineId?: string;
	model: string;
	input: number;
	output: number;
	cost: number;
	helper?: boolean;
}

export async function recordUsage(sql: Sql, accountId: string, deltas: UsageDelta[], now = Date.now()): Promise<void> {
	for (const delta of deltas)
		await sql.query(
			"INSERT INTO usage (account_id, bot_id, routine_id, model, input, output, cost, at, helper) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
			[
				accountId,
				delta.botId,
				delta.routineId ?? null,
				delta.model,
				delta.input,
				delta.output,
				delta.cost,
				now,
				delta.helper ?? false,
			],
		);
}

export type UsageTotal = { key: string; runs: number; input: number; output: number; cost: number };

export async function usageSummary(
	sql: Sql,
	since = 0,
): Promise<{ byBot: UsageTotal[]; byRoutine: UsageTotal[]; byModel: UsageTotal[] }> {
	const group = async (column: "bot_id" | "routine_id" | "model") =>
		(
			await sql.query<{ key: string; runs: string; input: string; output: string; cost: number }>(
				`SELECT ${column} AS key, COUNT(*) FILTER (WHERE NOT helper) AS runs, SUM(input) AS input, SUM(output) AS output, SUM(cost) AS cost FROM usage WHERE at >= $1 AND ${column} IS NOT NULL GROUP BY ${column} ORDER BY cost DESC`,
				[since],
			)
		).rows.map((row) => ({
			key: row.key,
			runs: Number(row.runs),
			input: Number(row.input),
			output: Number(row.output),
			cost: row.cost,
		}));
	return { byBot: await group("bot_id"), byRoutine: await group("routine_id"), byModel: await group("model") };
}

export async function usageRows(sql: Sql, from?: number, to?: number): Promise<UsageRow[]> {
	const { rows } = await sql.query<{
		bot_id: string;
		routine_id: string | null;
		model: string;
		runs: string;
		input: string;
		output: string;
		cost: number;
		day: string;
	}>(
		`SELECT bot_id, routine_id, model, COUNT(*) FILTER (WHERE NOT helper) AS runs, SUM(input) AS input, SUM(output) AS output, SUM(cost) AS cost,
		        to_char(to_timestamp(at / 1000.0) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day
		 FROM usage WHERE at >= $1 AND at <= $2 GROUP BY bot_id, routine_id, model, day ORDER BY day DESC`,
		[from ?? 0, to ?? Number.MAX_SAFE_INTEGER],
	);
	return rows.map((row) => {
		const [provider, ...rest] = row.model.split("/");
		return {
			botId: row.bot_id,
			...(row.routine_id ? { routineId: row.routine_id } : {}),
			model: { provider: provider ?? "", modelId: rest.join("/") },
			runs: Number(row.runs),
			inputTokens: Number(row.input),
			outputTokens: Number(row.output),
			costUsd: row.cost,
			day: row.day,
		};
	});
}

type Reported = {
	provider?: string;
	model?: string;
	usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: { total?: number } };
};

export function usageByModel(messages: Reported[]): { model: string; input: number; output: number; cost: number }[] {
	const totals = new Map<string, { model: string; input: number; output: number; cost: number }>();
	for (const message of messages) {
		if (!message.usage || !message.model) continue;
		const model = `${message.provider ?? "unknown"}/${message.model}`;
		const total = totals.get(model) ?? { model, input: 0, output: 0, cost: 0 };
		const { input = 0, cacheRead = 0, cacheWrite = 0 } = message.usage;
		total.input += input + cacheRead + cacheWrite;
		total.output += message.usage.output ?? 0;
		total.cost += message.usage.cost?.total ?? 0;
		totals.set(model, total);
	}
	return [...totals.values()];
}

export function planCovered<T extends { model: string; cost: number }>(deltas: T[], plans: ReadonlySet<string>): T[] {
	return deltas.map((delta) => (plans.has(delta.model.split("/")[0] ?? "") ? { ...delta, cost: 0 } : delta));
}

const LATE_USAGE_MS = 5 * 60_000;

export async function runCosts(
	sql: Sql,
	runs: readonly { id: string; routineId?: string; startedAt: number; endedAt?: number }[],
): Promise<Map<string, number>> {
	const costs = new Map<string, number>();
	const byRoutine = new Map<string, typeof runs>();
	for (const run of runs)
		if (run.routineId) byRoutine.set(run.routineId, [...(byRoutine.get(run.routineId) ?? []), run]);
	for (const [routineId, list] of byRoutine) {
		const ordered = [...list].sort((a, b) => a.startedAt - b.startedAt);
		const until = ordered.some((one) => one.endedAt === undefined)
			? Number.MAX_SAFE_INTEGER
			: Math.max(...ordered.map((one) => one.endedAt!)) + LATE_USAGE_MS;
		const { rows } = await sql.query<{ at: string; cost: number | string }>(
			"SELECT at, cost FROM usage WHERE routine_id = $1 AND at >= $2 AND at <= $3 ORDER BY at",
			[routineId, ordered[0]!.startedAt, until],
		);
		for (const row of rows) {
			const at = Number(row.at);
			const run = ordered.findLast((one) => one.startedAt <= at);
			if (!run || (run.endedAt !== undefined && at > run.endedAt + LATE_USAGE_MS)) continue;
			costs.set(run.id, (costs.get(run.id) ?? 0) + Number(row.cost));
		}
	}
	return costs;
}
