import type { Wake } from "@knightcode/durable";
import { jobKeys } from "@heygofer/ports";
import type { JobAdder } from "../providers/jobs/graphile/index.ts";

export const HEARTBEAT_MS = 60_000;

export function nextAlarm(
	wake: Wake,
	deadlines: readonly number[],
	now: number,
	heartbeatMs = HEARTBEAT_MS,
): number | undefined {
	const times = [...deadlines, ...(wake.at === undefined ? [] : [wake.at])];
	if (wake.active) times.push(now + heartbeatMs);
	return times.length ? Math.min(...times) : undefined;
}

export async function armBotAlarm(
	jobs: Pick<JobAdder, "add" | "remove">,
	bot: { botId: string; accountId: string },
	wake: Wake,
	deadlines: readonly number[] = [],
	now = Date.now(),
): Promise<void> {
	const at = nextAlarm(wake, deadlines, now);
	const jobKey = jobKeys.botAlarm(bot.botId);
	if (at === undefined) await jobs.remove(jobKey);
	else
		await jobs.add(
			"bot-alarm",
			{ botId: bot.botId, accountId: bot.accountId },
			{ jobKey, runAt: new Date(at), maxAttempts: 32_767 },
		);
}
