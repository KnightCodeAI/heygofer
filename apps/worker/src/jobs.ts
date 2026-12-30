import {
	type BotActionsConfig,
	type BotRoutinesConfig,
	type BotRunner,
	checkStuck,
	type BotComputersConfig,
	type BotNudgesConfig,
	cardsChanged,
	computerAlarm,
	DELIVERY_FAILURES_MAX,
	fireDue,
	flushPushes,
	gateContext,
	type OutgoingReply,
	rearmBot,
	retryPush,
	runNudges,
	sendReply,
	type DeletionConfig,
	finishDeletion,
	sweepDeletions,
} from "@heygofer/adapters";
import type { JobHandlers } from "@heygofer/adapters/providers/jobs/graphile";
import { isApproved } from "@heygofer/core/actions";
import { deliverAction, giveUpDelivery } from "@heygofer/core/approvals";
import { type AccountConnectors, indexPlugins, REVOKE_RETRY_MS } from "@heygofer/core/connectors";
import { isDeleted } from "@heygofer/core/auth";
import { jobKeys } from "@heygofer/ports";

export const CRONTAB = "17 4 * * * plugin-index\n41 * * * * deletion-sweep";

export interface JobRecord {
	ran(name: string): void;
}

export interface ConnectorJobs {
	connectors(accountId: string): AccountConnectors;
	fetch?: typeof fetch;
}

export function jobHandlers(
	record: JobRecord,
	runner: Pick<BotRunner, "wake">,
	actions?: BotActionsConfig,
	connectors?: ConnectorJobs,
	routines?: BotRoutinesConfig,
	computers?: BotComputersConfig,
	nudges?: BotNudgesConfig,
	deletion?: DeletionConfig,
): JobHandlers {
	return {
		"no-op": async ({ note }) => {
			console.info(`no-op job: ${note}`);
			record.ran("no-op");
		},
		"bot-alarm": async ({ botId, accountId }) => {
			if (routines && (await routines.database.system("bot alarm: deleted?", (sql) => isDeleted(sql, accountId)))) return record.ran("bot-alarm");
			if (routines) await fireDue(routines, accountId, botId);
			if (actions) await checkStuck(actions, accountId, botId).catch((error: unknown) => console.error(`bot ${botId}: stuck check`, error));
			await runner.wake(botId, accountId, async (bot) => bot.harness.resume());
			if (routines) await rearmBot(routines, accountId, botId);
			record.ran("bot-alarm");
		},
		"action-delivery": async ({ botId, accountId, actionId, failures = 0 }) => {
			if (!actions) throw new Error("action-delivery needs the actions configuration");
			const context = gateContext(actions, accountId, botId);
			let queued = false;
			try {
				if (!(await actions.database.account(accountId, (sql) => isApproved(sql, actionId)))) return;
				if (await actions.database.system("action delivery: deleted?", (sql) => isDeleted(sql, accountId))) return record.ran("action-delivery");
				await context.queueDelivery?.(actionId, failures);
				queued = true;
				if (failures >= DELIVERY_FAILURES_MAX) await giveUpDelivery(context, actionId, failures, new Error("the last send never ended"));
				else await deliverAction(context, actionId);
			} catch (error) {
				const failed = Math.min(failures + 1, DELIVERY_FAILURES_MAX);
				const last = failed === DELIVERY_FAILURES_MAX;
				console.error(`action ${actionId}: its delivery failed${last ? ` ${DELIVERY_FAILURES_MAX} times` : ""}`, error);
				await (last ? giveUpDelivery(context, actionId, failed, error) : context.queueDelivery?.(actionId, failed, true))?.catch((after: unknown) => {
					if (!queued) throw after;
					console.error(`action ${actionId}: its failure was not stored`, after);
				});
			}
			await cardsChanged(actions.pool, botId).catch((error: unknown) => console.error(`bot ${botId}: cards`, error));
			record.ran("action-delivery");
		},
		"chat-reply": async ({ botId, accountId, reply }) => {
			if (!actions?.channels) throw new Error("chat-reply needs the chat apps");
			if (await sendReply(actions.database, actions.channels, actions.jobs, { accountId, botId }, reply as unknown as OutgoingReply)) {
				await cardsChanged(actions.pool, botId).catch((error: unknown) => console.error(`bot ${botId}: cards`, error));
				await runner.wake(botId, accountId, async () => undefined).catch((error: unknown) => console.error(`bot ${botId}: wake`, error));
			}
			record.ran("chat-reply");
		},
		"plugin-index": async () => {
			if (!actions) throw new Error("plugin-index needs the database");
			const stored = await indexPlugins(actions.database, connectors?.fetch);
			console.info(`plugin index: ${stored} plugins`);
			record.ran("plugin-index");
		},
		"connector-revoke": async ({ accountId }) => {
			if (!actions || !connectors) throw new Error("connector-revoke needs the connectors");
			if (await actions.database.system("connector revoke: deleted?", (sql) => isDeleted(sql, accountId))) return record.ran("connector-revoke");
			if (!(await connectors.connectors(accountId).revokeLeftovers()))
				await actions.jobs.add("connector-revoke", { accountId }, { jobKey: jobKeys.connectorRevoke(accountId), runAt: new Date(Date.now() + REVOKE_RETRY_MS) });
			record.ran("connector-revoke");
		},
		"app-triggers": async ({ accountId }) => {
			if (!connectors) throw new Error("app-triggers needs the connectors");
			await connectors.connectors(accountId).syncAppTriggers();
			record.ran("app-triggers");
		},
		"push-flush": async ({ accountId }) => {
			if (!actions) throw new Error("push-flush needs the actions configuration");
			await flushPushes(actions, accountId);
			record.ran("push-flush");
		},
		"push-retry": async ({ accountId, endpoint, attempt }) => {
			if (!actions) throw new Error("push-retry needs the actions configuration");
			await retryPush(actions, accountId, endpoint, attempt);
			record.ran("push-retry");
		},
		nudges: async ({ botId, accountId }) => {
			if (!nudges) throw new Error("nudges needs the preparation configuration");
			if (await nudges.database.system("nudges: deleted?", (sql) => isDeleted(sql, accountId))) return record.ran("nudges");
			await runNudges(nudges, accountId, botId);
			record.ran("nudges");
		},
		"account-delete": async ({ accountId }) => {
			if (!deletion) throw new Error("account-delete needs the deletion configuration");
			await finishDeletion(deletion, accountId);
			record.ran("account-delete");
		},
		"deletion-sweep": async () => {
			if (!deletion) throw new Error("deletion-sweep needs the deletion configuration");
			const unfinished = await sweepDeletions(deletion);
			if (unfinished) console.error(`deletion sweep: ${unfinished} accounts closed over an hour ago are not deleted yet`);
			record.ran("deletion-sweep");
		},
		"computer-alarm": async ({ computer }) => {
			if (!computers) throw new Error("computer-alarm needs the computers");
			await computerAlarm(computers, computer);
			record.ran("computer-alarm");
		},
	};
}
