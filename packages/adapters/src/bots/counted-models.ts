import { meta, type ModelsConfig } from "@heygofer/core/bots";
import { planCovered, recordUsage, usageByModel } from "@heygofer/core/billing";
import { accountCredentials } from "@heygofer/core/vault";
import type { Database } from "@heygofer/ports";
import type { MutableModels } from "@knightcode/ai";
import { accountModelsWithLocal } from "../desktop/local-models.ts";
import type { DesktopRelay } from "../desktop/relay.ts";

export interface CountedConfig {
	database: Database;
	models: ModelsConfig;
	kek: CryptoKey;
	relay?: DesktopRelay;
}

export interface CallKind {
	helper?: boolean;
	routineId?: string | null;
	background?: boolean;
}

export async function countUsage(
	config: Pick<CountedConfig, "database" | "kek">,
	accountId: string,
	botId: string,
	messages: Parameters<typeof usageByModel>[0],
	{ helper = false, routineId }: CallKind = {},
): Promise<void> {
	const deltas = usageByModel(messages);
	if (deltas.length === 0) return;
	const { database } = config;
	try {
		const plans = new Set(
			(await accountCredentials(database, config.kek, accountId).list())
				.filter((item) => item.type === "oauth")
				.map((item) => item.providerId),
		);
		await database.account(accountId, async (sql) => {
			const charged =
				routineId === undefined
					? (JSON.parse((await meta(sql, botId, "routine_input")) || "null") as { routineId?: string } | null)
							?.routineId
					: routineId;
			await recordUsage(
				sql,
				accountId,
				planCovered(deltas, plans).map((delta) => ({
					...delta,
					botId,
					...(charged ? { routineId: charged } : {}),
					...(helper ? { helper } : {}),
				})),
			);
		});
	} catch (error) {
		console.error(`bot ${botId}: usage`, error);
	}
}

export function counted<T extends MutableModels>(
	models: T,
	config: Pick<CountedConfig, "database" | "kek">,
	accountId: string,
	botId: string,
	kind: CallKind = { helper: true },
): T {
	const noted = async <R extends Parameters<typeof usageByModel>[0][number]>(reply: Promise<R>): Promise<R> => {
		const message = await reply;
		await countUsage(config, accountId, botId, [message], kind);
		return message;
	};
	return new Proxy(models, {
		get(target, prop) {
			if (prop === "complete")
				return ((model, context, options) => noted(target.complete(model, context, options))) as T["complete"];
			if (prop === "completeSimple")
				return ((model, context, options) =>
					noted(target.completeSimple(model, context, options))) as T["completeSimple"];
			if (prop === "generateImages")
				return ((model, context, options) =>
					noted(target.generateImages(model, context, options))) as T["generateImages"];
			const value = Reflect.get(target, prop);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

export async function countedModels(
	config: CountedConfig,
	accountId: string,
	botId: string,
	kind: CallKind = { helper: true },
): Promise<MutableModels> {
	return counted(await accountModelsWithLocal(config, accountId, kind.background), config, accountId, botId, kind);
}
