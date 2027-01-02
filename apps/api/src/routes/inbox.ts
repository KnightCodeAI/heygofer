import type { Principal } from "@heygofer/core/auth";
import { caughtUpAt, markCaughtUp } from "@heygofer/core/account";
import { addSubscription, AWAY_MS, Inbox, type PushSubscription, removeSubscription, takeFromOtherAccounts } from "@heygofer/core/inbox";
import { needsYouChanged } from "@heygofer/adapters";
import { appendAccountEvent } from "@heygofer/db";
import type { Sql } from "@heygofer/ports";
import type { Handlers, RouteDependencies } from "./index.ts";
import { HttpError } from "./index.ts";
import { refusal } from "./refusal.ts";

const notFound = (what: string) => new HttpError(404, "not_found", `no ${what}`);

const inInbox = <T>(deps: RouteDependencies, principal: Principal, work: (inbox: Inbox, sql: Sql) => Promise<T>): Promise<T> =>
	deps.database.account(principal.accountId, (sql) => work(new Inbox(sql, principal.accountId), sql));

export const INBOX_HANDLERS: Handlers = {
	listInbox: async (deps, principal) =>
		inInbox(deps, principal, async (inbox) => ({ items: await inbox.list({ includeDone: true }), tasks: await inbox.tasks() })),
	countEndedApps: async (deps, principal) => ({ apps: await inInbox(deps, principal, (inbox) => inbox.endedApps()) }),
	markInboxRead: async (deps, principal) => {
		const items = await inInbox(deps, principal, (inbox) => inbox.markAllRead());
		for (const item of items) await appendAccountEvent(deps.pool, principal.accountId, { kind: "inbox", item });
		return { marked: items.length };
	},
	updateInboxItem: async (deps, principal, { id, pinned, done, read }) => {
		const item = await inInbox(deps, principal, (inbox) =>
			inbox.mark(id, { ...(pinned !== undefined ? { pinned } : {}), ...(done !== undefined ? { done } : {}), ...(read !== undefined ? { read } : {}) }),
		);
		if (!item) throw notFound(`inbox item ${id}`);
		if (done !== undefined) await needsYouChanged(deps.inbox, principal.accountId, [item.botId]);
		await appendAccountEvent(deps.pool, principal.accountId, { kind: "inbox", item });
		return item;
	},
	createTask: async (deps, principal, { title, ownerBotId, due }) =>
		inInbox(deps, principal, (inbox) => inbox.addTask({ title, source: "user", ...(ownerBotId ? { ownerBotId } : {}), ...(due !== undefined ? { due } : {}) })),
	updateTask: async (deps, principal, { id, title, status, due }) => {
		const task = await inInbox(deps, principal, (inbox) =>
			inbox.updateTask(id, { ...(title !== undefined ? { title } : {}), ...(status ? { status } : {}), ...(due !== undefined ? { due } : {}) }),
		);
		if (!task) throw notFound(`task ${id}`);
		return task;
	},
	getCatchUp: async (deps, principal) => {
		const until = Date.now();
		const { since, items } = await inInbox(deps, principal, async (inbox, sql) => {
			const since = (await caughtUpAt(sql, principal.accountId)) ?? until - AWAY_MS;
			return { since, items: await inbox.since(since) };
		});
		if (items.length === 0) return { catchUp: null, until };
		return {
			until,
			catchUp: {
				since,
				summary: `${items.length} update${items.length === 1 ? "" : "s"} while you were away.`,
				finished: items.filter((item) => item.kind === "review"),
				waiting: items.filter((item) => item.kind === "approval" || item.kind === "question"),
				failed: items.filter((item) => item.kind === "failure"),
			},
		};
	},
	markCatchUpSeen: async (deps, principal, { until }) => {
		await inInbox(deps, principal, (_, sql) => markCaughtUp(sql, principal.accountId, until));
		return { ok: true };
	},
	getPushKey: async (deps) => ({ publicKey: deps.inbox.push?.publicKey ?? "" }),
	subscribePush: async (deps, principal, { subscription }) => {
		const device = subscription as PushSubscription;
		try {
			await deps.database.account(principal.accountId, (sql) => addSubscription(sql, principal.accountId, device, principal.sessionId));
			await deps.database.system("push: drop this browser from other accounts", (sql) => takeFromOtherAccounts(sql, principal.accountId, device));
		} catch (error) {
			throw refusal(error, "bad_subscription");
		}
		return { ok: true };
	},
	unsubscribePush: async (deps, principal, { endpoint }) => {
		await deps.database.account(principal.accountId, (sql) => removeSubscription(sql, endpoint));
		return { ok: true };
	},
};
