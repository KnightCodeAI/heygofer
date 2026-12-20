import { billingState, capNotice } from "@heygofer/core/billing";
import { addHostEntry, hostEntry } from "@heygofer/core/threads";
import { publish, topics } from "@heygofer/db";
import type { CapState } from "@heygofer/protocol";
import type { Sql } from "@heygofer/ports";

export async function noteCap(
	sql: Sql,
	accountId: string,
	botId: string,
	cap: CapState,
	what: string,
): Promise<boolean> {
	if (!(await capNotice(sql, accountId, botId, cap, what))) return false;
	await publish(sql as never, { topic: topics.botCards(botId) });
	return true;
}

export async function noteLapsed(sql: Sql, accountId: string, botId: string, routine: string): Promise<boolean> {
	const id = `plan-lapsed-${botId}-${(await billingState(sql, accountId)).lapsedAt ?? 0}`;
	if (await hostEntry(sql, botId, id)) return false;
	await addHostEntry(sql, accountId, botId, {
		kind: "event",
		id,
		text: `Routine "${routine}" did not run: your plan has lapsed, so routines are off. Routines with a later time run again once you subscribe in Settings, Usage & billing.`,
		createdAt: Date.now(),
	});
	await publish(sql as never, { topic: topics.botCards(botId) });
	return true;
}
