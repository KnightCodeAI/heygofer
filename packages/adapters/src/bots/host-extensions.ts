import { storedText } from "@heygofer/protocol";
import { desktopExec, desktopScreen } from "../desktop/desktop.ts";
import { sideRoutine } from "./alongside.ts";
import { countedModels, countUsage } from "./counted-models.ts";
import { publicOnlyFetch } from "../network/public-fetch.ts";
import { transcribeFile } from "../voice/transcribe.ts";
import { NoVoiceKey } from "../voice/index.ts";
import { cardsChanged, gateContext, postFiles } from "./actions.ts";
import { OTHERS_KEY, RUN_KEY } from "../channels/turn-marks.ts";
import {
	callingLane,
	callingRoutine,
	callingRunStopped,
	inItsConversation,
	lockSettling,
	pendingRoutine,
	routineRunIn,
	runGrant,
	runningBeside,
	turnInputs,
} from "./lane.ts";
import { checkedComputerTool, computerAllowed } from "./bot-computer.ts";
import { sendProgress } from "./channels.ts";
import { followComputerUse } from "./computer-model.ts";
import { accountConnectors, botApps, checkBotTool } from "./connectors.ts";
import { fleetDeps } from "./fleet.ts";
import type { HostContext } from "./host-context.ts";
import { PROGRESS_GAP_MS, context, maskValues } from "./host-context.ts";
import { helperOf, memoryAgent } from "./memory.ts";
import { chainHop, otherBots, sendBotMessage } from "./messages.ts";
import { myComputerTool } from "./my-computer.ts";
import { myScreenTools } from "./my-screen.ts";
import { botPreparedTools, observerExtension } from "./nudges.ts";
import { ownerCards } from "./owner-cards.ts";
import { quickUpdatesModel } from "./quick-updates.ts";
import { rearmBot, routinesChanged } from "./routines.ts";
import { updateOwnSettings } from "./self-settings.ts";
import { botVaultTools } from "./vault.ts";
import { AccountState, readAccount } from "@heygofer/core/account";
import { actionsTool, recentActions, writeFailure } from "@heygofer/core/actions";
import {
	approvalSettings,
	computerChecker,
	gate,
	isOutside,
	markOutside,
	noteChecker,
	rulesTool,
	siteChecker,
} from "@heygofer/core/approvals";
import { usageTool } from "@heygofer/core/billing";
import { type BotAgent, botExtensions, choosableTools } from "@heygofer/core/agent";
import { oldMessageShortener } from "@heygofer/core/memory";
import { accountModels, botModel, meta, setMeta, talkingStyleOf, updateBotTool } from "@heygofer/core/bots";
import { chatMessages, progressLine, inboxTools } from "@heygofer/core/channels";
import { forgetPageOf, readSavedSteps, savedStepsText } from "@heygofer/core/computers";
import {
	availableImageModels,
	botKnowledge,
	botOutput,
	getFile,
	imageTool,
	readFileTool,
	transcribeTool,
	voiceNoteTool,
} from "@heygofer/core/files";
import { fleetTools, messageBotTool, startHelperTool, teamText } from "@heygofer/core/groups";
import { pageTools } from "@heygofer/core/pages";
import type { Sql } from "@heygofer/ports";
import { myRoutinesTool, noteAppRead, noteAppWrite } from "@heygofer/core/routines";
import { prepareSkill, skillTools } from "@heygofer/core/skills";
import { addCard, addReaction, isKept, isQuiet, latestOwnerEntry, patchCard, reactTool } from "@heygofer/core/threads";
import { accountCredentials } from "@heygofer/core/vault";
import { appendAccountEvent, topics } from "@heygofer/db";
import type { ToolRegistration } from "@knightcode/durable";

