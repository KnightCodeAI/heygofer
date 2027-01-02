import type { Bot, RouteName, RouteRequest, RouteResponse, SignInState } from "@heygofer/protocol";
import { onboarding, readAccount, updateAccount, AccountState, listSecurityEvents, OnceRequest, recordSecurityEvent, takeDeviceTimeZone } from "@heygofer/core/account";
import { type BotInboxConfig, type BotsVoice, type LiveCalls, resolveInboxItem, setPaused } from "@heygofer/adapters";
import { claimHandle, issueTicket, listDevices, type OAuthConfig, type Principal, signOutDevices } from "@heygofer/core/auth";
import { ApiKeyError, createApiKey, listApiKeys, listApiTasks, revokeApiKey } from "@heygofer/core/api";
import {
	BotError,
	botEntity,
	connectedApps,
	createBot,
	instructionVersions,
	listBots,
	managedBotIds,
	meta,
	setManagedBots,
	SettingsStore,
	listModels,
	listProviders,
	type ModelsConfig,
	nameTaken,
	ownedBot,
	setBotFlags,
	updateBot,
} from "@heygofer/core/bots";
import {
	type AccountCredentials,
	beginEnrollment,
	checkedFields,
	completeEnrollment,
	connectApiKey,
	disconnectProvider,
	fillDefaultModel,
	hasWebSignIn,
	type ProviderAccess,
	ProviderError,
	vaultDelete,
	VaultInputError,
	vaultList,
	vaultPut,
} from "@heygofer/core/vault";
import { listGroups } from "@heygofer/core/groups";
import { RoutineStore } from "@heygofer/core/routines";
import { COMPUTER_DENIED_NOTE, historyPage, routineConversation, sinceCleared, viewOfFrames } from "@heygofer/core/threads";
import { answerClientApproval, approvalSettings, botApprovals, clientApproval, type GateContext, getApproval, replayRule, updateApprovalSettings } from "@heygofer/core/approvals";
import {
	deleteFile,
	fileRef,
	type FileStore,
	fileUrl,
	finishUpload,
	listFiles,
	pinFile,
	putFile,
	putUploadPart,
	startUpload,
	UploadError,
} from "@heygofer/core/files";
import { appendAccountEvent, framesSince } from "@heygofer/db";
import type { Database, Sql } from "@heygofer/ports";
import { TEMPLATES } from "@heygofer/protocol/templates";
import type pg from "pg";
import { CHANNEL_HANDLERS, type ChannelRoutes } from "./channel.ts";
import { GROUP_HANDLERS } from "./group.ts";
import { INBOX_HANDLERS } from "./inbox.ts";
import { BILLING_HANDLERS, type BillingRoutes } from "./billing.ts";
import { GITHUB_HANDLERS, type GitHubRoutes } from "./github.ts";
import { COMPUTER_HANDLERS, type ComputerRoutes } from "./computer.ts";
import { MEMORY_HANDLERS } from "./memory.ts";
import { NUDGE_HANDLERS } from "./nudge.ts";
import { PAGE_HANDLERS } from "./page.ts";
import { SKILL_HANDLERS } from "./skill.ts";
import { ROUTINE_HANDLERS, type RoutineRoutes } from "./routine.ts";
import { CONNECTOR_HANDLERS, type ConnectorRoutes } from "./connector.ts";
import { RECIPE_HANDLERS } from "./recipe.ts";
import { VOICE_HANDLERS } from "./voice.ts";
import { accountModelsWithLocal, botCreated, type BotNudgesConfig, type DesktopRelay, type LocalModelsConfig, preparationChanged } from "@heygofer/adapters";
import { ACCOUNT_HANDLERS } from "./account.ts";
import { THREAD_HANDLERS } from "./thread.ts";
import type { BrowserResult } from "@heygofer/core/computers";
import { SETTINGS_HANDLERS } from "./settings.ts";

export { appToolsChanged } from "./connector.ts";

export const localModelsConfig = (deps: RouteDependencies): LocalModelsConfig => ({
	pool: deps.pool,
	database: deps.database,
	kek: deps.kek,
	models: deps.models,
	...(deps.desktop ? { relay: deps.desktop } : {}),
});

