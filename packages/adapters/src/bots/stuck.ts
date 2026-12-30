import { lockStatus, meta, SettingsStore, setMeta } from "@heygofer/core/bots";
import { addHostEntry } from "@heygofer/core/threads";
import { publish, topics } from "@heygofer/db";
import { queueInput } from "../runs/wake.ts";
import { cardsChanged } from "./actions.ts";
import { type BotInboxConfig, notifyOwner } from "./inbox.ts";

export const STUCK_REMIND_MS = 15 * 60_000;
export const STUCK_STOP_MS = 45 * 60_000;
export const RUN_MAX_MS = 4 * 60 * 60_000;

const minutes = (ms: number) => {
	const count = Math.max(1, Math.round(ms / 60_000));
	return `${count} ${count === 1 ? "minute" : "minutes"}`;
};

export async function checkStuck(
	config: BotInboxConfig,
	accountId: string,
	botId: string,
	now = Date.now(),
): Promise<void> {
	const outcome = await config.database.account(accountId, async (sql) => {
		await lockStatus(sql, botId);
		if ((await meta(sql, botId, "status")) !== "working") return undefined;
		const name = (await new SettingsStore(sql, accountId, botId).read()).name;
		const say = (text: string) =>
			addHostEntry(sql, accountId, botId, { kind: "event", id: `event-${crypto.randomUUID()}`, text, createdAt: now });
		const since = Number((await meta(sql, botId, "working_since")) ?? 0);
		if (since && now - since >= RUN_MAX_MS) {
			await say(
				`Stopped: ${name} has worked on this for ${Math.round(RUN_MAX_MS / 3_600_000)} hours. Send a message to carry on.`,
			);
			await queueInput(sql, accountId, botId, {
				kind: "stop",
				requestId: `stuck:${crypto.randomUUID()}`,
				why: `Stopped because the bot had worked for ${Math.round(RUN_MAX_MS / 3_600_000)} hours.`,
			});
			await setMeta(sql, accountId, botId, "working_since", String(now));
			return { kind: "stopped" as const, name, why: `working for ${Math.round(RUN_MAX_MS / 3_600_000)} hours` };
		}
		const seen = Number((await meta(sql, botId, "progress_at")) ?? 0);
		if (!seen) return void (await setMeta(sql, accountId, botId, "progress_at", String(now)));
		const quiet = now - seen;
		if (quiet >= STUCK_STOP_MS) {
			await say(`Stopped: ${name} made no progress for ${minutes(quiet)}. Send a message to carry on.`);
			await queueInput(sql, accountId, botId, {
				kind: "stop",
				requestId: `stuck:${crypto.randomUUID()}`,
				why: `Stopped because the bot made no progress for ${minutes(quiet)}.`,
			});
			await setMeta(sql, accountId, botId, "progress_at", String(now));
			return { kind: "stopped" as const, name, why: "making no progress" };
		}
		if (quiet < STUCK_REMIND_MS || (await meta(sql, botId, "stuck_reminded"))) return undefined;
		await setMeta(sql, accountId, botId, "stuck_reminded", "1");
		await say(
			`${name} has made no progress for ${minutes(quiet)}. It is stopped at ${minutes(STUCK_STOP_MS)}; you can stop it now.`,
		);
		return { kind: "reminded" as const };
	});
	if (!outcome) return;
	await cardsChanged(config.pool, botId);
	if (outcome.kind === "reminded") return;
	await publish(config.pool, { topic: topics.botWork(botId) });
	await notifyOwner(config, accountId, botId, "input", `${outcome.name} stopped after ${outcome.why}.`, "problems");
}
