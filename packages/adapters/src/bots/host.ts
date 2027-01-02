import { accountModelsWithLocal } from "../desktop/local-models.ts";
import { counted, countUsage } from "./counted-models.ts";
import type { DesktopRelay } from "../desktop/relay.ts";
import type { BotHarnessOptions, BotRunner, RunningBot } from "../runs/runner.ts";
import { type InputHooks, lastInputNoted, turnRuns, wakeBot } from "../runs/wake.ts";
import type { BotsVoice } from "../voice/index.ts";
import { noteWhoSpeaks, waitsForOtherChat } from "../channels/turn-chats.ts";
import { type BotActionsConfig, cardsChanged, gateContext, ownerSpoke, viewExtras } from "./actions.ts";
import { resumeAlongside, refusedInput, startAlongside, stopAlongside, stopOneRun } from "./alongside.ts";
import { backupModels, fallBack, returnToOwnModel } from "./backup-models.ts";
import { type BotChannelsConfig, channelInputAdmitted, deliverReplies } from "./channels.ts";
import { showTyping } from "../channels/typing.ts";
import { returnFromComputer } from "./computer-model.ts";
import type { BotComputersConfig } from "./computers.ts";
import { checkFinished } from "./finish-check.ts";
import { offerFleet } from "./fleet.ts";
import { type Hosted, type NotedReply, context, hostContext, lastMaskValues } from "./host-context.ts";
import { hostExtensions } from "./host-extensions.ts";
import { type PushKeys, notifyOwner, pushOwner, raiseUnread } from "./inbox.ts";
import { learnFromRun, recallBeforeInput, runToLearnFrom } from "./memory.ts";
import { botRequestAdmitted, chainHop, returnResults } from "./messages.ts";
import { type BotNudgesConfig, resumeObserverCheck, startObserverCheck, stopObserver } from "./nudges.ts";
import {
	rearmBot,
	routineInputAdmitted,
	routinesCalledOff,
	routinesChanged,
	routineOutcome,
	routineStarting,
	routineWaits,
	storeWake,
} from "./routines.ts";
import { pendingRoutine, placedRunInputs, turnInputs } from "./lane.ts";
import { reviewSkills } from "./skill-review.ts";
import { noteChecker } from "@heygofer/core/approvals";
import {
	type ModelsConfig,
	botModel,
	meta,
	noteBotSaid,
	noteCurrentTime,
	lockStatus,
	quickToAnswer,
	setBotStatus,
	setMeta,
} from "@heygofer/core/bots";
import { type ConnectorsConfig, dropOldResults } from "@heygofer/core/connectors";
import { refreshRoutineWidgets } from "@heygofer/core/pages";
import { stepLines } from "@heygofer/core/skills";
import { type Delivery, LiveView, type ViewExtras, addHostEntry } from "@heygofer/core/threads";
import { forgetTaskSecrets, scrub, taskSecrets } from "@heygofer/core/vault";
import type { WebAccess } from "@heygofer/core/web";
import { answeringChats } from "@heygofer/core/channels";
import { type Fanout, appendAccountEvent, appendFrame, FRAME_WINDOW, latestFrameVersion, topics } from "@heygofer/db";
import type { ObjectStorage } from "@heygofer/ports";
import { type ServerFrame, encodeFrame } from "@heygofer/protocol";
import { type Wake, createRegistry } from "@knightcode/durable";
import pg from "pg";

export interface BotHost {
	inputHooks: InputHooks;
	harnessOptions(botId: string, accountId: string): Promise<BotHarnessOptions>;
	onOpen(bot: RunningBot): Promise<void>;
	onWake(bot: RunningBot, wake: Wake): Promise<void>;
	onClose(bot: RunningBot): Promise<void>;
	toolChoices(botId: string, accountId: string): Promise<{ name: string; description: string; enabled: boolean }[]>;
}