async function refuseUnknownModel(deps: RouteDependencies, principal: Principal, model: Bot["model"] | undefined): Promise<void> {
	if (!model) return;
	const models = await accountModelsWithLocal(localModelsConfig(deps), principal.accountId);
	if (models.getModel(model.provider, model.modelId)) return;
	if ((await models.getAvailable()).some((item) => item.provider === model.provider && item.id === model.modelId)) return;
	throw new HttpError(400, "invalid", "Unknown model for that provider.");
}

export interface RouteDependencies {
	voice?: BotsVoice;
	liveCalls?: LiveCalls;
	pool: pg.Pool;
	database: Database;
	sessionSecret: string;
	appOrigin: string;
	oauth: OAuthConfig;
	models: ModelsConfig;
	files: FileStore;
	modelChanged(principal: Principal, botId: string, model: Bot["model"]): Promise<void>;
	credentials(accountId: string): AccountCredentials;
	kek: CryptoKey;
	devVaultOrigins: readonly string[];
	gateContext(principal: Principal, botId: string): GateContext;
	cardsChanged(accountId: string, botId: string): Promise<void>;
	inbox: BotInboxConfig;
	tellBot(accountId: string, botId: string, note: string, requestId: string): Promise<void>;
	finishRecording(accountId: string, botId: string): Promise<void>;
	pointAt(accountId: string, botId: string, x: number, y: number): Promise<BrowserResult>;
	connectorRoutes: ConnectorRoutes;
	channelRoutes: ChannelRoutes;
	routineRoutes: RoutineRoutes;
	billingRoutes: BillingRoutes;
	githubRoutes: GitHubRoutes;
	computerRoutes: ComputerRoutes;
	desktop?: DesktopRelay;
	nudges: BotNudgesConfig;
	toolChoices(accountId: string, botId: string): Promise<{ name: string; description: string; enabled: boolean }[]>;
	signIns: {
		begin(principal: Principal, provider: string): Promise<SignInState>;
		read(principal: Principal, provider: string): Promise<SignInState>;
		answer(principal: Principal, provider: string, value: string): Promise<SignInState>;
		cancel(principal: Principal, provider: string): Promise<void>;
	};
}

export type Handler<N extends RouteName> = (deps: RouteDependencies, principal: Principal, request: RouteRequest<N>) => Promise<RouteResponse<N>>;
export type Handlers = { [N in RouteName]?: Handler<N> };

export class HttpError extends Error {
	readonly status: number;
	readonly code: string;

	constructor(status: number, code: string, message?: string) {
		super(message ?? code);
		this.status = status;
		this.code = code;
	}
}

const notFound = (what: string) => new HttpError(404, "not_found", `no ${what}`);

function defined<T extends object>(value: T): Partial<T> {
	return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as Partial<T>;
}

const inAccount = <T>(deps: RouteDependencies, principal: Principal, work: (sql: Sql) => Promise<T>): Promise<T> =>
	deps.database.account(principal.accountId, work);

async function changed(deps: RouteDependencies, principal: Principal, bot: Bot): Promise<Bot> {
	await appendAccountEvent(deps.pool, principal.accountId, { kind: "bot", bot });
	return bot;
}

async function botCall<T>(work: () => Promise<T>): Promise<T> {
	try {
		return await work();
	} catch (error) {
		if (error instanceof BotError) throw new HttpError(error.status, error.code, error.message);
		throw error;
	}
}

async function uploadStep<T>(work: () => Promise<T>): Promise<T> {
	try {
		return await work();
	} catch (error) {
		if (error instanceof UploadError) throw new HttpError(400, "upload", error.message);
		throw error;
	}
}

async function providerCall<T>(work: () => Promise<T>): Promise<T> {
	try {
		return await work();
	} catch (error) {
		if (error instanceof ProviderError) throw new HttpError(error.status, error.code, error.message);
		throw error;
	}
}

const providerAccess = (deps: RouteDependencies, principal: Principal): ProviderAccess => ({
	database: deps.database,
	models: deps.models,
	credentials: deps.credentials(principal.accountId),
	accountId: principal.accountId,
	checkKey: !deps.models.devModel,
});

const TICKET_TTL_MS = 60_000;

