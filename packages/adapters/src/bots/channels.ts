import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import type { WriteAdapter } from "@heygofer/core/actions";
import { apiTaskStarted } from "@heygofer/core/api";
import { expireApprovals } from "@heygofer/core/approvals";
import { isDeleted } from "@heygofer/core/auth";
import {
	approvalReply,
	isOnlyNo,
	type AskedChat,
	answerQuestions,
	cardsEnded,
	forgetCardTurns,
	BOT_TURNS_MAX,
	CARD_ENDED,
	OLD_BUTTON,
	otherWordsCame,
	afterWords,
	askInChat,
	isOwnersChat,
	type CardChoices,
	botTurn,
	type ChannelCommand,
	channelCommand,
	type ChannelDelivery,
	type ChannelLink,
	type ChannelSenders,
	COMMANDS_HELP,
	memoryText,
	PRIVATE_COMMANDS,
	PRIVATE_IN_ROOM,
	statusText,
	usageText,
	channelInputText,
	channelRequestId,
	CHANNEL_TITLES,
	channelRules,
	channelTitle,
	failedReplyText,
	hearOnce,
	noteAnswered,
	noteHeard,
	noteSpokeUp,
	type InboundMessage,
	type OutboundAudio,
	ownersChat,
	pendingReplies,
	voiceNotesAnswering,
	StillHearing,
	stillLinked,
	recordChannelReply,
	replyAdmitted,
	replyAfterCard,
	tappedCard,
	typedAnswer,
	waitingChats,
	waitingNotice,
	withoutName,
	mailThread,
	moveToCardRun,
	wordsOfRun,
	type InboundAttachment,
} from "@heygofer/core/channels";
import { addHostEntry, endsQuiet, isQuiet } from "@heygofer/core/threads";
import { type FileStore, getFile } from "@heygofer/core/files";
import { capName, capResets, reachedCap } from "@heygofer/core/billing";
import { noteCap } from "./caps.ts";
import { CHANNEL_FILES_MAX, type ChannelFilesConfig, receiveChannelFiles } from "./channel-files.ts";
import { isArchived, isPaused, meta, ownerSaid, restingText, SettingsStore } from "@heygofer/core/bots";
import { botWaitingCount } from "@heygofer/core/inbox";
import { NotesStore, OpenWork } from "@heygofer/core/memory";
import { usageRows } from "@heygofer/core/billing";
import type { Database, Sql } from "@heygofer/ports";
import type pg from "pg";
import type { JobAdder } from "../providers/jobs/graphile/index.ts";
import type { BotRunner, RunningBot } from "../runs/runner.ts";
import { type BotInput, noteInput, queueInput, recallText, wakeBot, wakeRun } from "../runs/wake.ts";
import { replyWithCharts } from "../channels/charts.ts";
import { cardsChanged } from "./actions.ts";
import { MODEL_FAILURES } from "./lane.ts";
import { setPaused } from "./pause.ts";

const context = BACKGROUND_CONTEXT;

export interface BotChannelsConfig {
	senders: ChannelSenders;
	appOrigin: string;
	approvals?: (link: ChannelLink, decision: "allow" | "deny", card: string) => Promise<string>;
	questions?: (link: ChannelLink, answered: readonly string[]) => Promise<void>;
	mailDomain?: string;
	files?: ChannelFilesConfig;
	voiceNotes?: FileStore;
}

type HeardWith = Pick<BotChannelsConfig, "senders" | "appOrigin" | "approvals" | "questions" | "files">;

export async function channelToBot(
	pool: pg.Pool,
	database: Database,
	runner: BotRunner,
	link: ChannelLink,
	inbound: InboundMessage,
	options: { outside: boolean },
	commands?: HeardWith,
): Promise<void> {
	const requestId = channelRequestId(link, inbound);
	try {
		await hearOnce(database, link.accountId, requestId, (heard) =>
			takeMessage(pool, database, runner, link, inbound, { ...options, requestId, heard }, commands),
		);
	} catch (error) {
		if (!commands || !inbound.acknowledged?.() || error instanceof StillHearing) throw error;
		console.error(`bot ${link.botId}: a message was not heard, so it is asked for again`, error);
		await askAgain(pool, database, commands, link);
	}
}

