import type { Approval, Bot } from "@heygofer/protocol";
import { gate, getApproval } from "@heygofer/core/approvals";
import { accountBotIds, botEntity, ownedBot, updateBot } from "@heygofer/core/bots";
import { appendAccountEvent } from "@heygofer/db";
import { PANEL_LINK_TTL_MS, panelToken, type AccountConnectors } from "@heygofer/core/connectors";
import { hostEntry } from "@heygofer/core/threads";
import { closeAppSignIn, forgetAppNudges } from "@heygofer/adapters";
import type { Principal } from "@heygofer/core/auth";
import type { Handlers, RouteDependencies } from "./index.ts";
import { HttpError } from "./index.ts";
import { refusing } from "./refusal.ts";

export interface ConnectorRoutes {
	connectors(accountId: string): AccountConnectors;
	toolsChanged(botId: string): Promise<void>;
	actionTarget(accountId: string, botId: string, action: { appId: string; tool: string; args: Record<string, unknown> }): Promise<string>;
	sandboxOrigin: string;
}

const said = <T>(work: Promise<T>): Promise<T> => refusing("connector", () => work);

const notFound = (what: string) => new HttpError(404, "not_found", `no ${what}`);

const connectorsOf = (deps: RouteDependencies, principal: Principal) => deps.connectorRoutes.connectors(principal.accountId);

export async function appToolsChanged(deps: Pick<RouteDependencies, "database" | "connectorRoutes">, principal: Principal, appId: string): Promise<void> {
	const users = await deps.database.account(principal.accountId, async (sql) => {
		const ids: string[] = [];
		for (const botId of await accountBotIds(sql)) if (((await botEntity(sql, principal.accountId, botId)).appIds ?? []).includes(appId)) ids.push(botId);
		return ids;
	});
	for (const botId of users) await deps.connectorRoutes.toolsChanged(botId);
}