const NOT_GIVEN: Partial<Bot> = {
	purpose: "",
	instructions: "",
	starters: [],
	appIds: [],
	approvals: "default",
	computerAccess: true,
	preparation: true,
	showTools: false,
	suggestSkills: true,
	finishCheck: true,
	notify: "input",
	privateComputer: false,
	disabledTools: [],
	sites: {},
	caps: {},
};

const templateOf = (id: string | undefined) => TEMPLATES.find((candidate) => candidate.id === id);

const templateFields = (id: string | undefined): Partial<Bot> => {
	const template = templateOf(id);
	if (!template) return {};
	const { description: purpose, instructions, avatar, connectors: appIds, starters } = template;
	return { purpose, instructions, avatar, appIds, ...(starters?.length ? { starters } : {}) };
};

async function useTemplate(sql: Sql, accountId: string, botId: string, id: string | undefined, before?: string): Promise<void> {
	if (id === before) return;
	const [template, old] = [templateOf(id), templateOf(before)];
	const routines = new RoutineStore(sql, accountId, botId);
	const untouched = (await routines.list()).filter(({ active, name, prompt }) => !active && old?.routines?.some((one) => one.name === name && one.prompt === prompt));
	for (const routine of untouched) await routines.delete(routine.id);
	for (const { name, prompt } of template?.routines ?? [])
		await routines.create({ name, prompt, triggers: [], grant: { actions: [], targets: [], limits: {} }, active: false });
	if (Boolean(template?.manager) === Boolean(old?.manager)) return;
	const store = new SettingsStore(sql, accountId, botId);
	await store.write({ ...(await store.read()), manager: template?.manager === true });
}

export async function newBot(deps: RouteDependencies, principal: Principal, { templateId, requestId, ...fields }: RouteRequest<"createBot">): Promise<Bot> {
	if (templateId && !templateOf(templateId)) throw notFound(`template ${templateId}`);
	await refuseUnknownModel(deps, principal, fields.model);
	const { accountId } = principal;
	const wanted = { ...templateFields(templateId), ...defined(fields), name: fields.name.trim() };
	const save = (making: boolean, model?: Bot["model"]) =>
		botCall(() =>
			inAccount(deps, principal, async (sql) => {
				const once = new OnceRequest(sql, accountId, "bot", requestId);
				const earlier = await once.earlier();
				const patch: Partial<Bot> = {};
				let id = earlier?.id;
				if (earlier) {
					Object.assign(patch, once.changed<Partial<Bot>>(earlier, wanted, NOT_GIVEN));
					if (patch.appIds) patch.appIds = [...new Set([...patch.appIds, ...(await connectedApps(sql, accountId))])];
					await updateBot(sql, accountId, earlier.id, { ...patch, archived: false });
					await useTemplate(sql, accountId, earlier.id, templateId, earlier.of);
				} else {
					if (await nameTaken(sql, wanted.name)) throw new BotError(409, "name_taken", `You already have a bot called ${wanted.name}. Give this one another name.`);
					if (!making) return undefined;
					id = (await createBot(sql, accountId, { ...wanted, ...(model ? { model } : {}) })).id;
					await useTemplate(sql, accountId, id, templateId);
				}
				await once.keep(id!, wanted, templateId);
				return { bot: await botEntity(sql, accountId, id!), patch };
			}),
		);
	const saved = (await save(fields.model !== undefined, fields.model)) ?? (await save(true, await fillDefaultModel(providerAccess(deps, principal))));
	const { bot, patch } = saved!;
	await botCreated(deps.nudges, { accountId, id: bot.id, preparation: bot.preparation });
	return tellOfChange(deps, principal, patch, bot);
}

async function tellOfChange(deps: RouteDependencies, principal: Principal, patch: Partial<Bot>, bot: Bot): Promise<Bot> {
	if (patch.model !== undefined) await deps.modelChanged(principal, bot.id, bot.model);
	if ([patch.computerAccess, patch.disabledTools, patch.approvals, patch.appIds].some((value) => value !== undefined))
		await deps.connectorRoutes.toolsChanged(bot.id);
	if (patch.preparation !== undefined) await preparationChanged(deps.nudges, principal.accountId, bot.id, patch.preparation);
	return changed(deps, principal, bot);
}

