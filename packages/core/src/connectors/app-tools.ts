import { defineTool, type ToolRegistration } from "@knightcode/durable";
import type { IntegrationProvider, IntegrationTool } from "@heygofer/ports";
import { asStored } from "@heygofer/protocol";
import type { ActionIntent } from "../actions/actions.ts";
import { type GateResult, gateResult, readFailure, writeFailure } from "../actions/action-tools.ts";
import { OutcomeUnknown, STOPPED_UNSENT } from "../actions/actions.ts";
import type { AccountConnectors } from "./account.ts";
import {
	fileSlotSchemas,
	hasFileSlots,
	givesFiles,
	pinFiles,
	pinnedFiles,
	type ReadLibraryFile,
	uploadFiles,
} from "./app-files.ts";
import { resultOutput, type ShownResult } from "./long-results.ts";
import { ownWords } from "../web/own-words.ts";
import { DESTRUCTIVE_REASON, isDestructive, isRead, permissionFor } from "./permissions.ts";

export interface AppToolContext {
	provider: IntegrationProvider | undefined;
	connectors: AccountConnectors;
	accountId: string;
	appIds(): Promise<readonly string[]>;
	readFile?: ReadLibraryFile;
	signal?: AbortSignal | undefined;
}

interface ToolDeps extends AppToolContext {
	gate(
		intent: ActionIntent,
		options: { alwaysAsk: boolean | "app"; reason?: string; read?: boolean },
	): Promise<GateResult>;
	takeResult(actionId: string): ShownResult | undefined;
	readDone?(app: string, failure?: string): Promise<void>;
	writeDone?(write: { tool: string; what: string }, failure?: string): Promise<void>;
}

const definitionsCache = new WeakMap<
	IntegrationProvider,
	Map<string, { at: number; definitions: Promise<IntegrationTool[]> }>
>();

function appDefinitions(provider: IntegrationProvider, appId: string): Promise<IntegrationTool[]> {
	let cache = definitionsCache.get(provider);
	if (!cache) definitionsCache.set(provider, (cache = new Map()));
	const held = cache.get(appId);
	if (held && Date.now() - held.at < 10 * 60_000) return held.definitions;
	const definitions = provider.tools(appId);
	cache.set(appId, { at: Date.now(), definitions });
	definitions.catch(() => cache.delete(appId));
	return definitions;
}

