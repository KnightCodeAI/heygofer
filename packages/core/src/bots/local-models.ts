import { openAICompletionsApi } from "@knightcode/ai/api/openai-completions.lazy";
import { createProvider, type MutableModels, type Provider } from "@knightcode/ai/models";
import type { ProviderStreams } from "@knightcode/ai";
import type { LocalModelServer } from "@heygofer/protocol";

const LOCAL = "local-";

export const localProviderId = (serverId: string) => `${LOCAL}${serverId}`;

export const onOwnersComputer = (model: { provider: string }) => model.provider.startsWith(LOCAL);

export function localProvider(
	server: LocalModelServer,
	fetch: typeof globalThis.fetch,
): Provider<"openai-completions"> {
	const base = openAICompletionsApi();
	const api: ProviderStreams = {
		stream: (model, context, options) => base.stream(model, context, { ...options, fetch }),
		streamSimple: (model, context, options) => base.streamSimple(model, context, { ...options, fetch }),
	};
	const id = localProviderId(server.id);
	return createProvider({
		id,
		name: server.name,
		baseUrl: server.url,
		auth: {
			apiKey: { name: server.name, resolve: async () => ({ auth: { apiKey: "local" }, source: "your computer" }) },
		},
		models: server.models.map((model) => ({
			id: model,
			name: `${model} (${server.name})`,
			api: "openai-completions" as const,
			provider: id,
			baseUrl: server.url,
			input: server.vision?.includes(model) ? (["text", "image"] as const) : (["text"] as const),
			reasoning: false,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: server.contextWindow,
			maxTokens: Math.min(8_192, Math.floor(server.contextWindow / 4)),
		})),
		api,
	});
}

export function withLocalModels<M extends MutableModels>(
	models: M,
	servers: readonly LocalModelServer[],
	fetchFor: (server: LocalModelServer) => typeof globalThis.fetch,
): M {
	for (const server of servers)
		if (server.models.length > 0) models.setProvider(localProvider(server, fetchFor(server)));
	return models;
}