async function askAgain(pool: pg.Pool, database: Database, { senders }: HeardWith, link: ChannelLink): Promise<void> {
	const { accountId, botId } = link;
	if (link.mode !== "listen")
		await senders[link.channel]
			.send(link, { text: "I could not read that message. Please send it again.", purpose: "refused" })
			.catch((error: unknown) => console.error(`bot ${botId}: asking for a message again`, error));
	await database
		.account(accountId, (sql) =>
			addHostEntry(sql, accountId, botId, {
				kind: "event",
				id: `event-${crypto.randomUUID()}`,
				text: `A message in ${CHANNEL_NAMES[link.channel] ?? link.channel} could not be read, so it got no answer.`,
				createdAt: Date.now(),
			}),
		)
		.then(() => cardsChanged(pool, botId))
		.catch((error: unknown) => console.error(`bot ${botId}: a message that was not heard`, error));
}

interface Hearing {
	outside: boolean;
	requestId: string;
	heard(sql: Sql): Promise<boolean>;
}

async function takeMessage(
	pool: pg.Pool,
	database: Database,
	runner: BotRunner,
	link: ChannelLink,
	heard: InboundMessage,
	options: Hearing,
	commands: HeardWith | undefined,
): Promise<void> {
	const { accountId, botId } = link;
	const tap = heard.tap === "bare" ? undefined : heard.tap;
	const tapped = tap && (await database.account(accountId, (sql) => tappedCard(sql, tap)));
	const inbound = tapped?.words ? { ...heard, text: tapped.words } : heard;
	const answers = !options.outside && !inbound.forwarded && !inbound.shared;
	const inOwnChat = !options.outside && isOwnersChat(link);
	const where = `${commands?.appOrigin ?? ""}/bots/${encodeURIComponent(botId)}`;
	const { name, typed, oldButton, settled } = await database.account(accountId, async (sql) => {
		const { name } = await new SettingsStore(sql, accountId, botId).read();
		const oldButton = heard.tap === "bare" && inOwnChat && approvalReply(withoutName(inbound.text, name)) !== undefined;
		const typed =
			answers && inOwnChat && !tap && !oldButton ? await typedAnswer(sql, link, inbound.text, name, where) : undefined;
		if (inOwnChat) await noteHeard(sql, link);
		const forCard = typed?.said !== undefined || typed?.decision !== undefined;
		return { name, typed, oldButton, settled: forCard && ((await options.heard(sql)) ? "now" : "before") };
	});
	if (settled === "before") return;
	const command = commands && answers && inbound.channel !== "email" ? channelCommand(inbound.text) : undefined;
	if (command) {
		const text = await answerCommand(pool, database, runner, commands!.appOrigin, link, command);
		await commands!.senders[link.channel]
			.send(link, { text })
			.catch((error: unknown) => console.error(`bot ${botId}: command`, error));
		return;
	}
	const say = async (text: string) => {
		const sent = await commands?.senders[link.channel]
			.send({ ...link, routed: false }, { text })
			.catch((error: unknown) => console.error(`bot ${botId}: answer to a card`, error));
		return sent ?? undefined;
	};
	if (oldButton) return void (await say(OLD_BUTTON));
	if (tap && !tapped?.words) return void (await say(CARD_ENDED));
	const { said, marks } = typed ?? {};
	if (said) return void (await (marks ? askInChat(database, link, marks, () => say(said)) : say(said)));
	const decision = tapped?.kind === "approval" && answers && inOwnChat ? approvalReply(inbound.text) : typed?.decision;
	const card = tap?.card ?? typed?.card;
	if (decision && card && commands?.approvals) {
		const text = await commands.approvals(link, decision, card).catch((error: unknown) => {
			console.error(`bot ${botId}: answering a card from ${link.channel}`, error);
			return `Something went wrong, so your answer may not count. Look at the card in HeyGofer: ${where}`;
		});
		await commands.senders[link.channel]
			.send(link, { text })
			.catch((error: unknown) => console.error(`bot ${botId}: approval reply`, error));
		const saysMore = !tap && (!isOnlyNo(withoutName(inbound.text, name)) || inbound.attachments?.length);
		if (decision === "allow" || !saysMore) return;
	}
	const resting = await database.account(accountId, async (sql) => {
		if (inOwnChat) await otherWordsCame(sql, link);
		return restingText(sql, accountId, botId);
	});
	if (resting !== undefined) {
		if (commands && link.mode === "direct" && inbound.channel !== "email")
			await commands.senders[link.channel]
				.send(link, { text: resting, purpose: "refused" })
				.catch((error: unknown) => console.error(`bot ${botId}: paused reply`, error));
		return;
	}
	const capped = await database.account(accountId, async (sql) => {
		const cap = await reachedCap(sql, accountId, botId, !options.outside);
		if (!cap) return undefined;
		const first = await noteCap(
			sql,
			accountId,
			botId,
			cap,
			`A message in ${CHANNEL_NAMES[inbound.channel] ?? inbound.channel} was not answered.`,
		);
		return {
			first,
			text: `${name} can't answer now: ${capName(cap, name)} is reached. It answers again ${capResets(cap)}.`,
		};
	});
	if (capped) {
		if (commands && inbound.channel !== "email" && (link.mode === "direct" ? !options.outside : capped.first))
			await commands.senders[link.channel]
				.send(link, { text: capped.text, purpose: "refused" })
				.catch((error: unknown) => console.error(`bot ${botId}: cap reply`, error));
		if (capped.first) wakeBot(pool, runner, accountId, botId);
		return;
	}
	const looping = await database.account(accountId, async (sql) => {
		const turn = await botTurn(sql, accountId, botId, inbound);
		if (turn === "stop") {
			const app = CHANNEL_NAMES[inbound.channel] ?? inbound.channel;
			const title = await channelTitle(sql, accountId, `${inbound.channel}:${inbound.externalChat}`);
			await addHostEntry(sql, accountId, botId, {
				kind: "event",
				id: `event-${crypto.randomUUID()}`,
				text: `${name} stopped answering other bots in ${title ? `${title} on ${app}` : `a ${app} chat`}: they wrote to it ${BOT_TURNS_MAX} times in a row and no person did. It answers them again when a person writes to it there, or after an hour of quiet.`,
				createdAt: Date.now(),
			});
		}
		return turn;
	});
	if (looping === "stop") {
		await cardsChanged(pool, botId);
		wakeBot(pool, runner, accountId, botId);
	}
	if (looping !== "answer") return;
	const settles =
		answers && inOwnChat && commands?.questions
			? {
					words: withoutName(inbound.text, name),
					tapped: tap !== undefined,
					cards: tap ? [tap.card] : (typed?.questions ?? []),
					answered: commands.questions,
				}
			: undefined;
	const rules =
		link.mode === "direct"
			? undefined
			: await database.account(accountId, (sql) =>
					channelRules(sql, accountId, `${link.channel}:${link.externalChat}`),
				);
	const taken = await hearMessage(
		pool,
		database,
		runner,
		link,
		inbound,
		{ ...options, ...(settled ? { heard: async () => true } : {}), rules, settles },
		commands?.files,
	);
	if (taken === "card ended") await say(CARD_ENDED);
}

