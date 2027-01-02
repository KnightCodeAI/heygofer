import { jsonbText } from "@heygofer/protocol";
import type { Sql } from "@heygofer/ports";

export interface BotSettings {
	name: string;
	purpose: string;
	instructions: string;
	instructionsVersion: number;
	computerAccess: boolean;
	approvals: "never" | "auto" | "ask" | "default";
	notify?: "finish" | "input" | "never";
	avatar?: { shape: string; color: string };
	showTools?: boolean;
	appIds?: string[];
	appsOff?: string[];
	disabledTools?: string[];
	privateComputer?: boolean;
	preparation?: boolean;
	manager?: boolean;
	updatedBy?: string;
	sites?: { only?: string[]; never?: string[] };
	caps?: { dailyUsd?: number; monthlyUsd?: number; dailyTokens?: number; monthlyTokens?: number };
	suggestSkills?: boolean;
	finishCheck?: boolean;
	starters?: string[];
	model?: { provider: string; modelId: string };
	thinking?: string;
}

const DEFAULTS: BotSettings = {
	name: "Bot",
	purpose: "",
	instructions: "",
	instructionsVersion: 1,
	computerAccess: true,
	approvals: "default",
	preparation: true,
	suggestSkills: true,
	finishCheck: true,
};

export class SettingsStore {
	readonly #sql: Sql;
	readonly #accountId: string;
	readonly #botId: string;

	constructor(sql: Sql, accountId: string, botId: string) {
		this.#sql = sql;
		this.#accountId = accountId;
		this.#botId = botId;
	}

	async read(): Promise<BotSettings> {
		const { rows } = await this.#sql.query<{ value: Partial<BotSettings> }>(
			"SELECT value FROM bot_settings WHERE bot_id = $1",
			[this.#botId],
		);
		return { ...DEFAULTS, ...rows[0]?.value };
	}

	async create(settings: BotSettings): Promise<void> {
		await this.#sql.query("INSERT INTO bot_settings (account_id, bot_id, value) VALUES ($1, $2, $3::jsonb)", [
			this.#accountId,
			this.#botId,
			jsonbText(settings),
		]);
	}

	async write(settings: BotSettings): Promise<void> {
		await this.#sql.query("SELECT 1 FROM bot_settings WHERE bot_id = $1 FOR UPDATE", [this.#botId]);
		const previous = await this.read();
		const { rows } = await this.#sql.query<{ next: number }>(
			"SELECT coalesce(max(version), 0) + 1 AS next FROM bot_settings_history WHERE bot_id = $1",
			[this.#botId],
		);
		await this.#sql.query(
			"INSERT INTO bot_settings_history (account_id, bot_id, version, value, at) VALUES ($1, $2, $3, $4::jsonb, $5)",
			[this.#accountId, this.#botId, rows[0]!.next, jsonbText(previous), Date.now()],
		);
		await this.#sql.query(
			"INSERT INTO bot_settings (account_id, bot_id, value) VALUES ($1, $2, $3::jsonb) ON CONFLICT (bot_id) DO UPDATE SET value = excluded.value",
			[this.#accountId, this.#botId, jsonbText(settings)],
		);
	}

	async lastChange(): Promise<number> {
		const { rows } = await this.#sql.query<{ last: number }>(
			"SELECT coalesce(max(version), 0) AS last FROM bot_settings_history WHERE bot_id = $1",
			[this.#botId],
		);
		return rows[0]!.last;
	}

	async undo(change: number): Promise<BotSettings | undefined> {
		await this.#sql.query("SELECT 1 FROM bot_settings WHERE bot_id = $1 FOR UPDATE", [this.#botId]);
		const { rows } = await this.#sql.query<{ version: number; value: Partial<BotSettings> }>(
			"SELECT version, value FROM bot_settings_history WHERE bot_id = $1 AND version IN ($2, $3) ORDER BY version",
			[this.#botId, change, change + 1],
		);
		if (rows[0]?.version !== change) return undefined;
		const now = await this.read();
		const before: BotSettings = { ...DEFAULTS, ...rows[0].value };
		const after: BotSettings = rows[1] ? { ...DEFAULTS, ...rows[1].value } : now;
		const differs = (a: BotSettings, b: BotSettings) => (field: keyof BotSettings) =>
			JSON.stringify(a[field]) !== JSON.stringify(b[field]);
		const changed = (Object.keys({ ...before, ...after }) as (keyof BotSettings)[])
			.filter((field) => field !== "instructionsVersion" && field !== "updatedBy")
			.filter(differs(before, after));
		if (changed.some(differs(after, now))) return undefined;
		const restored: BotSettings = { ...now, ...Object.fromEntries(changed.map((field) => [field, before[field]])) };
		if (changed.includes("instructions")) restored.instructionsVersion = now.instructionsVersion + 1;
		delete restored.updatedBy;
		await this.write(restored);
		return restored;
	}

	async history(): Promise<{ settings: BotSettings; at: number }[]> {
		const { rows } = await this.#sql.query<{ value: Partial<BotSettings>; at: string }>(
			"SELECT value, at FROM bot_settings_history WHERE bot_id = $1 ORDER BY version",
			[this.#botId],
		);
		return [
			...rows.map((row) => ({ settings: { ...DEFAULTS, ...row.value }, at: Number(row.at) })),
			{ settings: await this.read(), at: Date.now() },
		];
	}
}