export async function appTools(deps: ToolDeps): Promise<ToolRegistration[]> {
	const provider = deps.provider;
	const selected = await deps.appIds();
	if (!provider || selected.length === 0) return [];
	const catalog = await deps.connectors.catalog({ ids: selected });
	const connected = new Set(
		await Promise.all(selected.map(async (id) => ((await deps.connectors.latestConnection(id)) ? id : undefined))),
	);
	const tools: ToolRegistration[] = [];
	for (const app of catalog) {
		if (!connected.has(app.id) || !app.connection) continue;
		if (await deps.connectors.servers().config(app.id)) continue;
		const definitions = await appDefinitions(provider, app.id).catch((error: unknown) => {
			console.error("app tool discovery", app.id, error);
			return [];
		});
		const accounts = (app.accounts ?? []).filter((account) => account.status === "connected");
		const accountParameter = accounts.some((account) => !account.main)
			? {
					type: "string",
					description: `Which ${app.name} account to use: ${accounts.map((account) => account.label).join(", ")}. Leave it out for ${accounts.find((account) => account.main)?.label ?? "the main one"}.`,
				}
			: undefined;
		for (const definition of definitions) {
			if (definition.toolkit.slug !== app.id) continue;
			const parameters = fileSlotSchemas(definition.input_parameters) as { properties?: Record<string, unknown> };
			const withAccount =
				accountParameter && !parameters.properties?.[ACCOUNT_ARG]
					? { ...parameters, properties: { ...parameters.properties, [ACCOUNT_ARG]: accountParameter } }
					: parameters;
			const isReading = definition.tags.includes("readOnlyHint");
			const write = { tool: `${app.id}.${definition.slug}`, what: `${app.name}, ${definition.name}` };
			const done = (failure?: string) =>
				isReading ? deps.readDone?.(app.name, failure) : deps.writeDone?.(write, failure);
			tools.push(
				defineTool({
					name: definition.slug,
					description: `${app.name}: ${definition.description}${app.usageNote ? `\nOwner's usage note: ${app.usageNote}` : ""}`,
					deferred: true,
					parameters: withAccount as never,
					execute: async (given, _api, context) => {
						try {
							const args = asStored(given) as Record<string, unknown>;
							const current = await resolveTool(
								app.id,
								definition.slug,
								{ ...deps, signal: context.abortSignal },
								accountOf(args),
							);
							const schema = current.tool.input_parameters;
							let input = args;
							if (hasFileSlots(schema) && deps.readFile && provider.upload)
								input = await pinFiles(schema, input, deps.readFile);
							else if (hasFileSlots(schema) && (await givesFiles(schema, input)))
								return ownWords(`This tool takes a file, which this bot cannot send to apps yet.`);
							const other = current.account.main ? undefined : current.account.label;
							const result = await deps.gate(
								{
									tool: `${app.id}.${definition.slug}`,
									title: withFiles(`${app.name}${other ? ` (${other})` : ""}: ${definition.name}`, input),
									target: accountTarget(app.id, current.account),
									args: input,
								},
								{
									alwaysAsk: current.permission === "approval" ? "app" : false,
									...(current.destructive ? { reason: DESTRUCTIVE_REASON } : {}),
									...(current.read ? { read: true } : {}),
								},
							);
							if (result.decision !== "run") return gateResult(result);
							const response = deps.takeResult(result.actionId);
							if (result.state !== "pending")
								await done((isReading ? readFailure : writeFailure)(result.state, response?.text));
							return response ? resultOutput(response) : gateResult(result);
						} catch (error) {
							const said = error instanceof Error ? error.message : String(error);
							if (!(error instanceof NotAllowed)) await done(said);
							if (error instanceof OwnRefusal) return ownWords(said);
							return { output: [{ type: "text" as const, text: said }], isError: true };
						}
					},
				}) as ToolRegistration,
			);
		}
	}
	return tools;
}

function refuseAfterStop(signal: AbortSignal | undefined): void {
	if (signal?.aborted) throw new Error(STOPPED_UNSENT);
}

const accountTarget = (appId: string, account: { label: string; main: boolean }): string =>
	account.main ? appId : `${appId}:${account.label.toLowerCase()}`;

export async function appToolTarget(
	appId: string,
	tool: string,
	args: Record<string, unknown>,
	context: AppToolContext,
): Promise<string> {
	return accountTarget(appId, (await resolveTool(appId, tool, context, accountOf(asStored(args)))).account);
}

export async function executeAppTool(
	appId: string,
	tool: string,
	args: Record<string, unknown>,
	target: string | undefined,
	approval: "approved" | "automatic",
	context: AppToolContext,
): Promise<unknown> {
	const resolved = await resolveTool(appId, tool, context, accountOf(args)).catch((error: unknown) => {
		refuseAfterStop(context.signal);
		throw error;
	});
	const now = accountTarget(appId, resolved.account);
	if (now !== target)
		throw new Error(
			`This was checked for ${target ?? "another account"} and would now run on ${now}, so nothing was sent. Call the tool again.`,
		);
	if (resolved.permission === "approval" && approval !== "approved")
		throw new Error("This app tool needs the owner's approval.");
	const schema = resolved.tool.input_parameters;
	let input = withoutAccount(args, schema);
	if (hasFileSlots(schema)) {
		const { provider } = resolved;
		if (!context.readFile || !provider.upload) {
			if (await givesFiles(schema, input)) throw new Error(`${tool} takes a file, which cannot be sent to apps here.`);
		} else
			input = await uploadFiles(schema, input, context.readFile, async (file) => {
				refuseAfterStop(context.signal);
				return provider.upload!({ toolkit: appId, tool, name: file.name, mimeType: file.mime, bytes: file.bytes });
			});
	}
	refuseAfterStop(context.signal);
	return resolved.provider
		.execute(tool, {
			connectionId: resolved.connectionId,
			userId: context.accountId,
			args: input,
			version: resolved.tool.version,
			read: resolved.read,
			...(resolved.read && context.signal ? { signal: context.signal } : {}),
		})
		.catch((error: unknown) => {
			throw resolved.read ? error : outcomeUnknown(error);
		});
}