async function hearMessage(
	pool: pg.Pool,
	database: Database,
	runner: BotRunner,
	link: ChannelLink,
	inbound: InboundMessage,
	{
		outside,
		rules,
		requestId,
		heard,
		settles,
	}: Hearing & {
		rules: string | undefined;
		settles:
			| { words: string; tapped: boolean; cards: string[]; answered: NonNullable<BotChannelsConfig["questions"]> }
			| undefined;
	},
	files: ChannelFilesConfig | undefined,
): Promise<"card ended" | undefined> {
	const { accountId, botId } = link;
	const hear = async (attachments: InboundAttachment[], room?: number) => {
		const { heard, kept } = files
			? await receiveChannelFiles(files, link, attachments, room)
			: {
					heard: attachments.map(
						(file) => `(${file.voice ? "A voice note" : file.name} was sent; files are not kept here.)`,
					),
					kept: [],
				};
		const named = kept.length
			? [`Attached files (library ids): ${kept.map((file) => `${file.name} (${file.id})`).join(", ")}`]
			: [];
		return { words: heard, named, ids: kept.map((file) => file.id) };
	};
	const attachments = inbound.attachments ?? [];
	const ownFiles = attachments.filter((file) => !file.shared);
	const own = await hear(ownFiles);
	const passed = await hear(
		attachments.filter((file) => file.shared),
		CHANNEL_FILES_MAX - ownFiles.length,
	);
	const said = {
		...inbound,
		text: [inbound.text, ...own.words, ...(outside ? own.named : [])].filter(Boolean).join("\n\n"),
		...(inbound.shared ? { shared: [...inbound.shared, ...passed.words, ...passed.named] } : {}),
	};
	const spoke = outside ? undefined : await database.account(accountId, (sql) => ownerSaid(sql, botId, said.text));
	const text = channelInputText(link, said, outside, rules);
	const input: BotInput = {
		requestId,
		...(spoke ? { spoke } : {}),
		outside: !outside && !inbound.shared ? null : inbound.channel === "email" ? "email" : "channel",
		...(said.text.trim() && !outside ? { recall: recallText(said.text) } : {}),
		content: files && own.ids.length && !outside ? await files.content(accountId, botId, text, own.ids) : text,
	};
	const answers = await database.account(accountId, async (sql) => {
		if (!(await heard(sql))) return [];
		const cards = settles ? await answerQuestions(sql, botId, settles.words, settles.cards) : [];
		if (settles?.tapped && !cards.length) return undefined;
		await recordChannelReply(sql, accountId, requestId, link, inbound);
		await queueInput(sql, accountId, botId, cards.length ? { ...input, answers: cards } : input);
		return cards;
	});
	if (!answers) return "card ended";
	await settles
		?.answered(link, answers)
		.catch((error: unknown) => console.error(`bot ${botId}: answered questions`, error));
	wakeBot(pool, runner, accountId, botId);
}

