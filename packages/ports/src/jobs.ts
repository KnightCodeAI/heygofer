export interface JobPayloads {
	"no-op": { note: string };
	"bot-alarm": { botId: string; accountId: string };
	"action-delivery": { botId: string; accountId: string; actionId: string; failures?: number };
	"plugin-index": Record<string, unknown>;
	"connector-revoke": { accountId: string };
	"app-triggers": { accountId: string };
	"push-flush": { accountId: string };
	"push-retry": { accountId: string; endpoint: string; attempt: number };
	"computer-alarm": { computer: string };
	nudges: { botId: string; accountId: string };
	"chat-reply": { botId: string; accountId: string; reply: Record<string, unknown> };
	"account-delete": { accountId: string };
	"deletion-sweep": Record<string, unknown>;
}

export type JobName = keyof JobPayloads;

export const JOB_NAMES = Object.keys({
	"no-op": true,
	"bot-alarm": true,
	"action-delivery": true,
	"plugin-index": true,
	"connector-revoke": true,
	"app-triggers": true,
	"push-flush": true,
	"push-retry": true,
	"computer-alarm": true,
	nudges: true,
	"chat-reply": true,
	"account-delete": true,
	"deletion-sweep": true,
} satisfies Record<JobName, true>) as JobName[];

export const jobKeys = {
	botAlarm: (botId: string) => `bot-alarm:${botId}`,
	actionDelivery: (botId: string, actionId: string) => `action-delivery:${botId}:${actionId}`,
	connectorRevoke: (accountId: string) => `connector-revoke:${accountId}`,
	appTriggers: (accountId: string) => `app-triggers:${accountId}`,
	pushFlush: (accountId: string) => `push-flush:${accountId}`,
	pushRetry: (accountId: string, device: string) => `push-retry:${accountId}:${device}`,
	computerAlarm: (computer: string) => `computer-alarm:${computer}`,
	nudges: (botId: string) => `nudges:${botId}`,
	accountDelete: (accountId: string) => `account-delete:${accountId}`,
};