export const outcomeUnknown = (error: unknown) =>
	new OutcomeUnknown(error instanceof Error ? error.message : String(error), { cause: error });

class OwnRefusal extends Error {}

class NotAllowed extends OwnRefusal {}

const ENDED = new Set(["EXPIRED", "FAILED", "INACTIVE"]);

const SIGN_IN_ENDED = "This app's sign-in ended, so it needs to be reconnected in Connect apps.";

const ACCOUNT_ARG = "account";

function accountOf(args: unknown): string | undefined {
	const value = (args as Record<string, unknown> | undefined)?.[ACCOUNT_ARG];
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function withoutAccount(args: Record<string, unknown>, schema: unknown): Record<string, unknown> {
	const own = (schema as { properties?: Record<string, unknown> } | undefined)?.properties?.[ACCOUNT_ARG];
	if (own) return args;
	const { [ACCOUNT_ARG]: _account, ...rest } = args;
	return rest;
}

async function resolveTool(appId: string, slug: string, context: AppToolContext, account?: string) {
	if (!(await context.appIds()).includes(appId))
		throw new NotAllowed(`This bot has no access to ${appId}. Enable it in the bot's settings.`);
	const provider = context.provider;
	if (!provider) throw new OwnRefusal("Composio is not configured.");
	const app = (await context.connectors.catalog({ ids: [appId] }, context.signal))[0];
	if (!app?.connection) throw new OwnRefusal(`${app?.name ?? appId} needs to be connected first.`);
	const ended = async (endedConnection?: string) => {
		await context.connectors
			.appSignInEnded(appId, endedConnection)
			.catch((error: unknown) => console.error("app sign-in ended: owner not told", error));
		return new OwnRefusal(SIGN_IN_ENDED);
	};
	const named = account?.trim().toLowerCase();
	const second = app.accounts?.some((one) => !one.main && one.label.toLowerCase() === named);
	if (app.connection.status !== "connected" && !second) throw await ended();
	const tool = await provider.tool(slug, context.signal);
	const ownAccountParameter = Boolean(
		(tool.input_parameters as { properties?: Record<string, unknown> } | undefined)?.properties?.[ACCOUNT_ARG],
	);
	const chosen = await context.connectors.connectionFor(
		appId,
		ownAccountParameter ? undefined : account,
		context.signal,
	);
	if (!chosen) throw new OwnRefusal(`${appId} has no Composio connection.`);
	const connectionId = chosen.id;
	if (tool.toolkit.slug !== appId) throw new Error(`${slug} is not a tool for ${appId}.`);
	const marked = {
		name: slug,
		annotations: {
			readOnlyHint: tool.tags.includes("readOnlyHint"),
			destructiveHint: tool.tags.includes("destructiveHint"),
		},
	};
	const permission = permissionFor(app.permissions, marked, appId);
	const destructive = isDestructive(marked, appId);
	if (permission === "blocked") throw new NotAllowed("This tool is blocked in this app's permissions.");
	const status = await provider.connectionStatus(connectionId, context.signal).catch((error: unknown) => {
		if ((error as { status?: number }).status === 404) return "INACTIVE";
		throw error;
	});
	if (status !== "ACTIVE") {
		if (!ENDED.has(status)) throw new OwnRefusal(`${app.name} needs to be reconnected.`);
		throw await ended(connectionId);
	}
	if (!(await context.appIds()).includes(appId)) throw new NotAllowed(`This bot no longer has access to ${appId}.`);
	return { provider, tool, connectionId, account: chosen, permission, destructive, read: isRead(marked) };
}

function withFiles(title: string, input: Record<string, unknown>): string {
	const files = pinnedFiles(input);
	if (files.length === 0) return title;
	const size = (bytes: number) =>
		bytes < 1024
			? `${bytes} B`
			: bytes < 1024 * 1024
				? `${(bytes / 1024).toFixed(1)} KB`
				: `${(bytes / 1024 / 1024).toFixed(1)} MB`;
	return `${title} (${files.map((file) => `${file.name}, ${size(file.size)}`).join("; ")})`.slice(0, 300);
}