const CHANNEL_NAMES: Record<string, string> = { ...CHANNEL_TITLES, api: "work sent through the API" };

async function answerCommand(
	pool: pg.Pool,
	database: Database,
	runner: BotRunner,
	appOrigin: string,
	link: ChannelLink,
	command: ChannelCommand,
): Promise<string> {
	const { accountId, botId } = link;
	if (command === "help") return COMMANDS_HELP;
	if (PRIVATE_COMMANDS.includes(command) && link.mode !== "direct") return PRIVATE_IN_ROOM;
	const page = `${appOrigin}/bots/${encodeURIComponent(botId)}`;
	if (command === "usage") {
		const start = new Date();
		const monthStart = Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1);
		return database.account(accountId, async (sql) => {
			const rows = (await usageRows(sql, monthStart)).filter((row) => row.botId === botId);
			return usageText({
				name: (await new SettingsStore(sql, accountId, botId).read()).name,
				month: new Date(monthStart).toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" }),
				runs: rows.reduce((sum, row) => sum + row.runs, 0),
				inputTokens: rows.reduce((sum, row) => sum + row.inputTokens, 0),
				outputTokens: rows.reduce((sum, row) => sum + row.outputTokens, 0),
				costUsd: rows.reduce((sum, row) => sum + row.costUsd, 0),
				where: `${appOrigin}/usage`,
			});
		});
	}
	if (command === "memory")
		return database.account(accountId, async (sql) => {
			const store = new NotesStore(sql, accountId, botId);
			const active = await store.active();
			return memoryText({
				name: (await new SettingsStore(sql, accountId, botId).read()).name,
				notes: active.filter((note) => !note.pending),
				waiting: (await store.list()).filter((note) => note.pending && !note.letGo).length,
				where: `${page}/memory`,
			});
		});
	const state = await database.account(accountId, async (sql) => ({
		name: (await new SettingsStore(sql, accountId, botId).read()).name,
		paused: await isPaused(sql, accountId, botId),
		archived: (await isArchived(sql, accountId, botId)) ? await restingText(sql, accountId, botId) : undefined,
		working: (await meta(sql, botId, "status")) === "working",
		waiting: await botWaitingCount(sql, botId),
		openWork: (await new OpenWork(sql, accountId, botId).list()).filter((item) => !item.done).map((item) => item.text),
	}));
	if (command === "stop") {
		if (!state.working) return `${state.name} is not working on anything.`;
		await wakeRun(pool, runner, accountId, botId, {
			kind: "stop",
			requestId: crypto.randomUUID(),
			why: `Stopped from ${CHANNEL_TITLES[link.channel] ?? link.channel}.`,
		});
		return `Stopped ${state.name}.`;
	}
	if (state.archived) return state.archived;
	if (command === "pause") {
		if (state.paused) return `${state.name} is already paused. Send /resume to give it work again.`;
		await setPaused(pool, database, runner, accountId, botId, true);
		return `Paused ${state.name}: its work stopped and nothing new starts. Send /resume to give it work again.`;
	}
	if (command === "resume") {
		if (!state.paused) return `${state.name} is not paused.`;
		await setPaused(pool, database, runner, accountId, botId, false);
		return `Resumed ${state.name}.`;
	}
	return statusText({ ...state, where: `${appOrigin}/bots/${encodeURIComponent(botId)}` });
}

