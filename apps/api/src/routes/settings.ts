import {
	backupModels,
	computerModel,
	findLocalModels,
	homeRoutingForDesktop,
	localHosts,
	localModels,
	removeLocalServer,
	saveLocalServer,
	setBackupModels,
	setComputerModel,
} from "@heygofer/adapters";
import { readDoc, updateDoc, writeDoc } from "@heygofer/core/account";
import { accountCredentials } from "@heygofer/core/vault";
import { notificationChoices, setNotificationChoices } from "@heygofer/core/inbox";
import type { Credential } from "@knightcode/ai";
import type { HomeRouting, Tailscale } from "@heygofer/protocol";
import { publish, topics } from "@heygofer/db";
import { type Handlers, localModelsConfig } from "./index.ts";
import { refusing } from "./refusal.ts";

const HOME_ROUTING = "home-routing";
const TAILSCALE = "tailscale";
const homeRoutingDefault = (): HomeRouting => ({ enabled: false, route: "desktop", failClosed: true, allowedPrivateHosts: [] });
const tailscaleDefault = (): Tailscale => ({ joined: false, hasKey: false });

export const SETTINGS_HANDLERS: Handlers = {
	getBackupModels: async (deps, principal) => ({
		models: await deps.database.account(principal.accountId, (sql) => backupModels(sql, principal.accountId)),
	}),
	setBackupModels: async (deps, principal, { models }) => ({
		models: await setBackupModels(deps.database, localModelsConfig(deps), principal.accountId, models),
	}),
	getComputerModel: async (deps, principal) => {
		const model = await deps.database.account(principal.accountId, (sql) => computerModel(sql, principal.accountId));
		return model ? { model } : {};
	},
	setComputerModel: async (deps, principal, { model }) => {
		const kept = await told(setComputerModel(deps.database, localModelsConfig(deps), principal.accountId, model));
		return kept ? { model: kept } : {};
	},
	getNotificationChoices: (deps, principal) =>
		deps.database.account(principal.accountId, (sql) => notificationChoices(sql, principal.accountId)),
	updateNotificationChoices: (deps, principal, patch) =>
		deps.database.account(principal.accountId, (sql) => setNotificationChoices(sql, principal.accountId, patch)),
	getHomeRouting: async (deps, principal) => {
		const routing = await deps.database.account(principal.accountId, (sql) =>
			readDoc(sql, principal.accountId, HOME_ROUTING, homeRoutingDefault),
		);
		return principal.client === "desktop" ? homeRoutingForDesktop(localModelsConfig(deps), principal.accountId, routing) : routing;
	},
	updateHomeRouting: async (deps, principal, patch) => {
		const reserved = new Set(await localHosts(localModelsConfig(deps), principal.accountId));
		const allowed = patch.allowedPrivateHosts?.filter((host) => !reserved.has(host.toLowerCase()));
		return deps.database.account(principal.accountId, (sql) =>
			updateDoc(sql, principal.accountId, HOME_ROUTING, homeRoutingDefault, (routing) => ({
				...routing,
				...Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)),
				...(allowed ? { allowedPrivateHosts: allowed } : {}),
			})),
		);
	},
	getLocalModels: async (deps, principal) => localModels(localModelsConfig(deps), principal.accountId),
	findLocalModels: async (deps, principal, { url, key, id }) => ({
		models: await told(findLocalModels(localModelsConfig(deps), principal.accountId, url, key, id)),
	}),
	saveLocalServer: async (deps, principal, input) =>
		modelsChanged(deps, principal.accountId, await told(saveLocalServer(localModelsConfig(deps), principal.accountId, input))),
	removeLocalServer: async (deps, principal, { id }) =>
		modelsChanged(deps, principal.accountId, await removeLocalServer(localModelsConfig(deps), principal.accountId, id)),
	getTailscale: async (deps, principal) =>
		deps.database.account(principal.accountId, (sql) => readDoc(sql, principal.accountId, TAILSCALE, tailscaleDefault)),
	joinTailscale: async (deps, principal, { authKey, exitNode }) => {
		await accountCredentials(deps.database, deps.kek, principal.accountId).modify(
			"tailscale",
			async () => ({ type: "api_key", key: authKey }) as Credential,
		);
		const state: Tailscale = { joined: true, hasKey: true, ...(exitNode ? { exitNode } : {}) };
		await deps.database.account(principal.accountId, (sql) => writeDoc(sql, principal.accountId, TAILSCALE, state));
		return state;
	},
	leaveTailscale: async (deps, principal) => {
		await accountCredentials(deps.database, deps.kek, principal.accountId).delete("tailscale");
		const state: Tailscale = { joined: false, hasKey: false };
		await deps.database.account(principal.accountId, (sql) => writeDoc(sql, principal.accountId, TAILSCALE, state));
		return state;
	},
};

const told = <T>(work: Promise<T>): Promise<T> => refusing("invalid", () => work);

async function modelsChanged<T>(deps: Parameters<NonNullable<Handlers["getLocalModels"]>>[0], accountId: string, value: T): Promise<T> {
	await publish(deps.pool, { topic: topics.accountModels(accountId) });
	return value;
}
