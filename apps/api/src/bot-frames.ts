import {
	answerOwnerCard,
	type BotComputersConfig,
	cardsChanged,
	type ChannelFilesConfig,
	copyFilesToComputer,
	inputKnown,
	type BotRunner,
	type OwnerAnswerConfig,
	questionsAnswered,
	queueInput,
	transcribeFile,
	wakeBot,
	recallText,
	wakeRun,
} from "@heygofer/adapters";
import type { Principal } from "@heygofer/core/auth";
import { capName, capResets, reachedCap } from "@heygofer/core/billing";
import {
	accountModels,
	botModel,
	isPaused,
	meta,
	type ModelsConfig,
	ownedBot,
	ownerSaid,
	pausedText,
	SettingsStore,
} from "@heygofer/core/bots";
import { answerQuestions } from "@heygofer/core/channels";
import { type FileStore, withAttachedFiles } from "@heygofer/core/files";
import { accountCredentials } from "@heygofer/core/vault";
import { addHostEntry, hostEntry, viewOfFrames, withReplyContext } from "@heygofer/core/threads";
import { framesSince } from "@heygofer/db";
import type { Database } from "@heygofer/ports";
import type { Bot, ClientFrame, RoutineRunEntry } from "@heygofer/protocol";
import { RoutineStore, STOPPED_BY_HAND } from "@heygofer/core/routines";
import type pg from "pg";

export interface BotWork {
	pool: pg.Pool;
	database: Database;
	runner: BotRunner;
	files: FileStore;
	models: ModelsConfig;
	cards: OwnerAnswerConfig;
	computers?: BotComputersConfig;
}

export async function botFrame(
	work: BotWork,
	principal: Pick<Principal, "accountId">,
	botId: string,
	frame: Extract<ClientFrame, { botId: string }>,
): Promise<boolean> {
	const { accountId } = principal;
	await work.database.account(accountId, (sql) => ownedBot(sql, botId));
	const known = frame.type === "submit" ? await work.database.account(accountId, (sql) => inputKnown(sql, botId, frame.requestId)) : undefined;
	if (known === "waiting") wakeBot(work.pool, work.runner, accountId, botId);
	if (known) return true;
	if (frame.type === "submit" && (await pausedNote(work, accountId, botId))) return false;
	if (frame.type === "submit" && (await cappedNote(work, accountId, botId))) return false;
	if (frame.type === "submit") {
		const shown = frame.replyTo || frame.routineId || frame.quote ? viewOfFrames(await framesSince(work.pool, accountId, botId, undefined)) : undefined;
		const replied = frame.replyTo ? shown?.entries.find((entry) => entry.id === frame.replyTo) : undefined;
		const quoted = frame.quote?.replace(/\s+/g, " ").trim();
		const quoteFrom = quoted
			? shown?.entries.flatMap((entry) => (entry.kind === "message" && entry.from && entry.text.replace(/\s+/g, " ").includes(quoted) ? [entry.from] : []))[0]
			: undefined;
		const routine = frame.routineId ? await work.database.account(accountId, (sql) => new RoutineStore(sql, accountId, botId).get(frame.routineId!)) : undefined;
		const lastRun = routine
			? shown?.entries.findLast((entry): entry is RoutineRunEntry => entry.kind === "routine-run" && entry.routineId === routine.id && entry.messages.length > 0)
			: undefined;
		const setup =
			frame.setup === true &&
			(await work.database.account(accountId, async (sql) => {
				const settings = await new SettingsStore(sql, accountId, botId).read();
				return !settings.purpose.trim() && !settings.instructions.trim();
			}));
		const spoke = await work.database.account(accountId, (sql) => ownerSaid(sql, botId, frame.text, replied?.kind === "message" ? (replied.role === "assistant" ? replied.text : "") : quoteFrom ? "" : undefined));
		const typed = withReplyContext(frame.text, {
			...(setup ? { setup: true } : {}),
			...(frame.replyTo ? { replyTo: frame.replyTo } : {}),
			...(frame.quote !== undefined ? { quote: frame.quote } : {}),
			...(quoteFrom ? { quoteFrom } : {}),
			...(replied?.kind === "message" ? { replyText: replied.text, ...(replied.from ? { replyFrom: replied.from } : {}) } : {}),
			...(routine ? { routine: { id: routine.id, name: routine.name, ...(lastRun ? { report: lastRun.messages.map((message) => message.text).join("\n\n") } : {}) } } : {}),
		});
		const attachments = frame.attachments ?? [];
		const toComputer = (files: readonly { id: string; name: string }[]) =>
			copyFilesToComputer({ database: work.database, files: work.files, ...(work.computers ? { computers: work.computers } : {}) }, accountId, botId, "attachments", files);
		const content = attachments.length ? await withAttachedFiles(work.files, accountId, typed, attachments, await seesImages(work, accountId, botId), toComputer) : typed;
		const answers = await work.database.account(accountId, async (sql) => {
			const cards = await answerQuestions(sql, botId, frame.text);
			await queueInput(sql, accountId, botId, {
				requestId: frame.requestId,
				content,
				recall: recallText(frame.text),
				typed: true,
				spoke,
				outside: null,
				...(cards.length ? { answers: cards } : {}),
				...(frame.later ? { whenBusy: "followUp" as const } : {}),
			});
			return cards;
		});
		wakeBot(work.pool, work.runner, accountId, botId);
		await questionsAnswered(work.cards, accountId, botId, answers);
	} else if (frame.type === "stop") await wakeRun(work.pool, work.runner, accountId, botId, { kind: "stop", requestId: crypto.randomUUID(), why: STOPPED_BY_HAND });
	else if (frame.type === "answer") await answerOwnerCard(work.cards, accountId, botId, frame.entryId, frame.value);
	else if (frame.type === "retry") await retryRun(work, accountId, botId, frame.entryId);
	return true;
}