const OTHER_CHAT_NOTE =
	"The owner's last answer on a card also settles what another chat asked for. Do not repeat any action. Write that chat its answer now, and do not mention other chats.";

export async function channelInputAdmitted(
	database: Database,
	bot: RunningBot,
	input: BotInput,
	submissionId: string,
): Promise<void> {
	if (input.kind && input.kind !== "input") return;
	await database.account(bot.accountId, async (sql) => {
		await replyAdmitted(sql, bot.botId, input.requestId, submissionId);
		const task = /^channel:api:([^:]+):/.exec(input.requestId)?.[1];
		if (task) await apiTaskStarted(sql, task);
		if (input.answers) await forgetCardTurns(sql, bot.botId, input.answers);
		if (input.afterCard && (await replyAfterCard(sql, bot.botId, input.afterCard, submissionId)) === "others wait")
			await queueInput(
				sql,
				bot.accountId,
				bot.botId,
				noteInput(OTHER_CHAT_NOTE, `${input.requestId}:${submissionId}`, { card: input.afterCard }),
			);
	});
}

export async function deliverReplies(
	database: Database,
	config: BotChannelsConfig,
	jobs: Pick<JobAdder, "add">,
	bot: RunningBot,
	delivered = new Set<string>(),
	told: ReadonlySet<string> = new Set(),
): Promise<boolean> {
	const { accountId, botId, harness } = bot;
	const pending = await database.account(accountId, async (sql) => {
		await cardsEnded(sql, botId, await expireApprovals(sql, botId, "due"));
		return pendingReplies(sql, botId);
	});
	if (pending.length === 0) return false;
	const root = await harness.root(context);
	let again = false;
	let undelivered = false;
	for (const row of pending) {
		const submission = await harness.submission(row.submissionId as never, context);
		const record = submission ? await submission.status(context) : undefined;
		if (record && record.status !== "done" && record.status !== "unanswered") continue;
		const answer =
			record?.status === "done" && (record.type === "input" || record.type === "continue")
				? (await root.entries({ minEntryId: record.answer, maxEntryId: record.answer }, 1, undefined, context)).items[0]
				: undefined;
		const message = answer?.model?.[0] as
			{ content?: { type: string; text?: string }[]; timestamp?: number } | undefined;
		const text = (message?.content ?? [])
			.filter((block) => block.type === "text")
			.map((block) => block.text)
			.join("");
		const audio = answer ? await voiceNotesFor(database, config, bot, row) : [];
		if (answer && !text && audio.length === 0) {
			const next = await database.account(accountId, (sql) =>
				moveToCardRun(sql, "channel_replies", botId, row.requestId),
			);
			if (next === "moved") again = true;
			if (next !== "over") continue;
		}
		if ((await database.account(accountId, (sql) => afterWords(sql, row))) === "moved") again = true;
		const once =
			answer && row.link.channel !== "api"
				? `${row.link.channel}:${row.link.externalChat}:${String(answer.id)}`
				: undefined;
		if (once && delivered.has(once)) continue;
		if (once) delivered.add(once);
		const quiet = row.link.mode === "listen" ? endsQuiet(text) : isQuiet(text);
		if (!answer || ((!text || quiet) && audio.length === 0)) {
			if (row.link.channel === "api")
				await config.senders.api
					.send(
						row.link,
						answer && !text
							? { text: "The bot stopped without an answer.", purpose: "refused" }
							: { text: "", purpose: "reply" },
					)
					.catch((error: unknown) => console.error(`bot ${botId}: api reply`, error));
			else if (
				record?.status === "unanswered" &&
				MODEL_FAILURES.has(record.reason) &&
				row.link.channel !== "email" &&
				row.link.mode !== "listen" &&
				!delivered.has(`${row.link.channel}:${row.link.externalChat}:failed`) &&
				(await database.account(accountId, (sql) => stillLinked(sql, row.link)))
			) {
				delivered.add(`${row.link.channel}:${row.link.externalChat}:failed`);
				const name = await database.account(
					accountId,
					async (sql) => (await new SettingsStore(sql, accountId, botId).read()).name,
				);
				await config.senders[row.link.channel]
					.send(row.link, {
						text: failedReplyText(name),
						...(row.replyTo ? { replyTo: row.replyTo } : {}),
						purpose: "refused",
					})
					.catch((error: unknown) => console.error(`bot ${botId}: failed-run note`, error));
			}
			continue;
		}
		const alreadyTold = message?.timestamp !== undefined && told.has(toldKey(row.link, message.timestamp));
		if (alreadyTold && audio.length === 0) {
			if (row.link.routed && row.link.mode === "direct")
				await database.account(accountId, (sql) => noteAnswered(sql, row.link));
			continue;
		}
		const reply: OutgoingReply = {
			requestId: row.requestId,
			link: row.link,
			text: quiet || alreadyTold ? "" : text,
			...(row.replyTo ? { replyTo: row.replyTo } : {}),
			...(row.references ? { references: row.references } : {}),
			...(row.subject ? { subject: row.subject } : {}),
			...(row.createdAt !== undefined ? { createdAt: row.createdAt } : {}),
			submissionId: row.submissionId,
			own: [wordsOfRun(row.submissionId)],
			attempt: 1,
		};
		if (await sendReply(database, config, jobs, bot, reply, audio)) undelivered = true;
	}
	return (again && (await deliverReplies(database, config, jobs, bot, delivered, told))) || undelivered;
}

