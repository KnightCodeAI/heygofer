import { openAICompletionsApi } from "@knightcode/ai/api/openai-completions.lazy";
import type { CredentialStore } from "@knightcode/ai";
import { createProvider, type MutableModels, type Provider } from "@knightcode/ai/models";
import { builtinModels } from "@knightcode/ai/providers/all";
import { affordable } from "./affordable.ts";
import type { ModelOption, ProviderConnection } from "@heygofer/protocol";
import { providerFields } from "./provider-fields.ts";
import { hasWebSignIn } from "./provider-sign-in.ts";

export interface ModelsConfig {
	devModel?: { url: string; ids: readonly string[]; vision?: boolean; cost?: { input: number; output: number } };
}

export function modelsConfigFrom(settings: {
	BOTS_DEV_MODEL_URL?: string;
	BOTS_DEV_MODEL_IDS?: string;
	BOTS_DEV_MODEL_VISION?: string;
}): ModelsConfig {
	const url = settings.BOTS_DEV_MODEL_URL?.trim();
	const ids = (settings.BOTS_DEV_MODEL_IDS ?? "")
		.split(",")
		.map((id) => id.trim())
		.filter(Boolean);
	const vision = settings.BOTS_DEV_MODEL_VISION?.trim() === "1";
	return url && ids.length > 0 ? { devModel: { url, ids, ...(vision ? { vision } : {}) } } : {};
}

export const THINKING_CHOICES: readonly string[] = ["low", "medium", "high"];

export function accountModels(config: ModelsConfig, credentials?: CredentialStore): MutableModels {
	const models = builtinModels({
		...(credentials ? { credentials } : {}),
		authContext: { env: async () => undefined, fileExists: async () => false },
	});
	const dev = devModelProvider(config);
	if (dev) models.setProvider(dev);
	return affordable(models);
}

function devModelProvider(config: ModelsConfig): Provider<"openai-completions"> | undefined {
	const { url: baseUrl, ids = [], vision = false, cost } = config.devModel ?? {};
	if (!baseUrl || ids.length === 0) return undefined;
	return createProvider({
		id: "fake",
		name: "Fake model server",
		baseUrl,
		auth: {
			apiKey: {
				name: "Fake model server",
				resolve: async () => ({ auth: { apiKey: "dev" }, source: "development server" }),
			},
		},
		models: ids.map((id) => ({
			id,
			name: id,
			api: "openai-completions" as const,
			provider: "fake",
			baseUrl,
			input: vision ? (["text", "image"] as const) : (["text"] as const),
			reasoning: false,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...cost },
			contextWindow: 128_000,
			maxTokens: 4_096,
		})),
		api: openAICompletionsApi(),
	});
}

export async function listProviders(config: ModelsConfig, credentials: CredentialStore): Promise<ProviderConnection[]> {
	const held = new Set((await credentials.list()).map((item) => item.providerId));
	return accountModels(config, credentials)
		.getProviders()
		.map((provider) => ({
			provider: provider.id,
			name: provider.name,
			kind: provider.auth.apiKey ? ("api_key" as const) : ("oauth" as const),
			status: held.has(provider.id) ? ("connected" as const) : ("available" as const),
			...(provider.auth.oauth ? { signIn: true } : {}),
			...(hasWebSignIn(provider.id) ? { webSignIn: true } : {}),
			...(providerFields(provider.id) ? { fields: providerFields(provider.id)! } : {}),
			...(provider.id === "anthropic"
				? { note: "With a Claude sign-in, bots' usage bills to your extra usage, not your plan's included limits." }
				: {}),
		}));
}

export async function listModels(
	config: ModelsConfig,
	credentials: CredentialStore,
	models: MutableModels = accountModels(config, credentials),
): Promise<ModelOption[]> {
	const names = new Map(models.getProviders().map((provider) => [provider.id, provider.name]));
	const signedIn = new Set(
		(await credentials.list()).filter((item) => item.type === "oauth").map((item) => item.providerId),
	);
	return (await models.getAvailable()).map((model) => ({
		provider: model.provider,
		...(names.has(model.provider) ? { providerName: names.get(model.provider)! } : {}),
		...(signedIn.has(model.provider) ? { signIn: true } : {}),
		modelId: model.id,
		name: model.name,
		thinking: model.reasoning ? [...THINKING_CHOICES] : [],
		images: model.input.includes("image"),
		...(!signedIn.has(model.provider) && (model.cost.input > 0 || model.cost.output > 0)
			? { price: { input: model.cost.input, output: model.cost.output } }
			: {}),
	}));
}