export function hostExtensions(ctx: HostContext) {
	const {
		pool,
		config,
		database,
		files,
		connectors,
		actions,
		routines,
		memoryConfig,
		nudges,
		observers,
		messages,
		hosted,
		settingsOf,
		choices,
		progressAt,
		answeringRequests,
		aliveAt,
		computerOf,
	} = ctx;
	const shorteners = new Map<string, ReturnType<typeof oldMessageShortener>>();
	const extensionsOf = async (botId: string, accountId: string) => {
		const noteInRun = async (note: (sql: Sql, requestId: string) => Promise<void>) => {
			const harness = config.runner().held(botId)?.harness;
			const run = harness && (await callingRoutine(database, harness, accountId, botId));
			if (!run) return;
			await database.account(accountId, async (sql) => {
				await lockSettling(sql, run.requestId);
				const open = [await runningBeside(sql, botId), await pendingRoutine(sql, botId)];
				if (open.some((one) => one?.requestId === run.requestId)) await note(sql, run.requestId);
			});
		};
		const writeDone = (write: { tool: string; what: string }, failure?: string) =>
			noteInRun((sql, requestId) => noteAppWrite(sql, accountId, botId, requestId, write, failure)).catch(
				(error: unknown) => console.error(`bot ${botId}: noting ${write.tool}`, error),
			);
		const apps = connectors
			? await botApps(connectors, actions, accountId, botId, {
					readDone: (app, failure) =>
						noteInRun((sql, requestId) => noteAppRead(sql, accountId, botId, requestId, app, failure)).catch(
							(error: unknown) => console.error(`bot ${botId}: noting a read of ${app}`, error),
						),
					writeDone,
				}).catch((error: unknown) => {
					console.error(`bot ${botId}: its apps were not loaded`, error);
					return undefined;
				})
			: undefined;
		const outside = () => database.account(accountId, (sql) => isOutside(sql, botId, RUN_KEY));
		const memory = memoryAgent(
			memoryConfig,
			accountId,
			botId,
			() => config.runner().held(botId)!.harness.root(context),
			outside,
			noteChecker(gateContext(actions, accountId, botId)),
		);
		const settings = await settingsOf(botId, accountId);
		const skills = skillTools({
			database,
			accountId,
			botId,
			outside,
			prepare: async (draft) => {
				const helper = await helperOf(memoryConfig, accountId, botId);
				if (!helper) throw new Error("no model can check the skill for personal details");
				return prepareSkill(helper, draft, callingRunStopped());
			},
			...(settings.computerAccess && config.computers
				? { computer: { allowed: computerAllowed(actions, accountId, botId) } }
				: {}),
			apps: async () => {
				if (!connectors) return [];
				const appIds = (await settingsOf(botId, accountId)).appIds ?? [];
				const entries = await accountConnectors(connectors, config.kek, accountId).catalog({ ids: appIds });
				return entries.map((entry) => ({ name: entry.name, connected: entry.connection?.status === "connected" }));
			},
			presets: async () => (connectors ? accountConnectors(connectors, config.kek, accountId).helperPresets() : []),
			changed: () => cardsChanged(pool, botId),
		});
		const cloudModels = await countedModels({ database, models: config.models, kek: config.kek }, accountId, botId);
		const images = await availableImageModels(cloudModels);
		let ownTools: readonly ToolRegistration[] = [];
		const laneSession = async (session: string) => {
			const harness = config.runner().held(botId)?.harness;
			const lane = harness && (await callingLane(harness));
			const beside = lane && (await database.account(accountId, (sql) => runningBeside(sql, botId)));
			return `${session}:${beside && beside.conversationId === lane ? `routine:${beside.routineId}` : lane}`;
		};
		const helper = {
			...startHelperTool({
				tools: () => ownTools,
				inherit: async () => {},
				presets: async () => (connectors ? accountConnectors(connectors, config.kek, accountId).helperPresets() : []),
				card: async (helperId, card) => {
					const id = `helper-${botId}-${helperId}`;
					await database
						.account(accountId, async (sql) => {
							if (!(await patchCard(sql, botId, id, () => ({ type: "helper", ...card }))))
								await addCard(sql, accountId, botId, { type: "helper", ...card }, Date.now(), id);
						})
						.catch((error: unknown) => {
							throw new Error(`bot ${botId}: the card was not stored`, { cause: error });
						});
					await cardsChanged(pool, botId).catch((error: unknown) =>
						console.error(`bot ${botId}: helper ${helperId}, refresh`, error),
					);
				},
			}),
			deferred: true as const,
		} as ToolRegistration;
		const gateNoted: BotAgent["gate"] = async (intent, options) => {
			const result = await gate(gateContext(actions, accountId, botId), intent, options);
			if (result.decision === "run" && result.state !== "pending")
				await writeDone(
					{ tool: intent.tool === "vault.call" ? intent.title : intent.tool, what: intent.title },
					writeFailure(result.state, result.error?.replace(/\s+/g, " ")),
				);
			return result;
		};
		const agent: BotAgent = {
			...(apps ? { apps } : {}),
			settings: () => settingsOf(botId, accountId),
			computer: settings.computerAccess && config.computers !== undefined,
			talk: () =>
				database.account(accountId, async (sql) => ({
					style: talkingStyleOf((await new AccountState(sql, accountId).profile()).talkingStyle),
					quickUpdates: (await quickUpdatesModel(sql, accountId, botId)) !== undefined,
				})),
			web: {
				transport: publicOnlyFetch(),
				...(config.searchKey ? { searchKey: config.searchKey } : {}),
				...config.web,
				entered: () => database.account(accountId, (sql) => markOutside(sql, accountId, botId, RUN_KEY, "web")),
				checkSite: siteChecker(gateContext(actions, accountId, botId)),
				seesImages: async () => {
					const model = await database.account(accountId, (sql) => botModel(sql, botId));
					const models = accountModels(config.models, accountCredentials(database, config.kek, accountId));
					return model !== undefined && (models.getModel(model.provider, model.modelId)?.input ?? []).includes("image");
				},
			},
			disabled: settings.disabledTools ?? [],
			secrets: maskValues(database, config.kek, accountId),
			onCompacted: () => forgetPageOf(botId),
			shortenOld: shorteners.get(botId) ?? shorteners.set(botId, oldMessageShortener()).get(botId)!,
			knowledge: botKnowledge(files, accountId, botId),
			gate: gateNoted,
			memory: memory.memory,
			skills: skills.section,
			...(settings.computerAccess && config.computers
				? {
						savedSteps: async () =>
							savedStepsText(await database.account(accountId, (sql) => readSavedSteps(sql, botId))),
					}
				: {}),
			team: async () => teamText(await otherBots(database, accountId, botId)),
			tools: [
				actionsTool((since) => database.account(accountId, (sql) => recentActions(sql, botId, since))),
				readFileTool(async (id) => {
					const found = await getFile(files, accountId, id).catch(() => undefined);
					if (!found || !(found.ref.botId === botId || (found.ref.kind === "attachment" && !found.ref.botId)))
						return undefined;
					return { name: found.ref.name, mime: found.ref.mime, bytes: found.body };
				}),
				rulesTool({
					gate: (intent, options) => gate(gateContext(actions, accountId, botId), intent, options),
					read: () => database.account(accountId, async (sql) => (await approvalSettings(sql, accountId)).rules ?? ""),
					...(connectors
						? { check: (tool, target) => checkBotTool(connectors, actions, accountId, botId, tool, target) }
						: {}),
				}),
				updateBotTool((input) =>
					updateOwnSettings(
						{
							pool,
							database,
							models: config.models,
							kek: config.kek,
							...(config.desktop ? { relay: config.desktop } : {}),
						},
						accountId,
						botId,
						input,
					),
				) as ToolRegistration,
				...(config.desktop
					? [
							checkedComputerTool(
								myComputerTool(async (session, command) =>
									desktopExec(config.desktop!, accountId, { botId, session: await laneSession(session), command }),
								),
								computerChecker(gateContext(actions, accountId, botId)),
							),
							...myScreenTools(
								async (input) =>
									desktopScreen(config.desktop!, accountId, {
										botId,
										...input,
										session: await laneSession(input.session),
									}),
								() => database.account(accountId, async (sql) => (await readAccount(sql, accountId)).keptOutApps ?? []),
							).map((tool) =>
								tool.name === "my_screen_act"
									? checkedComputerTool(tool, computerChecker(gateContext(actions, accountId, botId)))
									: tool,
							),
						]
					: []),
				...memory.tools,
				...(config.channels?.mailDomain
					? (inboxTools({
							database,
							accountId,
							botId,
							mailDomain: config.channels.mailDomain,
							mailArrivals: (listener) => config.fanout.subscribe(topics.botMail(botId), listener),
						}) as ToolRegistration[])
					: []),
				...skills.tools,
				reactTool(async (conversationId, emoji) => {
					const harness = config.runner().held(botId)?.harness;
					const conversation = await harness?.conversation(conversationId as never, context).catch(() => undefined);
					const page = await conversation?.entries({ order: "descending" }, 40, undefined, context);
					const entryId = page ? latestOwnerEntry(page.items) : undefined;
					if (!entryId) return "nothing";
					const rows = await database.account(accountId, async (sql) => {
						const reactions = JSON.parse((await meta(sql, botId, "reactions")) || "{}");
						await setMeta(sql, accountId, botId, "reactions", JSON.stringify(addReaction(reactions, entryId, emoji)));
						return chatMessages(sql, botId);
					});
					await cardsChanged(pool, botId);
					let chat: (typeof rows)[number] | undefined;
					for (const row of rows) {
						const submission = await harness?.submission(row.submissionId as never, context);
						const record = await submission?.status(context);
						if (record?.type === "input" && String(record.entry) === entryId) {
							chat = row;
							break;
						}
					}
					if (!chat) return "reacted";
					const shown = await config.channels?.senders[chat.link.channel]
						.react?.(chat.link, chat.messageId, emoji)
						.catch(() => false);
					return shown ? "reacted" : "unseen";
				}),
				messageBotTool({
					directory: { bots: () => otherBots(database, accountId, botId) },
					hop: () => chainHop(database, accountId, botId),
					send: (message) =>
						sendBotMessage(
							messages,
							accountId,
							botId,
							message,
							settings.computerAccess
								? async (path) =>
										(await computerOf(botId, accountId))?.readFile(path) ?? { error: "This bot has no computer." }
								: undefined,
						),
				}) as ToolRegistration,
				...botPreparedTools(nudges, accountId, botId, async () => {
					if (await outside()) return false;
					if ((await chainHop(database, accountId, botId)) > 0) return false;
					const harness = config.runner().held(botId)?.harness;
					return !harness || !(await runGrant(database, harness, accountId, botId));
				}),
				...pageTools({
					database,
					accountId,
					botId,
					image: async (fileId) => {
						const file = await getFile(files, accountId, fileId);
						return file && { mime: file.ref.mime, bytes: file.body };
					},
					saved: async (page) => {
						await cardsChanged(pool, botId);
						await appendAccountEvent(pool, accountId, { kind: "page", pageId: page.id, version: page.version });
					},
				}),
				usageTool({ database, accountId }),
				myRoutinesTool({
					database,
					accountId,
					botId,
					outside: () => database.account(accountId, (sql) => isOutside(sql, botId, OTHERS_KEY)),
					changed: async (appEvents) => {
						await rearmBot(routines, accountId, botId);
						await cardsChanged(pool, botId);
						await routinesChanged(pool, accountId, botId);
						if (appEvents) await routines.appEventsChanged?.(accountId);
					},
					routineRun: (conversationId) =>
						routineRunIn(database, config.runner().held(botId)?.harness, accountId, botId, conversationId),
					...(connectors
						? {
								appEvents: async (app: string) => {
									const own = accountConnectors(connectors, config.kek, accountId);
									const entries = await own.catalog({ ids: (await settingsOf(botId, accountId)).appIds ?? [] });
									const wanted = app.toLowerCase();
									const entry = entries.find(
										(one) =>
											one.connection?.status === "connected" &&
											(one.id.toLowerCase() === wanted || one.name.toLowerCase() === wanted),
									);
									return entry
										? { appId: entry.id, name: entry.name, events: await own.appEvents(entry.id) }
										: undefined;
								},
							}
						: {}),
					quieted: () => {
						const entry = hosted.get(botId);
						if (!entry) return;
						entry.quiet = true;
						entry.lastReply = undefined;
					},
				}),
				helper,
				...ownerCards(actions, settings.computerAccess ? config.computers : undefined, accountId, botId),
				...botVaultTools(actions, accountId, botId, gateNoted),
				...(fleetTools(fleetDeps(actions, accountId, botId)) as ToolRegistration[]),
				transcribeTool({
					transcribe: (fileId) =>
						transcribeFile(
							{
								files,
								credentials: (id) => accountCredentials(database, config.kek, id),
								...(config.transcribeUrl ? { apiUrl: config.transcribeUrl } : {}),
							},
							accountId,
							fileId,
						),
					readOutside: () =>
						database.account(accountId, (sql) => markOutside(sql, accountId, botId, RUN_KEY, "channel")),
				}),
				...(config.voice
					? [
							voiceNoteTool({
								speak: async (text) => {
									try {
										return (
											(await config.voice!.speak(accountId, text))?.bytes ?? {
												error: "There was nothing in it to say.",
											}
										);
									} catch (error) {
										return {
											error:
												error instanceof NoVoiceKey
													? "voice notes use the owner's own OpenAI key, and none is added (Settings, AI providers)."
													: "the speech service did not answer.",
										};
									}
								},
								save: botOutput(files, accountId, botId),
								post: postFiles(actions, accountId, botId, (from) => answeringRequests(accountId, botId, from)),
							}),
						]
					: []),
				...(images.length > 0
					? [
							imageTool({
								models: cloudModels,
								available: images,
								save: botOutput(files, accountId, botId),
								post: postFiles(actions, accountId, botId),
							}),
						]
					: []),
				...(settings.computerAccess ? ((await computerOf(botId, accountId))?.tools() ?? []) : []),
			],
			onReply: (text) => {
				const entry = hosted.get(botId);
				if (entry && !isQuiet(text) && !isKept(text) && !entry.quiet) entry.lastReply = storedText(text);
			},
			onToolCalls: (names) => {
				const bot = config.runner().held(botId);
				if (bot)
					void followComputerUse(database, bot, names).catch((error: unknown) =>
						console.error(`bot ${botId}: computer model`, error),
					);
			},
			onResponse: async (message, conversationId) => {
				if (Date.now() - (aliveAt.get(botId) ?? 0) >= 60_000) {
					aliveAt.set(botId, Date.now());
					void database
						.account(accountId, (sql) => setMeta(sql, accountId, botId, "progress_at", String(Date.now())))
						.catch((error: unknown) => console.error(`bot ${botId}: stuck guard`, error));
				}
				const progress = progressLine(message);
				const channels = config.channels;
				const entry = hosted.get(botId);
				const harness = config.runner().held(botId)?.harness;
				const inChat = harness && conversationId === entry?.root;
				if (progress && channels && inChat && Date.now() - (progressAt.get(botId) ?? 0) >= PROGRESS_GAP_MS) {
					progressAt.set(botId, Date.now());
					const whole = progress.whole ? { saidAt: message.timestamp, told: entry.told } : undefined;
					entry.telling = turnInputs(harness)
						.then((turn) => sendProgress(database, channels, accountId, botId, turn, progress.line, whole))
						.then(() => entry.typing?.again())
						.catch((error: unknown) => console.error(`bot ${botId}: progress`, error));
				}
				if (!entry) return;
				const side =
					conversationId === entry.root || !harness
						? undefined
						: await sideRoutine(database, harness, accountId, botId, conversationId).catch(() => undefined);
				if (side) entry.counted.add(message);
				entry.responses.push(message);
				if (!side) return;
				const helper = entry.sideRun === side.lane;
				entry.sideRun = side.lane;
				await countUsage({ database, kek: config.kek }, accountId, botId, [message], {
					helper,
					routineId: side.routineId,
				});
			},
		};
		choices.set(
			botId,
			choosableTools(agent).map((tool) => ({ name: tool.name, description: tool.description })),
		);
		const { core: own, toolSearch } = botExtensions(agent);
		const core = { ...own, tools: (own.tools ?? []).map(inItsConversation) };
		ownTools = core.tools;
		observers.set(
			botId,
			observerExtension(nudges, accountId, botId, {
				identity: async () => {
					const current = await settingsOf(botId, accountId);
					return [
						`You are ${current.name}${current.purpose ? `, ${current.purpose}` : ""}.`,
						...(current.instructions ? ["", current.instructions] : []),
					].join("\n");
				},
				shared: memory.memory.shared,
				own: memory.memory.own,
				onResponse: async (message) => {
					const entry = hosted.get(botId);
					entry?.counted.add(message);
					entry?.responses.push(message);
					await countUsage({ database, kek: config.kek }, accountId, botId, [message], {
						helper: true,
						routineId: null,
					});
				},
			}),
		);
		return [core, toolSearch];
	};

	return { extensionsOf };
}