const REPLY_SENDS_MAX = 5;
const REPLY_WAIT_MAX_MS = 10 * 60_000;
const REPLY_READ_AGAIN_MS = 30_000;

export interface OutgoingReply {
	requestId: string;
	link: ChannelLink;
	text: string;
	replyTo?: string;
	references?: string[];
	subject?: string;
	createdAt?: number;
	byItself?: boolean;
	submissionId?: string;
	own?: string[];
	attempt: number;
}

export async function sendReply(
	database: Database,
	config: BotChannelsConfig,
	jobs: Pick<JobAdder, "add">,
	bot: { accountId: string; botId: string },
	reply: OutgoingReply,
	voiceNotes?: OutboundAudio[],
): Promise<boolean> {
	const { accountId, botId } = bot;
	const { attempt } = reply;
	let { link } = reply;
	const api = link.channel === "api";
	const made = await (async () => {
		if (attempt > 1 && (await database.system("chat reply: deleted?", (sql) => isDeleted(sql, accountId))))
			return "gone";
		const chat = await database.account(accountId, async (sql) => {
			const chosen = reply.byItself && attempt > 1 ? await ownersChat(sql, accountId, botId) : link;
			return chosen && (await stillLinked(sql, chosen)) ? chosen : undefined;
		});
		if (!chat) return "gone";
		link = chat;
		if (api) return { text: reply.text, images: [], audio: [] };
		const audio = voiceNotes ?? (await voiceNotesFor(database, config, bot, reply));
		return { ...(await replyWithCharts(reply.text, link.channel === "email")), audio };
	})().catch((error: unknown) => {
		console.error(`bot ${botId}: the ${link.channel} reply was not made ready`, error);
		return undefined;
	});
	if (made === "gone") return false;
	if (isOwnersChat(link))
		await database
			.account(accountId, (sql) => otherWordsCame(sql, link, reply.own))
			.catch((error: unknown) => console.error(`bot ${botId}: noting words in ${link.channel}`, error));
	const sent: ChannelDelivery = !made
		? { ok: false, error: "it could not be made ready", retryable: true, waitMs: REPLY_READ_AGAIN_MS }
		: await config.senders[link.channel]
				.send(link, {
					text: made.text,
					...(made.images.length ? { images: made.images } : {}),
					...(made.audio.length ? { audio: made.audio } : {}),
					...(reply.replyTo ? { replyTo: reply.replyTo } : {}),
					...(reply.references ? { references: reply.references } : {}),
					...(reply.subject ? { subject: reply.subject } : {}),
					purpose: "reply",
				})
				.catch((error: unknown) => {
					console.error(`bot ${botId}: the ${link.channel} reply was cut off`, error);
					return {
						ok: false,
						error: error instanceof Error ? error.message : String(error),
						retryable: false,
						posted: "maybe",
					};
				});
	if (link.routed && link.mode === "direct" && (sent.ok || sent.posted))
		await database
			.account(accountId, (sql) => (reply.byItself ? noteSpokeUp(sql, link) : noteAnswered(sql, link)))
			.catch((error: unknown) => console.error(`bot ${botId}: noting who wrote in ${link.channel}`, error));
	if (sent.ok) return false;
	if (sent.waitMs !== undefined && sent.waitMs <= REPLY_WAIT_MAX_MS && attempt < REPLY_SENDS_MAX) {
		const kept = await jobs
			.add(
				"chat-reply",
				{ accountId, botId, reply: { ...reply, link, attempt: attempt + 1 } },
				{
					jobKey: `chat-reply:${reply.requestId}`,
					runAt: new Date(Date.now() + sent.waitMs),
					maxAttempts: 1,
				},
			)
			.then(() => true)
			.catch((error: unknown) => {
				console.error(`bot ${botId}: the ${link.channel} reply was not put off`, error);
				return false;
			});
		if (kept) return false;
	}
	console.error(`bot ${botId}: the ${link.channel} reply was not sent: ${sent.error}`);
	if (api) return false;
	const why = sent.error
		.replace(/https?:\/\/\S+/g, "…")
		.replace(/[\w.-]+:\d{4,5}\b/g, "…")
		.replace(/^fetch failed$/, "the connection broke")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 200)
		.replace(/\.$/, "");
	const app = CHANNEL_NAMES[link.channel] ?? link.channel;
	await database.account(accountId, (sql) =>
		addHostEntry(sql, accountId, botId, {
			kind: "event",
			id: `undelivered:${botId}:${reply.requestId}`,
			text:
				sent.posted === "partly"
					? `Only the first part of an answer reached ${app}: ${why}. All of it is here.`
					: sent.posted === "maybe"
						? `An answer may not have reached ${app} whole: ${why}. All of it is here.`
						: `An answer did not reach ${app}: ${why}. It is only here.`,
			createdAt: Date.now(),
		}),
	);
	return true;
}

