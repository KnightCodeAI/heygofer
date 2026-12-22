import {
	type BotComputersConfig,
	computerClientState,
	computerSignOut,
	CONTROL_HANDED_BACK,
	controlWaited,
	type Screens,
	setComputerControl,
	startMaintenance,
} from "@heygofer/adapters";
import type { Principal } from "@heygofer/core/auth";
import { ownedBot, SettingsStore } from "@heygofer/core/bots";
import {
	botUserFor,
	computerMeta,
	computerName,
	holdsComputer,
	parseComputerName,
	setComputerMeta,
	signedInSites,
} from "@heygofer/core/computers";
import { appendAccountEvent } from "@heygofer/db";
import type { Handlers, RouteDependencies } from "./index.ts";
import { HttpError } from "./index.ts";

export interface ComputerRoutes {
	config: BotComputersConfig;
	screens: Screens;
}

export async function computerFor(deps: RouteDependencies, principal: Principal, botId: string | undefined): Promise<string> {
	if (!botId) return computerName(principal.accountId);
	return deps.database.account(principal.accountId, async (sql) => {
		const owned = await ownedBot(sql, botId);
		const settings = await new SettingsStore(sql, principal.accountId, owned).read();
		return computerName(principal.accountId, settings.privateComputer ? owned : undefined);
	});
}

export const COMPUTER_HANDLERS: Handlers = {
	getComputer: async (deps, principal, { botId }) =>
		computerClientState(deps.computerRoutes.config, await computerFor(deps, principal, botId)),
	getScreen: async (deps, principal, { botId, mode }) =>
		deps.computerRoutes.screens.issue(await computerFor(deps, principal, botId), botId, mode),
	runMaintenance: async (deps, principal, { action, botId }) =>
		startMaintenance(deps.computerRoutes.config, await computerFor(deps, principal, botId), action),
	setControl: async (deps, principal, { botId, take }) => {
		const computer = await computerFor(deps, principal, botId);
		const state = await setComputerControl(deps.computerRoutes.config, computer, botId, take);
		const privateBot = parseComputerName(computer).botId;
		await appendAccountEvent(deps.pool, principal.accountId, { kind: "computer", state, ...(privateBot ? { botId: privateBot } : {}) });
		if (!take && (await controlWaited(deps.computerRoutes.config, computer, botId)))
			await deps.tellBot(principal.accountId, botId, CONTROL_HANDED_BACK, `control-back:${crypto.randomUUID()}`);
		return state;
	},
	getSetupScript: async (deps, principal, { botId }) => {
		const computer = await computerFor(deps, principal, botId);
		return deps.database.account(principal.accountId, async (sql) => {
			const script = (await computerMeta(sql, computer, "setup_script")) ?? "";
			const last = JSON.parse((await computerMeta(sql, computer, "setup_result")) ?? "null") as { code: number; output: string; at: number } | null;
			return { script, ...(script && last && last.code !== 0 ? { failed: { at: last.at, output: last.output } } : {}) };
		});
	},
	putSetupScript: async (deps, principal, { script, botId }) => {
		const computer = await computerFor(deps, principal, botId);
		await deps.database.account(principal.accountId, (sql) =>
			setComputerMeta(sql, principal.accountId, computer, "setup_script", script.slice(0, 100_000) || undefined),
		);
		return { script };
	},
	protectedInput: async (deps, principal, { botId, value }) => {
		const computer = await computerFor(deps, principal, botId);
		const provider = deps.computerRoutes.config.provider(computer);
		if (!(await deps.database.account(principal.accountId, (sql) => holdsComputer(sql, computer, botId))))
			throw new HttpError(409, "not_running", "The computer is not running for this bot.");
		if (!provider.desktop) throw new HttpError(501, "no_desktop", "This computer has no desktop.");
		await provider.desktop(computer, await botUserFor(botId), { action: "type", text: value });
		return { ok: true as const };
	},
	listSignIns: async (deps, principal, { botId }) => ({
		sites: await deps.database.account(principal.accountId, async (sql) => signedInSites(sql, await ownedBot(sql, botId))),
	}),
	signOutSite: async (deps, principal, { botId, site }) => {
		const computer = await computerFor(deps, principal, botId);
		const left = await computerSignOut(deps.computerRoutes.config, computer, botId, site);
		if ("error" in left) throw new HttpError(409, "not_running", left.error);
		return { sites: left };
	},
};