export interface BotHostConfig {
	observations?: BotNudgesConfig["observations"];
	models: ModelsConfig;
	storage: ObjectStorage;
	kek: CryptoKey;
	fanout: Pick<Fanout, "subscribe">;
	adapters?: BotActionsConfig["adapters"];
	jobs: BotActionsConfig["jobs"];
	tellBot?: BotActionsConfig["tellBot"];
	wakeBot?: BotActionsConfig["wakeBot"];
	connectors?: Omit<ConnectorsConfig, "database" | "storage">;
	channels?: BotChannelsConfig;
	runner(): BotRunner;
	githubApp?: BotActionsConfig["githubApp"];
	push?: PushKeys;
	desktop?: DesktopRelay;
	computers?: BotComputersConfig;
	devVaultOrigins?: readonly string[];
	transcribeUrl?: string;
	searchKey?: string;
	web?: Pick<WebAccess, "transport" | "resolve" | "fetch">;
	voice?: BotsVoice;
}

export function createBotHost(pool: pg.Pool, config: BotHostConfig): BotHost {
	const ctx = hostContext(pool, config);
	const {
		database,
		actions,
		routines,
		alongsideFor,
		noteWords,
		memoryConfig,
		nudges,
		observers,
		messages,
		fallBackConfig,
		hosted,
		delivering,
		learning,
		opening,
		settingsOf,
		modelRefresh,
		choices,
		progressAt,
		startQuickUpdates,
		inOwnersChat,
		slowSaid,
		aliveAt,
		computers,
		computerOf,
	} = ctx;
	const { extensionsOf } = hostExtensions(ctx);
	const noteReply = ({ accountId, botId }: RunningBot, entry: Hosted): Promise<NotedReply> | undefined => {
		const { lastReply: reply, lastResponse } = entry;
		if (reply === undefined) return undefined;
		entry.noted ??= (async () => {
			const bySomeBot =
				(await chainHop(database, accountId, botId)) > 0 &&
				(await database.account(accountId, (sql) => meta(sql, botId, "chain_intent"))) !== "result";
			let marked = false;
			if (!bySomeBot)
				await noteWords(accountId, botId, reply, async (sql) => {
					await noteBotSaid(sql, accountId, botId, reply);
					marked = lastResponse?.stopReason === "stop" && !(await pendingRoutine(sql, botId));
				});
			if (marked) await raiseUnread({ pool, database }, accountId, botId);
			return { bySomeBot, marked };
		})();
		return entry.noted;
	};

	return {
		async toolChoices(botId: string, accountId: string) {
			await extensionsOf(botId, accountId);
			const off = new Set((await settingsOf(botId, accountId)).disabledTools ?? []);
			return (choices.get(botId) ?? []).map((tool) => ({ ...tool, enabled: !off.has(tool.name) }));
		},
		inputHooks: {
			waits: async (bot, input, behind) =>
				(await routineWaits(database, bot, input)) || (await waitsForOtherChat(database, bot, input, behind)),
			limitsRefused: (bot, input) => refusedInput({ database, pool }, bot, input),
			beforeSubmit: async (bot, input) => {
				await noteWhoSpeaks(database, bot, input);
				await routineStarting(database, bot, input);
				if (input.spoke) await ownerSpoke(database, bot.accountId, bot.botId, input.spoke.text, input.spoke.answered);
				await noteCurrentTime(database, bot, input.requestId, async (note) => {
					const root = await bot.harness.root(context);
					await root.submit(
						{
							type: "write",
							requestId: note.requestId,
							entry: { kind: note.kind, model: [{ role: "user", content: note.text, timestamp: Date.now() }] },
						},
						context,
					);
				});
				if (!bot.harness.wake().active && !(await turnRuns(bot))) {
					computers.get(bot.botId)?.newRun();
					await returnFromComputer(database, bot);
					await returnToOwnModel(fallBackConfig, bot);
				}
				await offerFleet(actions, bot, input);
				await recallBeforeInput(memoryConfig, bot, input);
			},
			observe: async (bot, input) => {
				if (!observers.has(bot.botId)) await extensionsOf(bot.botId, bot.accountId);
				await startObserverCheck(nudges, bot, input, observers.get(bot.botId)!);
			},
			alongside: async (bot, input) => {
				const extensions = opening.get(bot.botId)?.extensions ?? (await extensionsOf(bot.botId, bot.accountId));
				await startAlongside(alongsideFor(bot.accountId), bot, input, extensions);
			},
			callingOff: async (sql, bot, input) => {
				const entry = hosted.get(bot.botId);
				if (entry?.view?.().running) entry.calledOff = true;
				await routinesCalledOff(sql, bot, input);
			},
			stopRun: (bot, run, why) => stopOneRun(alongsideFor(bot.accountId), bot, run, why),
			stopped: async (bot) => {
				const failed = (error: unknown) =>
					console.error(`bot ${bot.botId}: work beside the chat was not stopped`, error);
				await Promise.all([stopAlongside(database, bot).catch(failed), stopObserver(nudges, bot).catch(failed)]);
			},
			taken: (bot) => resumeAlongside(alongsideFor(bot.accountId), bot),
			onAdmitted: async (bot, input, id) => {
				await channelInputAdmitted(database, bot, input, id);
				await routineInputAdmitted(database, bot, input, id);
				if ("routine" in input && input.routine) await routinesChanged(pool, bot.accountId, bot.botId);
				await botRequestAdmitted(database, bot, input, id);
			},
		},
		async harnessOptions(botId, accountId) {
			const registry = createRegistry();
			const extensions = await extensionsOf(botId, accountId);
			for (const extension of extensions) registry.install(extension);
			registry.install(observers.get(botId)!);
			opening.set(botId, { extensions, registry });
			const localConfig = {
				pool,
				database,
				kek: config.kek,
				models: config.models,
				...(config.desktop ? { relay: config.desktop } : {}),
			};
			const models = await accountModelsWithLocal(localConfig, accountId);
			modelRefresh.get(botId)?.();
			modelRefresh.set(
				botId,
				config.fanout.subscribe(topics.accountModels(accountId), () => {
					void accountModelsWithLocal(localConfig, accountId)
						.then((fresh) => {
							for (const provider of models.getProviders())
								if (provider.id.startsWith("local-")) models.deleteProvider(provider.id);
							for (const provider of fresh.getProviders())
								if (provider.id.startsWith("local-")) models.setProvider(provider);
						})
						.catch((error: unknown) => console.error(`bot ${botId}: local models`, error));
				}),
			);
			return {
				models: quickToAnswer(counted(models, { database, kek: config.kek }, accountId, botId), {
					onSilent: async (model, waitedMs) => {
						const next = await database.account(accountId, async (sql) => {
							const tried = JSON.parse((await meta(sql, botId, "backup_tried")) || "[]") as string[];
							return (await backupModels(sql, accountId)).find(
								(backup) =>
									`${backup.provider}/${backup.modelId}` !== `${model.provider}/${model.id}` &&
									!tried.includes(`${backup.provider}/${backup.modelId}`),
							);
						});
						if (next) return "switch";
						if (slowSaid.get(botId) === model.id) return "wait";
						slowSaid.set(botId, model.id);
						await database.account(accountId, (sql) =>
							addHostEntry(sql, accountId, botId, {
								kind: "event",
								id: `event-${crypto.randomUUID()}`,
								text: `${model.name} has sent nothing for ${Math.round(waitedMs / 1000)} seconds; still waiting. A backup model (Settings, Models) would take over next time.`,
								createdAt: Date.now(),
							}),
						);
						await cardsChanged(pool, botId);
						return "wait";
					},
				}),
				registry,
				settings: { followUpMode: "all" },
				env: async () =>
					(await settingsOf(botId, accountId)).computerAccess ? (await computerOf(botId, accountId))?.env : undefined,
			};
		},

		async onOpen(bot) {
			const { botId, accountId, harness } = bot;
			const { extensions, registry } = opening.get(botId)!;
			opening.delete(botId);
			void resumeObserverCheck(nudges, bot).catch((error: unknown) =>
				console.error(`bot ${botId}: preparation check`, error),
			);
			void resumeAlongside(alongsideFor(bot.accountId), bot);
			const model = await database.account(accountId, (sql) => botModel(sql, botId));
			const settings = await settingsOf(botId, accountId);
			const root = await harness.root(context, {
				agent: {
					...(model ? { model } : {}),
					...(settings.thinking ? { thinkingLevel: settings.thinking as never } : {}),
					extensions,
				},
			});
			const selected = new Set((await root.agent(context)).extensions.map((extension) => extension.name));
			const missing = extensions.filter((extension) => !selected.has(extension.name));
			if (missing.length > 0) await root.configure({ extensions: { add: missing } }, context);
			let extras: ViewExtras = await viewExtras(database, accountId, botId);
			const live = new LiveView(
				(query, limit, ctx) => root.entries(query, limit, undefined, ctx),
				() => {
					const secrets = [...lastMaskValues(accountId)];
					return secrets.length > 0 ? { ...extras, mask: (text: string) => scrub(text, secrets) } : extras;
				},
			);
			live.version = Math.max(live.version, (await latestFrameVersion(pool, accountId, botId)) + 1);
			const watch = await root.watch(context);
			const entry: Hosted = {
				stopWatch: () => watch.stop(),
				stopCards: () => undefined,
				stopTools: () => undefined,
				writing: Promise.resolve(),
				root: String(root.id),
				responses: [],
				counted: new WeakSet(),
				view: () => live.view,
				recentAcks: [],
				told: new Set(),
				telling: Promise.resolve(),
			};
			hosted.set(botId, entry);
			let wholeAt = 0;
			const write = (frame: ServerFrame & { version: number }, kind: "view" | "ops") => {
				entry.writing = entry.writing
					.then(() => appendFrame(pool, accountId, botId, { version: frame.version, kind, frame: encodeFrame(frame) }))
					.catch((error: unknown) => {
						wholeAt = 0;
						console.error(`bot ${botId}: a frame was not stored`, error);
					});
				return entry.writing;
			};
			live.update(watch.value);
			await live.startAtInput(context);
			live.refresh();
			const writeWhole = () => {
				wholeAt = live.version;
				return write({ type: "view", botId, version: live.version, view: live.view }, "view");
			};
			const writeChange = (change: Delivery) =>
				live.version - wholeAt < FRAME_WINDOW / 2
					? write({ ...change, botId } as ServerFrame & { version: number }, change.type)
					: writeWhole();
			await writeWhole();
			watch.start(async (call) => {
				if (call.kind !== "value") return;
				const worked = live.view.running;
				const delivery = live.update(call.value);
				if (delivery) await writeChange(delivery);
				if (worked && !live.view.running && harness.wake().active)
					void noteReply(bot, entry)?.catch((error: unknown) => {
						entry.noted = undefined;
						console.error(`bot ${botId}: an answer was not noted`, error);
					});
			});
			let refreshing = Promise.resolve();
			const refreshCards = () => {
				refreshing = refreshing
					.then(async () => {
						extras = await viewExtras(database, accountId, botId);
						const delivery = live.refresh();
						if (delivery) await writeChange(delivery);
					})
					.catch((error: unknown) => console.error(`bot ${botId}: cards were not refreshed`, error));
			};
			entry.stopCards = config.fanout.subscribe(topics.botCards(botId), refreshCards);
			refreshCards();
			let rebuilding = Promise.resolve();
			entry.stopTools = config.fanout.subscribe(topics.botTools(botId), () => {
				rebuilding = rebuilding
					.then(async () => registry.install((await extensionsOf(botId, accountId))[0]!))
					.catch((error: unknown) => console.error(`bot ${botId}: its apps were not reloaded`, error));
			});
		},

		async onWake(bot, wake) {
			const { botId, accountId } = bot;
			const entry = hosted.get(botId);
			if (entry && !wake.active) {
				entry.typing?.stop();
				entry.typing = undefined;
			} else if (entry && config.channels)
				entry.typing ??= showTyping(async () => {
					const turn = await turnInputs(bot.harness);
					return turn.length === 0 ? [] : database.account(accountId, (sql) => answeringChats(sql, botId, turn));
				}, config.channels.senders);
			const ran =
				wake.active || !entry
					? undefined
					: await runToLearnFrom(database, bot).catch((error: unknown) =>
							console.error(`bot ${botId}: the run to learn from`, error),
						);
			const status = wake.active ? "working" : "idle";
			const changed = await database.account(accountId, async (sql) => {
				await lockStatus(sql, botId);
				if (!wake.active && bot.harness.wake().active) {
					if (wake.at === undefined) await setMeta(sql, accountId, botId, "working_since", String(Date.now()));
					return false;
				}
				return setBotStatus(sql, accountId, botId, status, wake.at !== undefined);
			});
			if (changed) await appendAccountEvent(pool, accountId, { kind: "bot-status", botId, status });
			const turnEnded = !wake.active && (wake.at === undefined || !(await turnRuns(bot)));
			const reply = turnEnded ? entry?.lastReply : undefined;
			const lastResponse = entry?.lastResponse;
			const stopReason = lastResponse?.stopReason;
			const cutOff = turnEnded && entry?.calledOff === true && stopReason !== "stop";
			const noting = entry && turnEnded ? noteReply(bot, entry) : undefined;
			if (entry && turnEnded) {
				entry.lastReply = undefined;
				entry.noted = undefined;
				entry.calledOff = false;
				entry.quiet = false;
			}
			if (entry && !wake.active) {
				entry.stopUpdates?.();
				entry.stopUpdates = undefined;
				entry.runsEnded = (entry.runsEnded ?? 0) + 1;
			}
			if (entry && hosted.get(botId) === entry && wake.active && !entry.stopUpdates && entry.view)
				await startQuickUpdates(entry, accountId, botId).catch((error: unknown) =>
					console.error(`bot ${botId}: quick updates`, error),
				);
			const noted = await noting;
			const bySomeBot = noted?.bySomeBot === true;
			let marked = noted?.marked === true || cutOff;
			await storeWake(database, accountId, botId, wake);
			await rearmBot(routines, accountId, botId);
			if (wake.active) return;
			const computer = computers.get(botId);
			void (async () => {
				if (turnEnded)
					await computer?.finishRecording().catch((error: unknown) => console.error(`bot ${botId}: tab video`, error));
				await computer?.release();
			})();
			aliveAt.delete(botId);
			const spent = await database
				.account(accountId, async (sql) => {
					await sql.query("DELETE FROM bot_meta WHERE bot_id = $1 AND key IN ('progress_at', 'stuck_reminded')", [
						botId,
					]);
					if (!turnEnded) return [];
					const ids = await taskSecrets(sql, botId);
					return ids.length > 0 && (await turnRuns(bot)) ? [] : ids;
				})
				.catch((error: unknown): string[] => {
					console.error(`bot ${botId}: end of work`, error);
					return [];
				});
			const uncounted = entry?.responses.filter((message) => !entry.counted.has(message)) ?? [];
			for (const message of uncounted) entry?.counted.add(message);
			const steps = stepLines((turnEnded && entry?.responses.splice(0)) || []);
			await countUsage({ database, kek: config.kek }, accountId, botId, uncounted);
			const channels = config.channels;
			let goingOn = false;
			let routine: Awaited<ReturnType<typeof routineOutcome>>;
			const delivered = new Set<string>();
			const next = (delivering.get(botId) ?? Promise.resolve())
				.then(() => lastInputNoted(bot.harness))
				.then(() => placedRunInputs(database, bot.harness, accountId, botId))
				.catch((error: unknown) => console.error(`bot ${botId}: settled inputs`, error))
				.then(() => fallBack(fallBackConfig, bot))
				.catch((error: unknown) => {
					console.error(`bot ${botId}: backup model`, error);
					return false;
				})
				.then(async (continued) => {
					await entry?.telling;
					if (channels)
						await deliverReplies(database, channels, config.jobs, bot, delivered, entry?.told)
							.then((undelivered) => (undelivered ? cardsChanged(pool, botId) : undefined))
							.catch((error: unknown) => console.error(`bot ${botId}: chat replies`, error));
					return continued;
				})
				.then(async (continued) => {
					if (continued) {
						goingOn = true;
						return;
					}
					routine = await routineOutcome(routines, bot, {
						answered: turnEnded && !cutOff,
						until: lastResponse?.timestamp,
					});
					if (bySomeBot) return;
					const unmarked = routine ? [routine.report, routine.answered] : marked ? [] : [reply];
					for (const text of unmarked) if (text) await raiseUnread({ pool, database }, accountId, botId);
					marked = true;
					if (routine) return;
					goingOn = await checkFinished({ ...memoryConfig, pool, runner: config.runner }, bot, {
						reply,
						steps,
						stopReason,
					}).catch((error: unknown) => {
						console.error(`bot ${botId}: finish check`, error);
						return false;
					});
				})
				.then(async () => {
					if (!routine?.report) return;
					const { routineId, report } = routine;
					const pages = await database.account(accountId, (sql) =>
						refreshRoutineWidgets(sql, accountId, `${botId}/${routineId}`, report),
					);
					for (const page of pages)
						await appendAccountEvent(pool, accountId, { kind: "page", pageId: page.id, version: page.version });
				})
				.catch((error: unknown) => console.error(`bot ${botId}: routine outcome`, error))
				.then(async () => {
					if (!turnEnded || goingOn) return;
					const left = await database.account(accountId, (sql) => forgetTaskSecrets(sql, accountId, botId, spent));
					if (left === "kept") await rearmBot(routines, accountId, botId);
				})
				.catch((error: unknown) => console.error(`bot ${botId}: one-time secrets were not forgotten`, error))
				.then(() => (routine?.inChat ? inOwnersChat?.(bot, routine.inChat, delivered) : undefined))
				.catch((error: unknown) => console.error(`bot ${botId}: a routine's words in a chat app`, error))
				.then(async () => {
					if (bySomeBot || goingOn) return;
					const answer = routine ? routine.answered : reply;
					if (routine?.report)
						await pushOwner(
							actions,
							accountId,
							botId,
							"finish",
							routine.report,
							routine.joined ? "replies" : "routines",
						);
					if (answer) await (marked ? pushOwner : notifyOwner)(actions, accountId, botId, "finish", answer, "replies");
				})
				.catch((error: unknown) => console.error(`bot ${botId}: notify`, error))
				.then(() => returnResults(messages, bot))
				.catch((error: unknown) => console.error(`bot ${botId}: bot results`, error))
				.then(async () => {
					const waiting = await database.account(accountId, (sql) =>
						sql.query("SELECT 1 FROM bot_inputs WHERE bot_id = $1 LIMIT 1", [botId]),
					);
					if (waiting.rows.length > 0) wakeBot(pool, config.runner(), accountId, botId);
				})
				.catch((error: unknown) => console.error(`bot ${botId}: waiting input`, error));

			delivering.set(botId, next);
			await next;
			if (delivering.get(botId) === next) delivering.delete(botId);
			const learned = (learning.get(botId) ?? Promise.resolve())
				.then(
					() =>
						turnEnded &&
						ran &&
						learnFromRun(memoryConfig, bot, ran, noteChecker(gateContext(actions, accountId, botId))),
				)
				.catch((error: unknown) => console.error(`bot ${botId}: after run`, error))
				.then(() => database.account(accountId, (sql) => dropOldResults(sql, botId)))
				.catch((error: unknown) => console.error(`bot ${botId}: old results were not dropped`, error))
				.then(async () => void (await reviewSkills({ ...memoryConfig, pool }, accountId, botId, steps)))
				.catch((error: unknown) => console.error(`bot ${botId}: skill review`, error));
			learning.set(botId, learned);
			await learned;
			if (learning.get(botId) === learned) learning.delete(botId);
		},

		async onClose(bot) {
			modelRefresh.get(bot.botId)?.();
			modelRefresh.delete(bot.botId);
			progressAt.delete(bot.botId);
			aliveAt.delete(bot.botId);
			await computers.get(bot.botId)?.release();
			computers.delete(bot.botId);
			const entry = hosted.get(bot.botId);
			hosted.delete(bot.botId);
			if (!entry) return;
			entry.stopUpdates?.();
			entry.stopUpdates = undefined;
			entry.runsEnded = (entry.runsEnded ?? 0) + 1;
			entry.typing?.stop();
			entry.typing = undefined;
			entry.stopCards();
			entry.stopTools();
			await entry.stopWatch();
			await entry.writing;
		},
	};
}