export async function voiceNotesFor(
	database: Database,
	config: BotChannelsConfig,
	bot: { accountId: string; botId: string },
	row: { requestId: string; createdAt?: number; submissionId?: string },
): Promise<OutboundAudio[]> {
	if (!config.voiceNotes || row.createdAt === undefined) return [];
	const { accountId, botId } = bot;
	const notes = await database.account(accountId, (sql) =>
		voiceNotesAnswering(sql, botId, row.requestId, row.createdAt!, row.submissionId),
	);
	const where = `${config.appOrigin}/bots/${encodeURIComponent(botId)}`;
	const audio: OutboundAudio[] = [];
	for (const note of notes) {
		const file = await getFile(config.voiceNotes, accountId, note.id).catch(() => undefined);
		if (file)
			audio.push({
				name: note.name,
				mime: note.mime,
				bytes: file.body,
				fallback: `A voice note: play it in the app, ${where}`,
			});
	}
	return audio;
}

export async function tellWaitingChats(
	database: Database,
	config: BotChannelsConfig,
	botId: string,
	chats: readonly AskedChat[],
	title: string,
	typed: boolean | "approval" = false,
	choices?: CardChoices,
): Promise<void> {
	const where = `${config.appOrigin}/bots/${encodeURIComponent(botId)}`;
	for (const { marks, ...link } of chats) {
		const send = async () => {
			const sent = await config.senders[link.channel]
				.send(link, {
					text: waitingNotice(link, title, where, typed),
					purpose: "waiting",
					...(choices && link.mode === "direct"
						? {
								choices: {
									card: choices.card,
									words: choices.words.map((word) => (link.called ? `${link.called}, ${word}` : word)),
								},
							}
						: {}),
				})
				.catch((error: unknown) => console.error(`bot ${botId}: waiting notice`, error));
			return sent ?? undefined;
		};
		if (marks)
			await askInChat(database, link, marks, send).catch((error: unknown) =>
				console.error(`bot ${botId}: noting a card in ${link.channel}`, error),
			);
		else await send();
	}
}

