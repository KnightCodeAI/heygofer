import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import {
	type BotActionsConfig,
	type BotComputersConfig,
	botComputer,
	computerProviders,
	createDesktopRelay,
	createScreens,
	type BotNudgesConfig,
	type BotRoutinesConfig,
	dispatchEvent,
	slackFields,
	type SlackLearned,
	type BotRunner,
	cardsChanged,
	channelToBot,
	countedModels,
	resolveInboxItem,
	createBotHost,
	groupView,
	answerGroup,
	postToGroup,
	stopGroup,
	ownerPresence,
	createBotRunner,
	accountConnectors,
	appActionTarget,
	gateContext,
	inputHooks,
	openChannels,
	learnStyleFromGmail,
	noteInput,
	toolsChanged,
	wakeBot,
	wakeRun,
	webSignIns,
	voice,
	LiveCalls,
	deleteAccount,
} from "@heygofer/adapters";
import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import { recordSecurityEvent } from "@heygofer/core/account";
import { answerClientApproval, botApprovals, getApproval, type OutsideSource } from "@heygofer/core/approvals";
import { COMPUTER_DENIED_NOTE, viewOfFrames } from "@heygofer/core/threads";
import { groupMessage, groupOf } from "@heygofer/core/groups";
import { withAttachedFiles } from "@heygofer/core/files";
import { mailEvent } from "@heygofer/core/routines";
import { liveSessions, sessionLive, sha256, verifyTicket } from "@heygofer/core/auth";
import type { FakeSeed, InboxItem } from "@heygofer/protocol";
import { importSeed } from "./dev-seed.ts";
import { accountBotIds, accountModels, BotError, SettingsStore } from "@heygofer/core/bots";
import { accountCredentials, signedInToProvider } from "@heygofer/core/vault";
import { type AccountConnectors, type ConnectorsConfig, REVOKE_RETRY_MS } from "@heygofer/core/connectors";
import { jobKeys } from "@heygofer/ports";
import { appendAccountEvent, framesSince, publish, scopedDatabase, topics } from "@heygofer/db";
import { createApp } from "./app.ts";
import { holdDiscordGateway, questionsAnswered } from "@heygofer/adapters";
import { CARD_ENDED, type ChatAppRouting, type RouteJudge, setChannelTitle, spendSlackCode } from "@heygofer/core/channels";
import { modelHelper } from "@heygofer/core/memory";
import { botFrame, botModelChanged, type BotWork, channelFiles } from "./bot-frames.ts";
import { askDuringCall } from "./live-ask.ts";
import type { ApiComposition } from "./composition.ts";
import { SocketHub } from "./sockets/hub.ts";
import { serveSockets } from "./sockets/serve.ts";

export interface ApiServer {
	server: Server;
	port: number;
	runner: BotRunner;
	connectors(accountId: string): AccountConnectors;
	nudges: BotNudgesConfig;
	routines: BotRoutinesConfig;
	computerFile(accountId: string, botId: string, path: string): Promise<Uint8Array | undefined>;
	computerFiles(accountId: string, botId: string): Promise<string[]>;
	stop(): Promise<void>;
}

const HEARINGS_END_MS = 20_000;

export interface ApiServerOptions {
	idleMs?: number;
	leaseTtlMs?: number;
	sessionRecheckMs?: number;
	imessageAnswerMs?: number;
	observations?: BotNudgesConfig["observations"];
}

