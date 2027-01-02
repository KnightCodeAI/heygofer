import { getSupportedThinkingLevels } from "@knightcode/ai/models";
import { isOutside } from "@heygofer/core/approvals";
import {
	BotError,
	botEntity,
	type BotSettings,
	type ModelsConfig,
	nameTaken,
	SettingsStore,
	type UpdateBotInput,
	modelCostNote,
	updateBotFromChat,
} from "@heygofer/core/bots";
import { addCard } from "@heygofer/core/threads";
import { appendAccountEvent, publish, topics } from "@heygofer/db";
import type { Database, Sql } from "@heygofer/ports";
import type pg from "pg";
import { queueInput } from "../runs/wake.ts";
import { RUN_KEY } from "../channels/turn-marks.ts";
import { accountModelsWithLocal } from "../desktop/local-models.ts";
import type { DesktopRelay } from "../desktop/relay.ts";

export interface SelfSettingsConfig {
	pool: pg.Pool;
	database: Database;
	models: ModelsConfig;
	kek: CryptoKey;
	relay?: DesktopRelay;
}

export async function updateOwnSettings(
	config: SelfSettingsConfig,
	accountId: string,
	botId: string,
	input: UpdateBotInput,
): Promise<BotSettings & { cost?: string }> {
	const { database } = config;
	const models = await accountModelsWithLocal(config, accountId);
	const { before, next } = await database.account(accountId, async (sql) => {
		const store = new SettingsStore(sql, accountId, botId);
		const before = await store.read();
		if (input.name !== undefined && input.name.trim() !== before.name && (await nameTaken(sql, input.name, botId)))
			throw new Error(`You already have a bot called ${input.name.trim()}. Pick another name.`);
		const next = await updateBotFromChat(store, input, {
			outside: await isOutside(sql, botId, RUN_KEY),
			model: async (provider, modelId) => {
				const model = models.getModel(provider, modelId);
				return model ? { thinking: getSupportedThinkingLevels(model) } : undefined;
			},
		});
		await applied(config, sql, accountId, botId, before, next);
		await changeCard(sql, accountId, botId, before, next);
		return { before, next };
	});
	await announced(config, accountId, botId, before, next);
	const changed =
		next.model && (next.model.provider !== before.model?.provider || next.model.modelId !== before.model?.modelId);
	if (!changed) return next;
	const used = await database.account(accountId, async (sql) => {
		const { rows } = await sql.query<{ input: string | null; output: string | null; cost: number | null }>(
			"SELECT SUM(input) AS input, SUM(output) AS output, SUM(cost) AS cost FROM usage WHERE bot_id = $1 AND at > $2",
			[botId, Date.now() - 30 * 24 * 60 * 60 * 1000],
		);
		return {
			input: Number(rows[0]?.input ?? 0),
			output: Number(rows[0]?.output ?? 0),
			cost: Number(rows[0]?.cost ?? 0),
		};
	});
	const model = models.getModel(next.model!.provider, next.model!.modelId);
	const cost = modelCostNote(used, model ? { input: model.cost.input, output: model.cost.output } : undefined);
	return cost ? { ...next, cost } : next;
}

export async function undoOwnSettings(
	config: SelfSettingsConfig,
	accountId: string,
	botId: string,
	changeOf: (sql: Sql) => Promise<number | undefined>,
): Promise<BotSettings | undefined> {
	const changed = await config.database.account(accountId, async (sql) => {
		const change = await changeOf(sql);
		if (change === undefined) return undefined;
		const store = new SettingsStore(sql, accountId, botId);
		const before = await store.read();
		const restored = await store.undo(change);
		if (!restored)
			throw new BotError(
				409,
				"conflict",
				"This was changed again since, so it was not undone. Change it in the bot's settings.",
			);
		await applied(config, sql, accountId, botId, before, restored);
		return { before, restored };
	});
	if (!changed) return undefined;
	await announced(config, accountId, botId, changed.before, changed.restored);
	return changed.restored;
}

async function applied(
	config: SelfSettingsConfig,
	sql: Sql,
	accountId: string,
	botId: string,
	before: BotSettings,
	next: BotSettings,
): Promise<void> {
	const modelChanged = JSON.stringify(next.model) !== JSON.stringify(before.model);
	if ((modelChanged && next.model) || next.thinking !== before.thinking)
		await queueInput(sql, accountId, botId, {
			kind: "configure",
			requestId: `settings:${crypto.randomUUID()}`,
			change: {
				...(modelChanged && next.model ? { model: next.model } : {}),
				...(next.thinking !== before.thinking && next.thinking ? { thinkingLevel: next.thinking as never } : {}),
			},
		});
}

async function announced(
	config: SelfSettingsConfig,
	accountId: string,
	botId: string,
	before: BotSettings,
	next: BotSettings,
): Promise<void> {
	if (JSON.stringify(next) === JSON.stringify(before)) return;
	if (JSON.stringify(next.model) !== JSON.stringify(before.model) || next.thinking !== before.thinking)
		await publish(config.pool, { topic: topics.botWork(botId) });
	if (next.computerAccess !== before.computerAccess || next.approvals !== before.approvals)
		await publish(config.pool, { topic: topics.botTools(botId) });
	await publish(config.pool, { topic: topics.botCards(botId) });
	await appendAccountEvent(config.pool, accountId, {
		kind: "bot",
		bot: await config.database.account(accountId, (sql) => botEntity(sql, accountId, botId)),
	});
}

const LABEL = {
	name: "name",
	purpose: "purpose",
	instructions: "instructions",
	model: "model",
	thinking: "thinking",
	computerAccess: "computer access",
	sites: "sites",
	approvals: "approvals",
} as const;

async function changeCard(sql: Sql, accountId: string, botId: string, before: BotSettings, next: BotSettings) {
	const sitesShown = (sites: BotSettings["sites"]) =>
		[
			sites?.only ? `only: ${sites.only.join(", ") || "none"}` : "",
			sites?.never?.length ? `never: ${sites.never.join(", ")}` : "",
		]
			.filter(Boolean)
			.join("; ") || "any site";
	const shown = (value: unknown, field?: string) =>
		field === "sites"
			? sitesShown(value as BotSettings["sites"])
			: value === undefined || value === ""
				? "none"
				: typeof value === "boolean"
					? value
						? "on"
						: "off"
					: typeof value === "object" && value
						? Object.values(value).join("/")
						: String(value);
	const fields = (Object.keys(LABEL) as (keyof typeof LABEL)[]).filter(
		(field) => JSON.stringify(next[field]) !== JSON.stringify(before[field]),
	);
	if (fields.length === 0) return;
	const clip = (text: string) => (text.length > 80 ? `${text.slice(0, 79)}…` : text);
	await addCard(sql, accountId, botId, {
		type: "settings-change",
		field: fields.map((field) => LABEL[field]).join(", "),
		before: clip(fields.map((field) => shown(before[field], field)).join(" · ")),
		after: clip(fields.map((field) => shown(next[field], field)).join(" · ")),
		undone: false,
		change: await new SettingsStore(sql, accountId, botId).lastChange(),
	});
}