const toldKey = (link: ChannelLink, saidAt: number) => `${link.channel}:${link.externalChat}:${saidAt}`;

export async function sendProgress(
	database: Database,
	config: BotChannelsConfig,
	accountId: string,
	botId: string,
	turn: readonly string[],
	line: string,
	whole?: { saidAt: number; told: Set<string> },
): Promise<void> {
	for (const link of await database.account(accountId, (sql) => waitingChats(sql, botId, turn))) {
		if (link.mode === "listen") continue;
		const sent = await config.senders[link.channel]
			.send(link, { text: line, purpose: "progress" })
			.catch((error: unknown) => console.error(`bot ${botId}: progress`, error));
		if (sent?.ok && whole && link.channel !== "email" && link.channel !== "api")
			whole.told.add(toldKey(link, whole.saidAt));
	}
}

export function emailWriteAdapter(
	senders: ChannelSenders,
	database: Database,
	accountId: string,
	botId: string,
): WriteAdapter {
	return {
		id: "email.send",
		kind: "neither",
		send: async (action) => {
			const args = action.intent.args as { to: string; subject: string; body: string; inReplyTo?: string };
			const thread = args.inReplyTo
				? await database.account(accountId, (sql) => mailThread(sql, botId, args.inReplyTo!))
				: undefined;
			if (args.inReplyTo && !thread)
				return { ok: false, error: `There is no mail ${args.inReplyTo} in the inbox to reply to.`, retryable: false };
			const link: ChannelLink = { channel: "email", externalChat: args.to, accountId, botId, mode: "direct" };
			const result = await senders.email.send(link, {
				text: args.body,
				subject: args.subject,
				...(thread?.messageId ? { replyTo: thread.messageId, references: thread.references } : {}),
			});
			return result.ok
				? { ok: true }
				: { ok: false, error: result.error, retryable: result.retryable && result.posted === undefined };
		},
	};
}