export async function startApi(composition: ApiComposition, options: ApiServerOptions = {}): Promise<ApiServer> {
	const pool = composition.database.pool;
	const database = scopedDatabase(pool);
	const tellBot = (accountId: string, botId: string, note: string, requestId: string, carries?: OutsideSource) =>
		wakeRun(pool, runner, accountId, botId, noteInput(note, requestId, { carries }));
	const wake = (accountId: string, botId: string) => wakeBot(pool, runner, accountId, botId);
	const channels = openChannels(composition.channels, { database, kek: composition.kek, sessionSecret: composition.sessionSecret, appOrigin: composition.appOrigin });
	const judge: RouteJudge = (accountId, model, system, user, botId) =>
		modelHelper(countedModels({ database, models: composition.models, kek: composition.kek }, accountId, botId, { helper: true, routineId: null }), model)(system, user);
	const hearings = new Set<Promise<unknown>>();
	const chatRouting: ChatAppRouting = {
		database,
		judge,
		toBot: (link, inbound, options) =>
			channelToBot(pool, database, runner, link, inbound, options, {
				senders: channels.senders,
				appOrigin: composition.appOrigin,
				approvals: (link, decision, card) => answerFromChat(link.accountId, link.botId, decision, card),
				questions: (link, answered) => questionsAnswered(work.cards, link.accountId, link.botId, answered),
				files: channelFiles(work, composition.transcribeUrl),
			}),
		notice: (channel, externalChat, text) => channels.chatNotice(channel, externalChat, text),
	};
	const botChannels = {
		senders: channels.senders,
		appOrigin: composition.appOrigin,
		mailDomain: composition.channels.mailDomain,
		voiceNotes: { database, storage: composition.storage, kek: composition.kek },
	};
	const push = composition.push ? { push: composition.push } : {};
	const routines: BotRoutinesConfig = { pool, database, runner: () => runner, jobs: composition.jobs, ...push };
	const { sandboxOrigin, panelAncestors, ...connectorEdges } = composition.connectors;
	const connectorConfig = {
		...connectorEdges,
		appOrigin: composition.appOrigin,
		retryRevokes: (accountId: string) =>
			composition.jobs.add("connector-revoke", { accountId }, { jobKey: jobKeys.connectorRevoke(accountId), runAt: new Date(Date.now() + REVOKE_RETRY_MS) }),
		retryAppTriggers: (accountId: string) =>
			composition.jobs.add("app-triggers", { accountId }, { jobKey: jobKeys.appTriggers(accountId), runAt: new Date(Date.now() + REVOKE_RETRY_MS) }),
		onInbox: (accountId: string, item: InboxItem) => appendAccountEvent(pool, accountId, { kind: "inbox", item }),
		onConnected: (accountId: string, appId: string) => {
			if (appId === "gmail") void learnStyleFromGmail(connectors, { database, models: composition.models, kek: composition.kek }, accountId);
			void database
				.account(accountId, (sql) => accountBotIds(sql))
				.then((ids) => Promise.all(ids.map((botId) => toolsChanged(pool, botId))))
				.catch((error: unknown) => console.error("app connected: bots not told", error));
		},
	};
	const connectors: ConnectorsConfig = { ...connectorConfig, database, storage: composition.storage };
	const desktop = createDesktopRelay(pool, composition.fanout);
	const computers: BotComputersConfig = {
		pool,
		database,
		jobs: composition.jobs,
		storage: composition.storage,
		kek: composition.kek,
		provider: composition.computerProvider ?? computerProviders(composition.computers, database),
		metered: Boolean(composition.stripe.secretKey),
		home: { pool, database, kek: composition.kek, models: composition.models, relay: desktop },
		...(composition.computers.idleMs ? { idleMs: composition.computers.idleMs } : {}),
		...push,
	};
	const screens = createScreens({
		computers,
		secret: composition.sessionSecret,
		origin: composition.appOrigin,
		fanout: composition.fanout,
	});
	const nudges: BotNudgesConfig = { pool, database, models: composition.models, kek: composition.kek, jobs: composition.jobs, runner: () => runner, connectors, ...push, ...(options.observations ? { observations: options.observations } : {}) };
	const actions: BotActionsConfig = {
		pool,
		database,
		models: composition.models,
		kek: composition.kek,
		jobs: composition.jobs,
		tellBot,
		wakeBot: wake,
		connectors,
		channels: botChannels,
		harnessOf: (botId) => runner.held(botId)?.harness,
		...(composition.events.githubApp ? { githubApp: composition.events.githubApp } : {}),
		...(composition.adapters ? { adapters: composition.adapters } : {}),
		...push,
		devVaultOrigins: composition.devVaultOrigins,
	};
	const answerFromChat = async (accountId: string, botId: string, decision: "allow" | "deny", card: string): Promise<string> => {
		const approval = (await database.account(accountId, (sql) => botApprovals(sql, botId, "pending"))).find((one) => one.id === card);
		if (!approval) return CARD_ENDED;
		const where = `${composition.appOrigin}/bots/${encodeURIComponent(botId)}`;
		if (approval.action.spend !== undefined || approval.why?.kind === "spend")
			return `"${approval.action.title}" is a purchase: confirm it with your passkey in HeyGofer: ${where}`;
		const { result } = await answerClientApproval(gateContext(actions, accountId, botId), approval.id, decision);
		const denied = decision === "deny" && (await database.account(accountId, (sql) => getApproval(sql, card)))?.state === "denied";
		if (denied && approval.action.tool === "computer.use") await tellBot(accountId, botId, COMPUTER_DENIED_NOTE, `computer-denied:${approval.id}`);
		await resolveInboxItem({ pool, database, jobs: composition.jobs, ...push }, accountId, { approvalId: approval.id });
		await cardsChanged(pool, botId);
		if (decision === "allow" && result === "ok") return `Allowed: ${approval.action.title}.`;
		if (denied) return `Declined: ${approval.action.title}.`;
		return `"${approval.action.title}" was already answered or has expired.`;
	};
	const speech = voice({
		credentials: (accountId) => accountCredentials(database, composition.kek, accountId),
		...(composition.transcribeUrl ? { apiUrl: composition.transcribeUrl } : {}),
	});
	const host = createBotHost(pool, {
		desktop,
		voice: speech,
		...(options.observations ? { observations: options.observations } : {}),
		models: composition.models,
		storage: composition.storage,
		kek: composition.kek,
		fanout: composition.fanout,
		jobs: composition.jobs,
		tellBot,
		wakeBot: wake,
		connectors: connectorConfig,
		channels: botChannels,
		runner: () => runner,
		...(composition.transcribeUrl ? { transcribeUrl: composition.transcribeUrl } : {}),
		...(composition.events.githubApp ? { githubApp: composition.events.githubApp } : {}),
		...(composition.adapters ? { adapters: composition.adapters } : {}),
		...push,
		computers,
		devVaultOrigins: composition.devVaultOrigins,
		...(composition.searchKey ? { searchKey: composition.searchKey } : {}),
		...(composition.web ? { web: composition.web } : {}),
	});
	const files = { database, storage: composition.storage, kek: composition.kek };
	const credentials = (accountId: string) => accountCredentials(database, composition.kek, accountId);
	const signIns = webSignIns(pool, composition.fanout);
	const inputs = inputHooks(pool, composition.fanout, host.inputHooks);
	const runner = createBotRunner({
		inputHooks: host.inputHooks,
		pool,
		fanout: composition.fanout,
		harnessOptions: host.harnessOptions,
		onOpen: async (bot) => {
			await host.onOpen(bot);
			await inputs.onOpen(bot);
		},
		onClose: async (bot) => {
			inputs.onClose(bot);
			await host.onClose(bot);
		},
		onWake: (bot, wake) => host.onWake(bot, wake),
		...(options.idleMs !== undefined ? { idleMs: options.idleMs } : {}),
		...(options.leaseTtlMs !== undefined ? { leaseTtlMs: options.leaseTtlMs } : {}),
	});
	const groupsConfig = { pool, database, models: composition.models, kek: composition.kek };
	const work: BotWork = {
		pool,
		database,
		runner,
		files,
		models: composition.models,
		cards: { database, inbox: { pool, database, jobs: composition.jobs, ...push }, computers, tellBot },
		computers,
	};
	const liveCalls = new LiveCalls({
		apiBase: composition.transcribeUrl ?? "https://api.openai.com/v1",
		key: (accountId) => speech.liveKey(accountId),
		bot: async (accountId, botId) => {
			const settings = await database.account(accountId, async (sql) => {
				const found = await sql.query("SELECT 1 FROM bots WHERE id = $1", [botId]);
				return found.rows.length ? new SettingsStore(sql, accountId, botId).read() : undefined;
			});
			if (!settings) return undefined;
			const view = viewOfFrames(await framesSince(pool, accountId, botId, undefined));
			const history = view.entries.flatMap((entry) =>
				entry.kind === "message" && !entry.from && entry.text.trim() ? [{ role: entry.role === "user" ? ("user" as const) : ("assistant" as const), text: entry.text }] : [],
			);
			return { bot: { name: settings.name, purpose: settings.purpose }, history };
		},
		ask: (accountId, botId, text) =>
			askDuringCall(
				{
					pool,
					fanout: composition.fanout,
					submit: (account, bot, words, requestId) => botFrame(work, { accountId: account }, bot, { type: "submit", botId: bot, text: words, requestId }),
				},
				accountId,
				botId,
				text,
			),
	});

	const app = createApp({
		pool,
		expectedMigrations: composition.expectedMigrations,
		...(composition.version ? { version: composition.version } : {}),
		routes: {
			pool,
			database,
			sessionSecret: composition.sessionSecret,
			models: composition.models,
			files,
			modelChanged: (principal, botId, model) => botModelChanged(work, principal.accountId, botId, model),
			nudges,
			credentials,
			kek: composition.kek,
			devVaultOrigins: composition.devVaultOrigins,
			gateContext: ({ accountId }, botId) => gateContext({ ...actions, pressedByOwner: true }, accountId, botId),
			cardsChanged: async (accountId, botId) => {
				await cardsChanged(pool, botId);
				if (!runner.held(botId))
					void runner.wake(botId, accountId).catch((error: unknown) => console.error(`bot ${botId}: cards`, error));
			},
			inbox: { pool, database, jobs: composition.jobs, ...push },
			tellBot,
			connectorRoutes: {
				connectors: (accountId) => accountConnectors(connectors, composition.kek, accountId),
				toolsChanged: (botId) => toolsChanged(pool, botId),
				actionTarget: (accountId, botId, action) => appActionTarget(connectors, composition.kek, accountId, botId, action),
				sandboxOrigin,
			},
			signIns: {
				begin: ({ accountId }, provider) => {
					const store = credentials(accountId);
					return signIns.begin(accountId, provider, async (interaction) => {
						await accountModels(composition.models, store).login(provider, "oauth", interaction);
						await signedInToProvider({ database, models: composition.models, credentials: store, accountId }, provider);
					});
				},
				read: ({ accountId }, provider) => signIns.read(accountId, provider),
				answer: ({ accountId }, provider, value) => signIns.answer(accountId, provider, value),
				cancel: ({ accountId }, provider) => signIns.cancel(accountId, provider),
			},
			signedIn: (accountId, text) =>
				database.account(accountId, (sql) => recordSecurityEvent(sql, accountId, { kind: "sign-in", text })).catch((error: unknown) => console.error("security log", error)),
			routineRoutes: { config: routines, appOrigin: composition.appOrigin },
			computerRoutes: { config: computers, screens },
			toolChoices: (accountId, botId) => host.toolChoices(botId, accountId),
			pointAt: async (accountId, botId, x, y) => {
				const computer = await botComputer(computers, actions, { storage: composition.storage }, accountId, botId);
				try {
					return await computer.pointAt(x, y);
				} finally {
					await computer.release();
				}
			},
			finishRecording: async (accountId, botId) => {
				const computer = await botComputer(computers, actions, { storage: composition.storage }, accountId, botId);
				try {
					await computer.finishRecording();
				} finally {
					await computer.release();
				}
			},
			desktop,
			githubRoutes: composition.events.githubApp ? { app: composition.events.githubApp } : {},
			billingRoutes: { stripe: composition.stripe, appOrigin: composition.appOrigin, jobs: composition.jobs },
			routines: {
				dispatch: (event, perAccount) => dispatchEvent(routines, event, perAccount),
				slackFields: (event) => {
					const learned: SlackLearned = new Map();
					return (accountId) => slackFields({ database, slack: channels.slack }, event, accountId, learned);
				},
				...(composition.events.githubApp ? { github: { webhookSecret: composition.events.githubApp.webhookSecret, appId: composition.events.githubApp.appId } } : {}),
				...(composition.events.appEventsSecret ? { appEventsSecret: composition.events.appEventsSecret } : {}),
				connectors: (accountId) => accountConnectors(connectors, composition.kek, accountId),
			},
			channelRoutes: {
				mailDomain: composition.channels.mailDomain,
				telegram: Boolean(channels.telegram),
				chatApps: channels.chatApps,
				imessage: channels.imessage,
				...(composition.channels.slack.clientId ? { slackInstallUrl: (accountId: string) => channels.slack.installUrl(accountId) } : {}),
			},
			...(channels.mail?.sender
				? {
						sendMail: async (message: { to: string; subject: string; text: string }) => {
							const failed = async (why: string) => console.error(`sign-in mail to ${(await sha256(`${composition.sessionSecret} ${message.to}`)).slice(0, 8)}: ${why}`);
							const sent = await channels.mail!.sender!.send({ ...message, from: `HeyGofer <signin@${channels.mail!.domain}>` }).catch(async (error: unknown) => {
								await failed(error instanceof Error ? error.message.split(":")[0]! : "no answer");
								throw error;
							});
							if (sent?.undelivered) await failed(sent.undelivered === "bounced" ? "it bounced" : "the mail service blocks the address or the sender");
						},
					}
				: {}),
			channels: {
				routing: {
					database,
					judge,
					toBot: (link, inbound, options) =>
						channelToBot(pool, database, runner, link, inbound, options, {
							senders: channels.senders,
							appOrigin: composition.appOrigin,
							approvals: (link, decision, card) => answerFromChat(link.accountId, link.botId, decision, card),
				questions: (link, answered) => questionsAnswered(work.cards, link.accountId, link.botId, answered),
							files: channelFiles(work, composition.transcribeUrl),
						}),
					telegramNotice: async (chatId, text) => {
						await channels.telegram?.notice(chatId, text);
					},
					slackNotice: async (accountId, externalChat, text) => {
						await channels.slack.notice(accountId, externalChat, text);
					},
					slackChannelName: (accountId, externalChat) => channels.slack.channelName(accountId, externalChat),
					mailRoutines: async (botId, mail) => {
						const { fired, before } = await dispatchEvent(routines, mailEvent(mail, botId));
						return fired + before;
					},
					mailArrived: (botId) => publish(pool, { topic: topics.botMail(botId) }),
					files: { database, storage: composition.storage, kek: composition.kek },
				},
				...(channels.telegram ? { telegram: channels.telegram } : {}),
				slackDownload: (accountId, team, url) => channels.slack.download(accountId, team, url),
				slackClearChoices: (choice) => channels.slack.clearChoices(choice),
				...(composition.channels.slack.signingSecret ? { slackSigningSecret: composition.channels.slack.signingSecret } : {}),
				...(channels.inboundMailSecret ? { inboundMailSecret: channels.inboundMailSecret } : {}),
				chatApps: {
					routing: chatRouting,
					...(channels.whatsapp ? { whatsapp: channels.whatsapp } : {}),
					...(channels.teams ? { teams: channels.teams } : {}),
					...(channels.googleChat ? { googleChat: channels.googleChat } : {}),
					imessage: channels.imessage,
					...(options.imessageAnswerMs ? { imessageAnswerMs: options.imessageAnswerMs } : {}),
					hearings,
				},
				completeSlackInstall: async (query) => {
					if (!(await database.system("slack: use up an install code", (sql) => spendSlackCode(sql, query.code ?? "")))) return "failed";
					const install = await channels.slack.completeInstall(query);
					if (install.outcome !== "installed") return install.outcome;
					await database.account(install.accountId, async (sql) => {
						await sql.query(
							"INSERT INTO slack_teams (team_id, account_id, owner_user_id) VALUES ($1, $2, $3) ON CONFLICT (team_id, account_id) DO UPDATE SET owner_user_id = excluded.owner_user_id",
							[install.team, install.accountId, install.ownerUserId ?? null],
						);
						if (install.teamName && install.ownerUserId)
							await setChannelTitle(sql, install.accountId, `slack:${install.team}:${install.ownerUserId}`, install.teamName);
					});
					await credentials(install.accountId).modify(`slack:${install.team}`, async () => ({ type: "api_key", key: install.token, ...(install.scope ? { scope: install.scope } : {}) }));
					return "installed";
				},
			},
			oauth: composition.oauth,
			appOrigin: composition.appOrigin,
			desktopOrigin: composition.desktopOrigin,
			voice: speech,
			liveCalls,
			devRoutes: composition.devRoutes,
			...(composition.devRoutes
				? {
						devSeed: (accountId: string, seed: FakeSeed) =>
							importSeed(
								{
									database,
									kek: composition.kek,
									devVaultOrigins: composition.devVaultOrigins,
									runner: () => runner,
								},
								accountId,
								seed,
							),
					}
				: {}),
			...(composition.webRoot ? { webRoot: composition.webRoot } : {}),
			deleteAccount: (accountId, answerWithinMs) =>
				deleteAccount(
					{
						pool,
						database,
						storage: composition.storage,
						jobs: composition.jobs,
						runner: () => runner,
						computer: computers.provider,
						stripe: composition.stripe,
						connectors: (id) => accountConnectors(connectors, composition.kek, id),
						...(composition.connectors.integration ? { integration: composition.connectors.integration } : {}),
						...(answerWithinMs === undefined ? {} : { answerWithinMs }),
					},
					accountId,
				),
			panels: { storage: composition.storage, ancestors: panelAncestors },
		},
	});
	const server = await new Promise<Server>((resolve) => {
		const started = serve({ fetch: app.fetch, port: composition.port, hostname: "0.0.0.0" }, () => resolve(started as Server));
	});
	const stopDiscord = channels.discord ? holdDiscordGateway(pool, channels.discord, chatRouting, hearings) : undefined;
	const hub = new SocketHub(composition.fanout);
	const socketTicket = (ticket: string) => verifyTicket(composition.sessionSecret, database, ticket, "socket");
	const handle = (principal: { accountId: string }, botId: string, frame: Parameters<typeof botFrame>[3]) => botFrame(work, principal, botId, frame);
	const open = async ({ accountId }: { accountId: string }, botId: string) => {
		const { rows } = await database.account(accountId, (sql) => sql.query("SELECT 1 FROM bots WHERE id = $1", [botId]));
		if (rows.length > 0) await runner.wake(botId, accountId);
	};
	const closeSockets = serveSockets(server, {
		screens,
		calls: () => liveCalls.opened(),
		...(options.sessionRecheckMs ? { sessionRecheckMs: options.sessionRecheckMs } : {}),
		liveSessions: async (sessionIds) => new Set((await database.system("open sign-ins", (sql) => liveSessions(sql, sessionIds))).keys()),
		desktop: {
			pool,
			relay: desktop,
			verifyTicket: socketTicket,
			sessionLive: (accountId, sessionId) => sessionLive(database, accountId, sessionId),
		},
		bot: {
			pool,
			hub,
			verifyTicket: async (ticket, botId) => {
				const principal = await socketTicket(ticket);
				if (!principal) return undefined;
				const { rows } = await database.account(principal.accountId, (sql) => sql.query("SELECT 1 FROM bots WHERE id = $1", [botId]));
				return rows.length > 0 ? principal : undefined;
			},
			handle,
			open,
		},
		ui: {
			pool,
			hub,
			verifyTicket: socketTicket,
			handle,
			open,
			isNotFound: (error) => error instanceof BotError && error.status === 404,
			presence: (principal) => ownerPresence({ pool, database, jobs: composition.jobs, ...push }, principal.accountId, true),
			groups: {
				view: async (principal, groupId) => {
					const group = await database.account(principal.accountId, (sql) => groupOf(sql, principal.accountId, groupId));
					return group && groupView(groupsConfig, principal.accountId, groupId, undefined, Number.MAX_SAFE_INTEGER);
				},
				submit: async (principal, groupId, frame) => {
					const { requestId, attachments } = frame;
					const text = await database.account(principal.accountId, (sql) => groupMessage(sql, groupId, frame));
					const posted = attachments?.length
						? await withAttachedFiles(files, principal.accountId, text, attachments, false)
						: text;
					await postToGroup(groupsConfig, principal.accountId, groupId, typeof posted === "string" ? posted : text, requestId);
					void answerGroup(groupsConfig, principal.accountId, groupId).catch((error: unknown) => console.error(`group ${groupId} run failed`, error));
				},
				stop: (principal, groupId) => stopGroup(groupsConfig, principal.accountId, groupId),
			},
		},
	});

	return {
		server,
		port: (server.address() as AddressInfo).port,
		runner,
		connectors: (accountId) => accountConnectors(connectors, composition.kek, accountId),
		nudges,
		routines,
		async computerFile(accountId, botId, path) {
			const computer = await botComputer(computers, actions, { storage: composition.storage }, accountId, botId);
			try {
				const read = await computer.readFile(path);
				return "bytes" in read ? read.bytes : undefined;
			} finally {
				await computer.release();
			}
		},
		async computerFiles(accountId, botId) {
			const computer = await botComputer(computers, actions, { storage: composition.storage }, accountId, botId);
			try {
				const listed = await computer.env.listDir(computer.env.cwd, BACKGROUND_CONTEXT);
				return listed.ok
					? listed.value.filter((entry) => entry.kind === "file" && !entry.name.startsWith(".")).map((entry) => entry.name)
					: [];
			} finally {
				await computer.release();
			}
		},
		async stop() {
			stopDiscord?.();
			closeSockets();
			hub.close();
			signIns.close();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			await Promise.race([Promise.allSettled(hearings), new Promise((resolve) => setTimeout(resolve, HEARINGS_END_MS).unref())]);
			await runner.drain();
		},
	};
}
