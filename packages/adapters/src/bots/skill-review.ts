import { meta, SettingsStore, setMeta } from "@heygofer/core/bots";
import { unlessAway } from "@heygofer/core/memory";
import {
	parseReview,
	REVIEW_STEPS,
	reviewPrompt,
	type ReviewSkill,
	SkillLibrary,
	STEP_LOG_MAX,
} from "@heygofer/core/skills";
import { addCard, hostEntry, viewOfFrames } from "@heygofer/core/threads";
import { framesSince } from "@heygofer/db";
import type pg from "pg";
import { cardsChanged } from "./actions.ts";
import { type BotMemoryConfig, helperOf } from "./memory.ts";

const COUNT = "skill_review_steps";
const LOG = "skill_review_log";
const SINCE = "skill_review_since";
const OPEN = "skill_review_card";

export async function reviewSkills(
	config: BotMemoryConfig & { pool: pg.Pool },
	accountId: string,
	botId: string,
	steps: readonly string[],
	now = Date.now(),
): Promise<string | undefined> {
	if (steps.length === 0) return undefined;
	const claimed = await config.database.account(accountId, async (sql) => {
		const settings = await new SettingsStore(sql, accountId, botId).read();
		if (!settings.suggestSkills) return undefined;
		await sql.query("SELECT 1 FROM bots WHERE id = $1 FOR UPDATE", [botId]);
		const log = `${(await meta(sql, botId, LOG)) ?? ""}${steps.join("\n")}\n`.slice(-STEP_LOG_MAX);
		const count = Number((await meta(sql, botId, COUNT)) || 0) + steps.length;
		const open = await meta(sql, botId, OPEN);
		const waiting = open ? await hostEntry(sql, botId, open) : undefined;
		const pending = waiting?.kind === "card" && waiting.card.type === "skill-draft" && waiting.card.state === "draft";
		if (count < REVIEW_STEPS || pending) {
			await setMeta(sql, accountId, botId, LOG, log);
			await setMeta(sql, accountId, botId, COUNT, String(count));
			return undefined;
		}
		const since = Number((await meta(sql, botId, SINCE)) || 0);
		await setMeta(sql, accountId, botId, LOG, "");
		await setMeta(sql, accountId, botId, COUNT, "0");
		await setMeta(sql, accountId, botId, SINCE, String(now));
		const skills: ReviewSkill[] = (await new SkillLibrary(sql, accountId).list({ botId })).map((skill) => ({
			id: skill.id,
			name: skill.name,
			description: skill.description,
			content: skill.content,
			own: skill.scope === "bot" && skill.botId === botId,
		}));
		return { name: settings.name, log, count, since, skills };
	});
	if (!claimed) return undefined;
	const helper = await helperOf(config, accountId, botId, { helper: true, routineId: null, background: true });
	if (!helper) return undefined;
	const view = viewOfFrames(await framesSince(config.pool, accountId, botId, undefined));
	const messages = view.entries.flatMap((entry) =>
		entry.kind === "message" && entry.createdAt > claimed.since && !entry.streaming
			? [{ role: entry.role, ...(entry.from ? { from: entry.from } : {}), text: entry.text }]
			: [],
	);
	const { system, user } = reviewPrompt({
		botName: claimed.name,
		messages,
		steps: claimed.log.split("\n").filter(Boolean),
		skills: claimed.skills,
	});
	const said = await unlessAway(`bot ${botId}: skill review`, () => helper(system, user));
	if (said === undefined) {
		await config.database.account(accountId, async (sql) => {
			await sql.query("SELECT 1 FROM bots WHERE id = $1 FOR UPDATE", [botId]);
			const log = `${claimed.log}${(await meta(sql, botId, LOG)) ?? ""}`.slice(-STEP_LOG_MAX);
			await setMeta(sql, accountId, botId, LOG, log);
			const count = claimed.count + Number((await meta(sql, botId, COUNT)) || 0);
			await setMeta(sql, accountId, botId, COUNT, String(count));
			await setMeta(sql, accountId, botId, SINCE, String(claimed.since));
		});
		return undefined;
	}
	const proposal = parseReview(said, claimed.skills);
	if (!proposal) return undefined;
	const target = proposal.skillId ? claimed.skills.find((skill) => skill.id === proposal.skillId) : undefined;
	const entry = await config.database.account(accountId, async (sql) => {
		const card = await addCard(sql, accountId, botId, {
			type: "skill-draft",
			draft: { name: proposal.name, description: proposal.description, content: proposal.content },
			state: "draft",
			proposed: { why: proposal.why, ...(target ? { updates: target.id, updatesName: target.name } : {}) },
		});
		await setMeta(sql, accountId, botId, OPEN, card.id);
		return card.id;
	});
	await cardsChanged(config.pool, botId);
	return entry;
}