export const CONNECTOR_HANDLERS: Handlers = {
	listCatalog: async (deps, principal, filter) => ({
		entries: await connectorsOf(deps, principal).catalog({
			...(filter.q !== undefined ? { q: filter.q } : {}),
			...(filter.category !== undefined ? { category: filter.category } : {}),
		}),
	}),
	getCatalogEntry: async (deps, principal, { appId }) => {
		const entry = (await connectorsOf(deps, principal).catalog({ ids: [appId] }))[0];
		if (!entry) throw notFound(`app ${appId}`);
		return entry;
	},
	listAppEvents: async (deps, principal, { appId }) => ({ events: await connectorsOf(deps, principal).appEvents(appId) }),
	listAppKeyFields: async (deps, principal, { appId }) => ({
		fields: await said(connectorsOf(deps, principal).appKeyFields(appId)),
	}),
	connectApp: async (deps, principal, { appId, skills, apiKey, keys, client }) => {
		const connected = await said(
			connectorsOf(deps, principal).connectApp(appId, { skills, ...(apiKey ? { apiKey } : {}), ...(keys ? { keys } : {}), ...(client ? { client } : {}) }),
		);
		if (!connected.authorizeUrl) await closeAppSignIn(deps.inbox, principal.accountId, appId);
		return { entry: connected.entry, ...(connected.authorizeUrl ? { authorizeUrl: connected.authorizeUrl } : {}) };
	},
	listAppAccounts: async (deps, principal, { appId }) => {
		const { accounts, changed } = await connectorsOf(deps, principal).refreshAppAccounts(appId);
		if (changed) await appToolsChanged(deps, principal, appId);
		return { accounts };
	},
	addAppAccount: async (deps, principal, { appId, label, apiKey, keys }) => {
		const added = await said(connectorsOf(deps, principal).addAppAccount(appId, label, keys ?? apiKey));
		if (!added.authorizeUrl) await appToolsChanged(deps, principal, appId);
		return added;
	},
	renameAppAccount: async (deps, principal, { appId, id, label }) => {
		await said(connectorsOf(deps, principal).labelAppAccount(appId, id, label));
		await appToolsChanged(deps, principal, appId);
		return { ok: true };
	},
	removeAppAccount: async (deps, principal, { appId, id }) => {
		await said(connectorsOf(deps, principal).removeAppAccount(appId, id));
		await appToolsChanged(deps, principal, appId);
		return { ok: true };
	},
	disconnectApp: async (deps, principal, { appId }) => {
		const { ended } = await connectorsOf(deps, principal).disconnectApp(appId);
		await forgetAppNudges(deps.nudges, principal.accountId, appId);
		await closeAppSignIn(deps.inbox, principal.accountId, appId);
		return { ok: true, ...((await ended) === "kept" ? { stillAllowed: true } : {}) };
	},
	updateConnection: async (deps, principal, { appId, usageNote, permissions, name }) =>
		said(
			connectorsOf(deps, principal).updateConnection(appId, {
				...(usageNote !== undefined ? { usageNote } : {}),
				...(permissions !== undefined ? { permissions } : {}),
				...(name !== undefined ? { name } : {}),
			}),
		),
	addCustomServer: async (deps, principal, { name, url, auth, kind }) => said(connectorsOf(deps, principal).addCustomServer(name, url, auth, kind)),
	searchServerRegistry: async (deps, principal, { q }) => ({ servers: await said(connectorsOf(deps, principal).searchRegistry(q)) }),
	testServer: async (deps, principal, { url, auth, kind }) => connectorsOf(deps, principal).testServer(url, auth ?? { kind: "none" }, kind),
	checkConnection: async (deps, principal, { appId }) => {
		const entry = await said(connectorsOf(deps, principal).checkConnection(appId));
		if (entry.health?.status === "ok") await closeAppSignIn(deps.inbox, principal.accountId, appId);
		return entry;
	},
	removeCustomServer: async (deps, principal, { appId }) => {
		const { ended } = await said(connectorsOf(deps, principal).removeCustomServer(appId));
		await closeAppSignIn(deps.inbox, principal.accountId, appId);
		const bots = await deps.database.account(principal.accountId, async (sql) => {
			const changed: Bot[] = [];
			for (const botId of await accountBotIds(sql)) {
				const appIds = (await botEntity(sql, principal.accountId, botId)).appIds ?? [];
				if (appIds.includes(appId))
					changed.push(await updateBot(sql, principal.accountId, botId, { appIds: appIds.filter((id) => id !== appId) }));
			}
			return changed;
		});
		for (const bot of bots) {
			await deps.connectorRoutes.toolsChanged(bot.id);
			await appendAccountEvent(deps.pool, principal.accountId, { kind: "bot", bot });
		}
		return { ok: true, ...((await ended) === "kept" ? { stillAllowed: true } : {}) };
	},
	listHelperPresets: async (deps, principal) => ({
		presets: (await connectorsOf(deps, principal).helperPresets()).map(({ name, description, appId }) => ({ name, description, appId })),
	}),

	getPanelUrl: async (deps, principal, { botId, entryId }) => {
		const card = await panelCard(deps, principal, botId, entryId);
		const token = await panelToken(deps.sessionSecret, principal.accountId, card.resource);
		return { url: `${deps.connectorRoutes.sandboxOrigin}/panel/${token}`, expiresAt: Date.now() + PANEL_LINK_TTL_MS };
	},
	appAction: async (deps, principal, { botId, entryId, action }) => {
		const card = await panelCard(deps, principal, botId, entryId);
		const call = (typeof action === "object" && action !== null ? action : {}) as { name?: unknown; arguments?: unknown };
		const name = typeof call.name === "string" ? call.name : "";
		const args = typeof call.arguments === "object" && call.arguments !== null && !Array.isArray(call.arguments) ? (call.arguments as Record<string, unknown>) : {};
		if (!name || !(await connectorsOf(deps, principal).mcpPanelMayCall(card.appId, name)))
			throw new HttpError(400, "panel", `The panel may not call ${name || "that tool"}.`);
		const result = await gate(
			deps.gateContext(principal, botId),
			{ tool: `${card.appId}.${name}`, title: `${card.title.split(":")[0]}: ${name} (from its panel)`, target: card.appId, args },
			{ alwaysAsk: true },
		);
		await deps.cardsChanged(principal.accountId, botId);
		if (result.decision !== "ask") return {};
		const approval = await deps.database.account(principal.accountId, (sql) => getApproval(sql, result.approvalId));
		if (!approval) return {};
		const { actionId: _action, createdAt: _created, ...plain } = approval;
		return { approval: plain as Approval };
	},
};

async function panelCard(deps: RouteDependencies, principal: Principal, botId: string, entryId: string) {
	const entry = await deps.database.account(principal.accountId, async (sql) => {
		await ownedBot(sql, botId);
		return hostEntry(sql, botId, entryId);
	});
	if (entry?.kind !== "card" || entry.card.type !== "app-panel") throw notFound(`app panel ${entryId}`);
	return entry.card;
}