async function pausedNote(work: BotWork, accountId: string, botId: string): Promise<boolean> {
	const added = await work.database.account(accountId, async (sql) => {
		if (!(await isPaused(sql, accountId, botId))) return undefined;
		const name = (await new SettingsStore(sql, accountId, botId).read()).name;
		await addHostEntry(sql, accountId, botId, {
			kind: "event",
			id: `paused-${botId}`,
			text: pausedText(name),
			createdAt: Date.now(),
		});
		return true;
	});
	if (added) await cardsChanged(work.pool, botId);
	return added === true;
}

async function cappedNote(work: BotWork, accountId: string, botId: string): Promise<boolean> {
	const held = await work.database.account(accountId, async (sql) => {
		const cap = await reachedCap(sql, accountId, botId, true);
		if (!cap) return false;
		const name = (await new SettingsStore(sql, accountId, botId).read()).name;
		const said = capName(cap, name);
		await addHostEntry(sql, accountId, botId, {
			kind: "event",
			id: `capped-${botId}`,
			text: `${said[0]!.toUpperCase()}${said.slice(1)} is reached, and your caps stop your own messages too, so this one was not sent to the model. Raise the cap in Settings, Usage, or send it again ${capResets(cap)}.`,
			createdAt: Date.now(),
		});
		return true;
	});
	if (held) {
		await cardsChanged(work.pool, botId);
		wakeBot(work.pool, work.runner, accountId, botId);
	}
	return held;
}

async function retryRun(work: BotWork, accountId: string, botId: string, entryId: string): Promise<void> {
	const offered = await work.database.account(accountId, async (sql) => {
		const entry = await hostEntry(sql, botId, entryId);
		if (entry?.kind !== "event" || !entry.retry || (await meta(sql, botId, "status")) === "working") return false;
		const { retry: _used, ...plain } = entry;
		await addHostEntry(sql, accountId, botId, plain);
		return true;
	});
	if (offered) await wakeRun(work.pool, work.runner, accountId, botId, { kind: "retry", requestId: `retry:${entryId}` });
}

export function channelFiles(work: BotWork, transcribeUrl?: string): ChannelFilesConfig {
	return {
		files: work.files,
		transcribe: (accountId, fileId) =>
			transcribeFile(
				{ files: work.files, credentials: (id) => accountCredentials(work.database, work.files.kek, id), ...(transcribeUrl ? { apiUrl: transcribeUrl } : {}) },
				accountId,
				fileId,
			),
		content: async (accountId, botId, text, fileIds) =>
			withAttachedFiles(work.files, accountId, text, fileIds, await seesImages(work, accountId, botId), (files) =>
				copyFilesToComputer({ database: work.database, files: work.files, ...(work.computers ? { computers: work.computers } : {}) }, accountId, botId, "attachments", files),
			),
	};
}

async function seesImages(work: BotWork, accountId: string, botId: string): Promise<boolean> {
	const model = await work.database.account(accountId, (sql) => botModel(sql, botId));
	const models = accountModels(work.models, accountCredentials(work.database, work.files.kek, accountId));
	return model !== undefined && (models.getModel(model.provider, model.modelId)?.input ?? []).includes("image");
}

export async function botModelChanged(work: BotWork, accountId: string, botId: string, model: Bot["model"]): Promise<void> {
	await wakeRun(work.pool, work.runner, accountId, botId, {
		kind: "configure",
		requestId: crypto.randomUUID(),
		change: { model: { provider: model.provider, modelId: model.modelId }, ...(model.thinking ? { thinkingLevel: model.thinking as never } : {}) },
	});
}