export const HANDLERS: Handlers = {
	getAccount: async (deps, principal) => inAccount(deps, principal, (sql) => readAccount(sql, principal.accountId)),
	updateAccount: async (deps, principal, patch) => inAccount(deps, principal, (sql) => updateAccount(sql, principal.accountId, defined(patch))),
	claimHandle: async (deps, principal, { handle, timeZone }) => {
		const result = await claimHandle(deps.database, principal.accountId, handle);
		if (result === "ok" && timeZone) await inAccount(deps, principal, (sql) => takeDeviceTimeZone(sql, principal.accountId, timeZone));
		return { result };
	},
	listSignInMethods: async (deps, principal) => {
		const { rows } = await inAccount(deps, principal, (sql) =>
			sql.query<{ provider: string; email: string | null }>("SELECT provider, email FROM identities WHERE account_id = $1", [principal.accountId]),
		);
		const label = { github: "GitHub", google: "Google", email: "Email code" } as Record<string, string>;
		const passkeys = await inAccount(deps, principal, (sql) =>
			sql.query<{ id: string; name: string | null; created_at: string }>("SELECT id, name, created_at FROM passkeys ORDER BY created_at"),
		);
		return {
			methods: rows
				.filter((row) => row.provider in label)
				.map((row) => ({ kind: row.provider as "github" | "google" | "email", label: row.email ? `${label[row.provider]} (${row.email})` : label[row.provider]! })),
			passkeys: passkeys.rows.map((row) => ({ id: row.id, name: row.name ?? "Passkey", createdAt: Number(row.created_at) })),
			linkable: (["github", "google"] as const).filter((kind) => deps.oauth[kind].clientId),
		};
	},
	listDevices: async (deps, principal) => ({ devices: await inAccount(deps, principal, (sql) => listDevices(sql, principal.sessionId)) }),
	signOutDevice: async (deps, principal, { id }) => {
		const ended = await inAccount(deps, principal, async (sql) => {
			const named = (await listDevices(sql, principal.sessionId)).find((device) => device.id === id && !device.current);
			if (!named) return 0;
			const count = await signOutDevices(sql, principal.sessionId, id);
			if (count) await recordSecurityEvent(sql, principal.accountId, { kind: "sign-in", text: `Signed out ${named.name}` });
			return count;
		});
		if (!ended) throw new HttpError(404, "not_found", "That device is not signed in.");
		return { ok: true };
	},
	signOutOtherDevices: async (deps, principal) => ({
		signedOut: await inAccount(deps, principal, async (sql) => {
			const count = await signOutDevices(sql, principal.sessionId);
			if (count)
				await recordSecurityEvent(sql, principal.accountId, { kind: "sign-in", text: `Signed out ${count} other ${count === 1 ? "device" : "devices"}` });
			return count;
		}),
	}),
	listApiKeys: async (deps, principal) => ({ keys: await inAccount(deps, principal, (sql) => listApiKeys(sql)) }),
	createApiKey: async (deps, principal, input) => {
		try {
			return await inAccount(deps, principal, async (sql) => {
				const made = await createApiKey(sql, principal.accountId, input);
				await recordSecurityEvent(sql, principal.accountId, {
					kind: "api-key",
					text: `Made the API key "${made.apiKey.name}" (${made.apiKey.scope === "work" ? "sends work" : "reads only"}, ends ${made.apiKey.hint})`,
				});
				return made;
			});
		} catch (error) {
			if (error instanceof ApiKeyError) throw new HttpError(400, error.code, error.message);
			throw error;
		}
	},
	revokeApiKey: async (deps, principal, { id }) => {
		const revoked = await inAccount(deps, principal, async (sql) => {
			const key = await revokeApiKey(sql, id);
			if (key) await recordSecurityEvent(sql, principal.accountId, { kind: "api-key", text: `Revoked the API key "${key.name}" (ends ${key.hint})` });
			return key;
		});
		if (!revoked) throw new HttpError(404, "not_found", "That key is not live.");
		return { ok: true };
	},
	listApiTasks: async (deps, principal) => ({ tasks: await inAccount(deps, principal, (sql) => listApiTasks(sql, { limit: 30 })) }),
	issueTicket: async (deps, principal, { scope }) => ({
		ticket: await issueTicket(deps.sessionSecret, principal, scope, TICKET_TTL_MS),
		expiresAt: Date.now() + TICKET_TTL_MS,
	}),
	getOnboarding: async (deps, principal) => inAccount(deps, principal, (sql) => onboarding(sql, principal.accountId)),
	listProviders: async (deps, principal) => ({ providers: await listProviders(deps.models, deps.credentials(principal.accountId)) }),
	connectProvider: async (deps, principal, { provider, apiKey, env: settings }) => {
		if (!apiKey) throw new HttpError(400, "sign_in_on_desktop", "connect this provider from the desktop app");
		return providerCall(async () => connectApiKey(providerAccess(deps, principal), provider, apiKey, checkedFields(provider, settings)));
	},
	disconnectProvider: async (deps, principal, { provider }) => {
		await disconnectProvider(deps.database, deps.credentials(principal.accountId), principal.accountId, provider);
		return { ok: true };
	},
	beginEnrollment: async (deps, principal, { provider }) => inAccount(deps, principal, (sql) => beginEnrollment(sql, principal.accountId, provider)),
	completeEnrollment: async (deps, principal, { provider, token, credential }) => {
		const result = await completeEnrollment(providerAccess(deps, principal), provider, token, credential as never);
		if (!result) throw new HttpError(410, "enrollment_expired", "start connecting again");
		return result;
	},
	beginSignIn: async (deps, principal, { provider }) => {
		if (!hasWebSignIn(provider)) throw new HttpError(400, "sign_in_on_desktop", "this sign-in is in the desktop app");
		return deps.signIns.begin(principal, provider);
	},
	readSignIn: async (deps, principal, { provider }) => deps.signIns.read(principal, provider),
	answerSignIn: async (deps, principal, { provider, value }) => deps.signIns.answer(principal, provider, value),
	cancelSignIn: async (deps, principal, { provider }) => {
		await deps.signIns.cancel(principal, provider);
		return { ok: true };
	},
	listModels: async (deps, principal) => ({
		models: await listModels(
			deps.models,
			deps.credentials(principal.accountId),
			await accountModelsWithLocal(localModelsConfig(deps), principal.accountId),
		),
	}),
	listSecurityEvents: async (deps, principal) => ({ events: await inAccount(deps, principal, (sql) => listSecurityEvents(sql)) }),
	getApprovalSettings: async (deps, principal) => inAccount(deps, principal, (sql) => approvalSettings(sql, principal.accountId)),
	updateApprovalSettings: async (deps, principal, patch) => inAccount(deps, principal, (sql) => updateApprovalSettings(sql, principal.accountId, defined(patch))),
	replayApprovalRule: async (deps, principal, { list, rule }) => inAccount(deps, principal, (sql) => replayRule(sql, principal.accountId, list, rule)),

	listApprovals: async (deps, principal, { botId }) => {
		const approvals = await inAccount(deps, principal, async (sql) => {
			const ids = botId ? [await ownedBot(sql, botId)] : (await sql.query<{ id: string }>("SELECT id FROM bots ORDER BY created_at")).rows.map((row) => row.id);
			const all = [];
			for (const id of ids) all.push(...(await botApprovals(sql, id)).map(clientApproval));
			return all;
		}).catch((error: unknown) => {
			if (error instanceof BotError) throw new HttpError(error.status, error.code, error.message);
			throw error;
		});
		return { approvals };
	},
	answerApproval: async (deps, principal, { id, decision }) => {
		const approval = await inAccount(deps, principal, (sql) => getApproval(sql, id));
		if (!approval) throw notFound(`approval ${id}`);
		const answered = await answerClientApproval(deps.gateContext(principal, approval.botId), id, decision);
		if (answered.result === "full") return answered;
		if (decision === "deny" && approval.action.tool === "computer.use")
			await deps.tellBot(principal.accountId, approval.botId, COMPUTER_DENIED_NOTE, `computer-denied:${id}`);
		await resolveInboxItem(deps.inbox, principal.accountId, { approvalId: id });
		await deps.cardsChanged(principal.accountId, approval.botId);
		return answered;
	},

	listVault: async (deps, principal) => ({ items: await inAccount(deps, principal, (sql) => vaultList(sql)) }),
	putVault: async (deps, principal, item) => {
		try {
			return await inAccount(deps, principal, (sql) => vaultPut(sql, deps.kek, principal.accountId, item, deps.devVaultOrigins));
		} catch (error) {
			if (error instanceof VaultInputError) throw new HttpError(400, "invalid", error.message.slice(0, 200));
			throw error;
		}
	},
	deleteVault: async (deps, principal, { id }) => {
		await inAccount(deps, principal, (sql) => vaultDelete(sql, principal.accountId, id));
		return { ok: true as const };
	},

	listBots: async (deps, principal, { archived }) => ({
		...(await inAccount(deps, principal, (sql) => listBots(sql, principal.accountId, archived ?? false))),
		groups: await inAccount(deps, principal, (sql) => listGroups(sql, principal.accountId)),
	}),
	createBot: (deps, principal, request) => newBot(deps, principal, request),
	listInstructionVersions: async (deps, principal, { botId }) => ({
		versions: await botCall(() =>
			inAccount(deps, principal, async (sql) => instructionVersions(sql, principal.accountId, await ownedBot(sql, botId))),
		),
	}),
	listManagedBots: async (deps, principal, { botId }) => ({
		bots: await botCall(() =>
			inAccount(deps, principal, async (sql) => {
				const ids = await managedBotIds(sql, await ownedBot(sql, botId));
				return Promise.all(ids.map((id) => botEntity(sql, principal.accountId, id)));
			}),
		),
	}),
	setManagedBots: async (deps, principal, { botId, botIds }) => {
		const bots = await botCall(() =>
			inAccount(deps, principal, async (sql) => {
				await setManagedBots(sql, botId, botIds);
				return Promise.all(botIds.map((id) => botEntity(sql, principal.accountId, id)));
			}),
		);
		for (const bot of bots) await changed(deps, principal, bot);
		return { bots };
	},
	getBot: async (deps, principal, { botId }) =>
		botCall(() => inAccount(deps, principal, async (sql) => botEntity(sql, principal.accountId, await ownedBot(sql, botId)))),
	updateBot: async (deps, principal, { botId, ...patch }) => {
		await refuseUnknownModel(deps, principal, patch.model);
		const bot = await botCall(() =>
			inAccount(deps, principal, (sql) => updateBot(sql, principal.accountId, botId, defined(patch) as Partial<Bot>)),
		);
		return tellOfChange(deps, principal, defined(patch) as Partial<Bot>, bot);
	},
	listBotTools: async (deps, principal, { botId }) => {
		await botCall(() => inAccount(deps, principal, (sql) => ownedBot(sql, botId)));
		return { tools: await deps.toolChoices(principal.accountId, botId) };
	},
	setBotApps: async (deps, principal, { botId, appIds }) => {
		const bot = await botCall(() => inAccount(deps, principal, (sql) => updateBot(sql, principal.accountId, botId, { appIds })));
		await deps.connectorRoutes.toolsChanged(botId);
		return changed(deps, principal, bot);
	},
	archiveBot: async (deps, principal, { botId }) =>
		changed(deps, principal, await botCall(() => inAccount(deps, principal, (sql) => setBotFlags(sql, principal.accountId, botId, { archived: true, pinned: false })))),
	restoreBot: async (deps, principal, { botId }) =>
		changed(deps, principal, await botCall(() => inAccount(deps, principal, (sql) => setBotFlags(sql, principal.accountId, botId, { archived: false })))),
	pauseBot: async (deps, principal, { botId }) => {
		const bot = await botCall(() => setPaused(deps.pool, deps.database, deps.routineRoutes.config.runner(), principal.accountId, botId, true));
		await deps.cardsChanged(principal.accountId, botId);
		return bot;
	},
	resumeBot: async (deps, principal, { botId }) => {
		const bot = await botCall(() => setPaused(deps.pool, deps.database, deps.routineRoutes.config.runner(), principal.accountId, botId, false));
		await deps.cardsChanged(principal.accountId, botId);
		return bot;
	},
	markUnread: async (deps, principal, { botId, unread, seen }) => {
		const { bot, marks } = await botCall(() =>
			inAccount(deps, principal, async (sql) => {
				const state = new AccountState(sql, principal.accountId);
				await ownedBot(sql, botId);
				const marks = unread ? await state.markUnread(botId) : await state.lowerUnread("bots", botId, seen);
				return { marks, bot: await botEntity(sql, principal.accountId, botId) };
			}),
		);
		await appendAccountEvent(deps.pool, principal.accountId, { kind: "bot-status", botId, ...marks });
		return bot;
	},
	setPins: async (deps, principal, { itemIds }) => ({
		itemIds: await inAccount(deps, principal, (sql) => new AccountState(sql, principal.accountId).setPins(itemIds)),
	}),
	setSections: async (deps, principal, { sections }) => ({
		sections: await inAccount(deps, principal, (sql) => new AccountState(sql, principal.accountId).setSections(sections)),
	}),
	listTemplates: async () => ({ templates: TEMPLATES }),

	getHistory: async (deps, principal, { botId, before, limit, routineId }) => {
		const cleared = await botCall(() =>
			inAccount(deps, principal, async (sql) => {
				await ownedBot(sql, botId);
				return meta(sql, botId, "cleared_at");
			}),
		);
		const routine = routineId ? await inAccount(deps, principal, (sql) => new RoutineStore(sql, principal.accountId, botId).get(routineId)) : undefined;
		if (routineId && !routine) throw notFound(`routine ${routineId}`);
		const view = sinceCleared(
			viewOfFrames(await framesSince(deps.pool, principal.accountId, botId, undefined)),
			cleared ? Number(cleared) : undefined,
		);
		return historyPage(routine ? routineConversation(view, routine) : view, before, limit);
	},

	uploadFile: async (deps, principal, { data, ...meta }) => {
		const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
		if (meta.botId) await botCall(() => inAccount(deps, principal, (sql) => ownedBot(sql, meta.botId!)));
		return putFile(deps.files, principal.accountId, { name: meta.name, kind: meta.kind ?? "attachment", ...(meta.botId ? { botId: meta.botId } : {}), mime: meta.mime }, bytes);
	},
	startUpload: async (deps, principal, meta) => {
		if (meta.botId) await botCall(() => inAccount(deps, principal, (sql) => ownedBot(sql, meta.botId!)));
		return uploadStep(() => startUpload(deps.files, principal.accountId, { ...meta, ...(meta.botId ? { botId: meta.botId } : {}) }));
	},
	uploadPart: async (deps, principal, { id, index, data }) => {
		const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
		await uploadStep(() => putUploadPart(deps.files, principal.accountId, id, index, bytes));
		return { ok: true };
	},
	finishUpload: async (deps, principal, { id }) => uploadStep(() => finishUpload(deps.files, principal.accountId, id)),
	listFiles: async (deps, principal, filter) => ({ files: await inAccount(deps, principal, (sql) => listFiles(sql, defined(filter))) }),
	getFile: async (deps, principal, { id }) => {
		const ref = await inAccount(deps, principal, (sql) => fileRef(sql, id));
		if (!ref) throw notFound(`file ${id}`);
		return { file: ref, url: fileUrl(id) };
	},
	deleteFile: async (deps, principal, { id }) => {
		await deleteFile(deps.files, principal.accountId, id);
		return { ok: true };
	},
	pinFile: async (deps, principal, { id, pinned }) => {
		const file = await inAccount(deps, principal, (sql) => pinFile(sql, id, pinned));
		if (!file) throw notFound(`file ${id}`);
		return file;
	},
	...CONNECTOR_HANDLERS,
	...CHANNEL_HANDLERS,
	...ROUTINE_HANDLERS,
	...MEMORY_HANDLERS,
	...NUDGE_HANDLERS,
	...SKILL_HANDLERS,
	...PAGE_HANDLERS,
	...INBOX_HANDLERS,
	...GROUP_HANDLERS,
	...BILLING_HANDLERS,
	...GITHUB_HANDLERS,
	...COMPUTER_HANDLERS,
	...RECIPE_HANDLERS,
	...VOICE_HANDLERS,
	...ACCOUNT_HANDLERS,
	...THREAD_HANDLERS,
	...SETTINGS_HANDLERS,
};
