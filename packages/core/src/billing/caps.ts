import type { CapLimits, CapState } from "@heygofer/protocol";
import type { Sql } from "@heygofer/ports";
import { CAP_FIELDS, capLimits } from "../account/cap-limits.ts";
import { AccountState } from "../account/state.ts";
import { SettingsStore } from "../bots/settings.ts";
import { addHostEntry, hostEntry } from "../threads/host-entries.ts";

export const CAP_WARN_PERCENT = 80;

type Used = { usd: number; tokens: number };
type Totals = { day: Used; month: Used };

export function capPeriods(now: number): { day: number; month: number; dayEnd: number; monthEnd: number } {
	const date = new Date(now);
	const day = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
	const month = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
	return {
		day,
		month,
		dayEnd: day + 86_400_000,
		monthEnd: Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1),
	};
}

async function usageTotals(sql: Sql, now: number): Promise<{ account: Totals; bots: Map<string, Totals> }> {
	const { day, month } = capPeriods(now);
	const { rows } = await sql.query<{
		bot_id: string;
		day_usd: number | null;
		day_tokens: string | null;
		month_usd: number | null;
		month_tokens: string | null;
	}>(
		`SELECT bot_id,
		        SUM(cost) FILTER (WHERE at >= $2) AS day_usd, SUM(input + output) FILTER (WHERE at >= $2) AS day_tokens,
		        SUM(cost) AS month_usd, SUM(input + output) AS month_tokens
		 FROM usage WHERE at >= $1 GROUP BY bot_id`,
		[month, day],
	);
	const account: Totals = { day: { usd: 0, tokens: 0 }, month: { usd: 0, tokens: 0 } };
	const bots = new Map<string, Totals>();
	for (const row of rows) {
		const totals: Totals = {
			day: { usd: Number(row.day_usd ?? 0), tokens: Number(row.day_tokens ?? 0) },
			month: { usd: Number(row.month_usd ?? 0), tokens: Number(row.month_tokens ?? 0) },
		};
		bots.set(row.bot_id, totals);
		for (const period of ["day", "month"] as const) {
			account[period].usd += totals[period].usd;
			account[period].tokens += totals[period].tokens;
		}
	}
	return { account, bots };
}

function statesOf(
	scope: CapState["scope"],
	botId: string | undefined,
	limits: CapLimits,
	used: Totals | undefined,
	now: number,
): CapState[] {
	const periods = capPeriods(now);
	return CAP_FIELDS.flatMap(({ field, period, unit }) => {
		const limit = limits[field];
		if (!limit) return [];
		const spent = used?.[period][unit] ?? 0;
		const percent = Math.min(999, Math.round((spent / limit) * 100));
		return [
			{
				id: `${scope === "bot" ? `bot:${botId}` : "account"}:${period}:${unit}`,
				scope,
				...(botId ? { botId } : {}),
				period,
				unit,
				limit,
				used: unit === "usd" ? Math.round(spent * 10_000) / 10_000 : spent,
				percent,
				warn: percent >= CAP_WARN_PERCENT,
				reached: spent >= limit,
				resetsAt: period === "day" ? periods.dayEnd : periods.monthEnd,
			},
		];
	});
}

export async function capStates(sql: Sql, accountId: string, now = Date.now(), botId?: string): Promise<CapState[]> {
	const caps = (await new AccountState(sql, accountId).profile()).usageCaps;
	const accountLimits = capLimits(caps?.account);
	const botLimits: [string, CapLimits][] = [];
	const ids = botId
		? [botId]
		: (await sql.query<{ id: string }>("SELECT id FROM bots ORDER BY created_at")).rows.map((row) => row.id);
	for (const id of ids) {
		const limits = capLimits((await new SettingsStore(sql, accountId, id).read()).caps);
		if (Object.keys(limits).length) botLimits.push([id, limits]);
	}
	if (!Object.keys(accountLimits).length && !botLimits.length) return [];
	const totals = await usageTotals(sql, now);
	return [
		...statesOf("account", undefined, accountLimits, totals.account, now),
		...botLimits.flatMap(([id, limits]) => statesOf("bot", id, limits, totals.bots.get(id), now)),
	];
}

export function blockingCap(states: readonly CapState[]): CapState | undefined {
	return states.reduce<CapState | undefined>(
		(blocking, state) => (state.reached && (!blocking || state.resetsAt > blocking.resetsAt) ? state : blocking),
		undefined,
	);
}

export async function reachedCap(
	sql: Sql,
	accountId: string,
	botId: string,
	ownerWaiting: boolean,
	now = Date.now(),
): Promise<CapState | undefined> {
	if (ownerWaiting && (await new AccountState(sql, accountId).profile()).usageCaps?.stops !== "everything")
		return undefined;
	return blockingCap(await capStates(sql, accountId, now, botId));
}

const amount = (state: Pick<CapState, "unit">, value: number) =>
	state.unit === "usd"
		? `$${value.toFixed(value < 10 ? 2 : value % 1 ? 2 : 0)}`
		: `${new Intl.NumberFormat("en-US").format(Math.round(value))} tokens`;

export function capName(state: CapState, botName: string): string {
	const period = state.period === "day" ? "daily" : "monthly";
	const who = state.scope === "bot" ? `${botName}'s` : "your bots'";
	return `${who} ${period} cap (${amount(state, state.limit)})`;
}

export function capResets(state: CapState): string {
	const at = new Date(state.resetsAt);
	return state.period === "day"
		? "at midnight UTC"
		: `on ${at.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}`;
}

export async function capNotice(
	sql: Sql,
	accountId: string,
	botId: string,
	state: CapState,
	what: string,
): Promise<boolean> {
	const id = `cap-${botId}-${state.id}-${state.resetsAt}`.replace(/[^\w:-]/g, "-");
	if (await hostEntry(sql, botId, id)) return false;
	const name = (await new SettingsStore(sql, accountId, botId).read()).name;
	const stops = (await new AccountState(sql, accountId).profile()).usageCaps?.stops === "everything";
	await addHostEntry(sql, accountId, botId, {
		kind: "event",
		id,
		text: `${capName(state, name)[0]!.toUpperCase()}${capName(state, name).slice(1)} is reached. ${what} ${
			stops ? "Nothing new starts" : "Work nobody is waiting on (routines, messages from other bots) waits"
		} until it resets ${capResets(state)}, or until you raise the cap in Settings, Usage.`,
		createdAt: Date.now(),
	});
	return true;
}
