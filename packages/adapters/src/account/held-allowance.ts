import { silenced } from "@heygofer/core/bots";
import {
	countSpend,
	inputCost,
	lockSpend,
	maxRequestCost,
	type Prices,
	type Reservation,
	reserveSpend,
	settleSpend,
} from "@heygofer/core/nudges";
import type { Database, Sql } from "@heygofer/ports";
import type { AssistantMessage } from "@knightcode/ai";

const HELD_KEY = "observer_held:";
const CHECK_OUTPUT_TOKENS = 16_000;
const OUTPUT_LIMITS = ["max_tokens", "max_completion_tokens", "max_output_tokens", "maxTokens", "maxOutputTokens"];
const LIMITS_INSIDE = ["config", "inferenceConfig", "options"];

type Held = Reservation & { sentUsd: number };

export interface SpendOwner {
	accountId: string;
	botId: string;
	owner: string;
}

async function release(sql: Sql, { botId, owner }: SpendOwner): Promise<Held | undefined> {
	const { rows } = await sql.query<{ value: string }>(
		"DELETE FROM bot_meta WHERE bot_id = $1 AND key = $2 RETURNING value",
		[botId, `${HELD_KEY}${owner}`],
	);
	return rows[0] && (JSON.parse(rows[0].value) as Held);
}

export async function holdSpend(
	database: Database,
	by: SpendOwner,
	prices: Prices,
	sent: string,
	maxOutputTokens: number,
	rebuilt = false,
): Promise<boolean> {
	return database.account(by.accountId, async (sql) => {
		const now = Date.now();
		await lockSpend(sql, by.accountId, now);
		const earlier = await release(sql, by);
		if (earlier) await settleSpend(sql, by.accountId, earlier, rebuilt ? 0 : earlier.sentUsd);
		const reservation = await reserveSpend(
			sql,
			by.accountId,
			maxRequestCost(prices, sent.length, maxOutputTokens),
			now,
		);
		if (!reservation) return false;
		const held: Held = { ...reservation, sentUsd: inputCost(prices, sent) };
		await sql.query("INSERT INTO bot_meta (account_id, bot_id, key, value) VALUES ($1, $2, $3, $4)", [
			by.accountId,
			by.botId,
			`${HELD_KEY}${by.owner}`,
			JSON.stringify(held),
		]);
		return true;
	});
}

export async function settleHold(database: Database, by: SpendOwner, costUsd: number | "unknown"): Promise<void> {
	await database.account(by.accountId, async (sql) => {
		await lockSpend(sql, by.accountId);
		const held = await release(sql, by);
		if (held) await settleSpend(sql, by.accountId, held, costUsd === "unknown" ? held.sentUsd : costUsd);
		else if (costUsd !== "unknown") await countSpend(sql, by.accountId, costUsd);
	});
}

export async function settleLeft(
	database: Database,
	accountId: string,
	botId: string,
	gone: (owner: string) => Promise<boolean>,
): Promise<void> {
	const { rows } = await database.account(accountId, (sql) =>
		sql.query<{ key: string }>("SELECT key FROM bot_meta WHERE bot_id = $1 AND starts_with(key, $2)", [
			botId,
			HELD_KEY,
		]),
	);
	for (const { key } of rows) {
		const owner = key.slice(HELD_KEY.length);
		if (await gone(owner)) await settleHold(database, { accountId, botId, owner }, "unknown");
	}
}

export function reportedCost(message: AssistantMessage): number | "unknown" {
	const cost = message.usage?.cost?.total ?? 0;
	return cost === 0 && (message.stopReason === "aborted" || silenced.has(message)) ? "unknown" : cost;
}

type Body = Record<string, unknown>;

export function limitOutput(payload: unknown, modelMax: number): { payload: unknown; maxTokens: number } {
	const body = payload as Body;
	const { thinking } = { ...body, ...(body["additionalModelRequestFields"] as Body | undefined) } as {
		thinking?: { budget_tokens?: number };
	};
	const limit = CHECK_OUTPUT_TOKENS + (thinking?.budget_tokens ?? 0);
	for (const inside of [undefined, ...LIMITS_INSIDE]) {
		const holder = (inside ? body[inside] : body) as Body | undefined;
		const name = OUTPUT_LIMITS.find((each) => typeof holder?.[each] === "number");
		if (!holder || !name) continue;
		const maxTokens = Math.min(holder[name] as number, limit);
		const limited = { ...holder, [name]: maxTokens };
		return { payload: inside ? { ...body, [inside]: limited } : limited, maxTokens };
	}
	return { payload, maxTokens: modelMax };
}
