import { draftFromDemonstration, SkillError, type TeachEvent, Teaching } from "@heygofer/core/skills";
import { addCard } from "@heygofer/core/threads";
import { parseComputerName } from "@heygofer/core/computers";
import type { SkillDraft } from "@heygofer/protocol";
import { type BotActionsConfig, cardsChanged } from "./actions.ts";
import { type BotComputersConfig } from "./computers.ts";
import { computerBrowser, computerDesktop } from "../computers/screen-actions.ts";
import { type BotMemoryConfig, helperOf } from "./memory.ts";

export async function stopTeaching(
	config: BotMemoryConfig & Pick<BotActionsConfig, "pool">,
	accountId: string,
	botId: string,
	sessionId: string,
): Promise<SkillDraft> {
	const helper = await helperOf(config, accountId, botId, { helper: true, routineId: null });
	if (!helper) throw new Error("The bot has no model to draft with.");
	const shown = await config.database.account(accountId, (sql) => new Teaching(sql, accountId, botId).stop(sessionId));
	const draft = await draftFromDemonstration(shown, helper);
	await config.database.account(accountId, (sql) =>
		addCard(sql, accountId, botId, { type: "skill-draft", draft, state: "draft" }),
	);
	await cardsChanged(config.pool, botId);
	return draft;
}

export async function teachingSessionOf(
	computers: BotComputersConfig,
	computer: string,
	botId: string,
): Promise<string | undefined> {
	const { accountId } = parseComputerName(computer);
	return computers.database.account(accountId, (sql) => new Teaching(sql, accountId, botId).recording());
}

export async function recordTeachingSteps(
	computers: BotComputersConfig,
	computer: string,
	botId: string,
	sessionId: string,
	take: () => { events: TeachEvent[]; typing: string } | undefined,
): Promise<number[]> {
	const { accountId } = parseComputerName(computer);
	return computers.database
		.account(accountId, async (sql) => {
			const session = new Teaching(sql, accountId, botId);
			const indices: number[] = [];
			for (let batch = take(); batch; batch = take()) {
				for (const event of batch.events) {
					const index = await session.recordStep(sessionId, event);
					if (index !== undefined) indices.push(index);
				}
				await session.setTyping(sessionId, batch.typing);
			}
			return indices;
		})
		.catch((error: unknown) => {
			if (error instanceof SkillError) return [];
			throw error;
		});
}

export async function captureTeachingSteps(
	computers: BotComputersConfig,
	computer: string,
	botId: string,
	sessionId: string,
	indices: number[],
): Promise<void> {
	const { accountId } = parseComputerName(computer);
	for (const index of indices) {
		const shot = await computerDesktop(computers, computer, botId, { action: "screenshot", always: true });
		const page = await computerBrowser(computers, computer, botId, { action: "snapshot" });
		await computers.database.account(accountId, (sql) =>
			new Teaching(sql, accountId, botId).attachCapture(sessionId, index, shot.image?.data, page.snapshot),
		);
	}
}
