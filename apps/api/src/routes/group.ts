import type { Principal } from "@heygofer/core/auth";
import { AccountState } from "@heygofer/core/account";
import { ownedBot } from "@heygofer/core/bots";
import { createGroup, deleteGroup, groupFromRequest, groupOf, MAX_MEMBERS, MIN_MEMBERS, updateGroup } from "@heygofer/core/groups";
import { hostEntries, hostEntry } from "@heygofer/core/threads";
import { GROUP_REACTIONS, groupChanged, groupView } from "@heygofer/adapters";
import { updateDoc } from "@heygofer/core/account";
import { type Reactions, toggleReaction } from "@heygofer/core/threads";
import type { Group } from "@heygofer/protocol";
import type { Sql } from "@heygofer/ports";
import type { Handlers, RouteDependencies } from "./index.ts";
import { HttpError } from "./index.ts";

const notFound = (what: string) => new HttpError(404, "not_found", `no ${what}`);

const inAccount = <T>(deps: RouteDependencies, principal: Principal, work: (sql: Sql) => Promise<T>): Promise<T> =>
	deps.database.account(principal.accountId, work);

const groupFor = async (deps: RouteDependencies, principal: Principal, groupId: string): Promise<Group> => {
	const group = await inAccount(deps, principal, (sql) => groupOf(sql, principal.accountId, groupId));
	if (!group) throw notFound(`group ${groupId}`);
	return group;
};

const changed = async (deps: RouteDependencies, principal: Principal, groupId: string): Promise<Group> => {
	await groupChanged(deps, principal.accountId, groupId);
	return groupFor(deps, principal, groupId);
};

export const GROUP_HANDLERS: Handlers = {
	createGroup: async (deps, principal, { name, memberIds, leadId, requestId }) => {
		if (memberIds.length < MIN_MEMBERS || memberIds.length > MAX_MEMBERS) throw new HttpError(400, "invalid", `a group has ${MIN_MEMBERS} to ${MAX_MEMBERS} bots`);
		if (!memberIds.includes(leadId)) throw new HttpError(400, "invalid", "the lead must be a member");
		const id = await inAccount(deps, principal, async (sql) => {
			for (const botId of memberIds) await ownedBot(sql, botId);
			const made = requestId ? await groupFromRequest(sql, requestId) : undefined;
			const group = made && (await groupOf(sql, principal.accountId, made));
			if (!group) return createGroup(sql, principal.accountId, { name, memberIds, leadId }, requestId);
			await updateGroup(sql, group, { name, memberIds, leadId });
			return group.id;
		});
		return changed(deps, principal, id);
	},
	getGroup: async (deps, principal, { groupId }) => groupFor(deps, principal, groupId),
	updateGroup: async (deps, principal, { groupId, name, memberIds, leadId, turnBudget, autoAnswer, pinned }) => {
		const group = await groupFor(deps, principal, groupId);
		const members = memberIds ?? group.memberIds;
		if (!members.includes(leadId ?? group.leadId)) throw new HttpError(400, "invalid", "the lead must be a member");
		await inAccount(deps, principal, async (sql) => {
			for (const botId of memberIds ?? []) await ownedBot(sql, botId);
			await updateGroup(sql, group, { ...(name !== undefined ? { name } : {}), ...(leadId !== undefined ? { leadId } : {}), ...(memberIds ? { memberIds } : {}), ...(turnBudget !== undefined ? { turnBudget } : {}) });
			if (pinned !== undefined || autoAnswer !== undefined)
				await new AccountState(sql, principal.accountId).setGroupFlags(groupId, {
					...(pinned !== undefined ? { pinned } : {}),
					...(autoAnswer !== undefined ? { autoAnswer } : {}),
				});
		});
		return changed(deps, principal, groupId);
	},
	deleteGroup: async (deps, principal, { groupId }) => {
		await groupFor(deps, principal, groupId);
		await inAccount(deps, principal, (sql) => deleteGroup(sql, groupId));
		return { ok: true };
	},
	reactInGroup: async (deps, principal, { groupId, entryId, emoji }) => {
		await groupFor(deps, principal, groupId);
		const view = await groupView(deps, principal.accountId, groupId, undefined, Number.MAX_SAFE_INTEGER);
		if (!view.entries.some((entry) => entry.id === entryId)) throw new HttpError(404, "not_found", `no message ${entryId}`);
		await deps.database.account(principal.accountId, (sql) =>
			updateDoc<Record<string, Reactions>>(sql, principal.accountId, GROUP_REACTIONS, () => ({}), (all) => ({
				...all,
				[groupId]: toggleReaction(all[groupId] ?? {}, entryId, emoji),
			})),
		);
		await groupChanged(deps, principal.accountId, groupId);
		return { ok: true };
	},
	getGroupHistory: async (deps, principal, { groupId, before, limit }) => {
		await groupFor(deps, principal, groupId);
		return groupView(deps, principal.accountId, groupId, before, limit);
	},
	getExchange: async (deps, principal, { botId, entryId }) =>
		inAccount(deps, principal, async (sql) => {
			await ownedBot(sql, botId);
			const row = await hostEntry(sql, botId, entryId);
			if (row?.kind !== "bot-message") throw notFound(`bot message ${entryId}`);
			const messages = (await hostEntries(sql, botId))
				.flatMap((entry) => (entry.kind === "bot-message" && entry.peerBotId === row.peerBotId ? [entry] : []))
				.map((entry) => ({ from: entry.direction === "to" ? botId : entry.peerBotId, intent: entry.intent, text: entry.text, createdAt: entry.createdAt }));
			return { peerBotId: row.peerBotId, messages };
		}),
};
