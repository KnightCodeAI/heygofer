import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import { capName, capResets, reachedCap } from "@heygofer/core/billing";
import { noteCap } from "./caps.ts";
import { isArchived, isPaused, meta, noteActivity, SettingsStore, setMeta } from "@heygofer/core/bots";
import { moveToCardRun } from "@heygofer/core/channels";
import { type BotMessage, MESSAGE_MAX, type SendResult } from "@heygofer/core/groups";
import { type FileStore, getFile, putFile } from "@heygofer/core/files";
import { addHostEntry, botMessageInput, isQuiet } from "@heygofer/core/threads";
import { appendAccountEvent } from "@heygofer/db";
import { previewLine, storedText } from "@heygofer/protocol";
import type { Database } from "@heygofer/ports";
import type pg from "pg";
import type { BotRunner, RunningBot } from "../runs/runner.ts";
import { type BotInput, recallText, wakeBot, wakeRun } from "../runs/wake.ts";
import { cardsChanged } from "./actions.ts";
import { botComputerName } from "./bot-computer.ts";
import { acquireComputer, type BotComputersConfig, onComputer, releaseHold } from "./computers.ts";
import { MODEL_FAILURES } from "./lane.ts";

const context = BACKGROUND_CONTEXT;

export interface BotMessagesConfig {
	pool: pg.Pool;
	database: Database;
	runner(): BotRunner;
	files?: FileStore;
	computers?: BotComputersConfig;
}

export async function chainHop(database: Database, accountId: string, botId: string): Promise<number> {
	return Number((await database.account(accountId, (sql) => meta(sql, botId, "chain_hop"))) || 0);
}

export async function noteChain(
	database: Database,
	{ accountId, botId }: RunningBot,
	chain: NonNullable<Extract<BotInput, { content: unknown }>["chain"]>,
): Promise<void> {
	await database.account(accountId, async (sql) => {
		await setMeta(sql, accountId, botId, "chain_hop", String(chain.hop));
		await setMeta(sql, accountId, botId, "chain_intent", chain.intent);
	});
}

export async function otherBots(
	database: Database,
	accountId: string,
	botId: string,
): Promise<{ id: string; name: string; purpose: string }[]> {
	return database.account(accountId, async (sql) => {
		const { rows } = await sql.query<{ id: string }>("SELECT id FROM bots WHERE id <> $1 ORDER BY created_at", [botId]);
		const bots = [];
		for (const { id } of rows) {
			if (await isArchived(sql, accountId, id)) continue;
			const settings = await new SettingsStore(sql, accountId, id).read();
			bots.push({ id, name: settings.name, purpose: settings.purpose });
		}
		return bots;
	});
}

export async function sendBotMessage(
	config: BotMessagesConfig,
	accountId: string,
	fromBot: string,
	message: { toBot: string; text: string; intent: BotMessage["intent"]; replyTo?: string; paths?: string[] },
	readFile?: (path: string) => Promise<{ name: string; bytes: Uint8Array } | { error: string }>,
): Promise<SendResult> {
	const archived = await config.database.account(accountId, (sql) => isArchived(sql, accountId, message.toBot));
	if (archived)
		return {
			ok: false,
			reason: "Nothing was sent: the owner has archived that bot. Do not try to reach it another way.",
		};
	const pausedName = await config.database.account(accountId, async (sql) =>
		(await isPaused(sql, accountId, message.toBot))
			? (await new SettingsStore(sql, accountId, message.toBot).read()).name
			: undefined,
	);
	if (pausedName !== undefined)
		return {
			ok: false,
			reason: `${pausedName} is paused by the owner, so nothing was sent. Do not try to reach it another way; tell the owner if you need it.`,
		};
	const capped = await config.database.account(accountId, async (sql) => {
		const cap = await reachedCap(sql, accountId, message.toBot, false);
		if (!cap) return undefined;
		const name = (await new SettingsStore(sql, accountId, message.toBot).read()).name;
		const noted = await noteCap(sql, accountId, message.toBot, cap, "A message from another bot was not taken.");
		return {
			noted,
			reason: `Nothing was sent to ${name}: ${capName(cap, name)} is reached, and nobody is waiting on this work. It starts again by itself ${capResets(cap)}. Say that in one line and stop. Do not retry, and do not hand this to another bot to work around the cap.`,
		};
	});
	if (capped) {
		if (capped.noted) wakeBot(config.pool, config.runner(), accountId, message.toBot);
		return { ok: false, reason: capped.reason };
	}
	const files: NonNullable<BotMessage["files"]> = [];
	for (const path of message.paths ?? []) {
		if (!readFile || !config.files)
			return {
				ok: false,
				reason: "Nothing was sent: you have no computer to send files from. Send the message without files.",
			};
		const read = await readFile(path);
		if ("error" in read) return { ok: false, reason: `Nothing was sent. ${read.error}` };
		const ref = await putFile(
			config.files,
			accountId,
			{ name: read.name, kind: "bot-output", botId: message.toBot },
			read.bytes,
		);
		files.push({ id: ref.id, name: ref.name, size: ref.size });
	}
	const hop = (await chainHop(config.database, accountId, fromBot)) + 1;
	const fromName = await config.database.account(
		accountId,
		async (sql) => (await new SettingsStore(sql, accountId, fromBot).read()).name,
	);
	const full: BotMessage = {
		id: `msg_${crypto.randomUUID()}`,
		fromBot,
		fromName,
		toBot: message.toBot,
		text: storedText(message.text.slice(0, MESSAGE_MAX)),
		intent: message.intent,
		hop,
		...(message.replyTo ? { replyTo: message.replyTo } : {}),
		...(files.length ? { files } : {}),
	};
	if (message.intent === "result" || message.intent === "status")
		await config.database.account(accountId, (sql) =>
			sql.query("UPDATE bot_requests SET result_sent = true WHERE bot_id = $1 AND from_bot = $2", [
				fromBot,
				message.toBot,
			]),
		);
	const delivered = await receiveBotMessage(config, accountId, full);
	if (delivered) await noteBotMessage(config, accountId, fromBot, "to", full);
	return delivered ? { ok: true, id: full.id } : { ok: false, reason: "That bot could not take the message." };
}

export async function receiveBotMessage(
	config: BotMessagesConfig,
	accountId: string,
	message: BotMessage,
): Promise<boolean> {
	const requestId = `bot:${message.id}`;
	const fresh = await config.database.account(accountId, async (sql) => {
		const { rows: both } = await sql.query("SELECT id FROM bots WHERE id = $1 OR id = $2", [
			message.fromBot,
			message.toBot,
		]);
		if (both.length !== 2) return false;
		const { rows } = await sql.query(
			"INSERT INTO bot_messages_seen (account_id, bot_id, id, at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING id",
			[accountId, message.toBot, message.id, Date.now()],
		);
		if (rows.length === 0) return false;
		if (message.intent !== "result")
			await sql.query(
				"INSERT INTO bot_requests (account_id, bot_id, request_id, from_bot, message_id, hop) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING",
				[accountId, message.toBot, requestId, message.fromBot, message.id, message.hop],
			);
		return true;
	});
	if (!fresh) return false;
	await noteBotMessage(config, accountId, message.toBot, "from", message);
	await wakeRun(config.pool, config.runner(), accountId, message.toBot, {
		requestId,
		recall: recallText(message.text),
		content: `${botMessageInput(message.fromName, message.intent, message.text)}${await receiveFiles(config, accountId, message)}`,
		whenBusy: "followUp",
		outside: "bot",
		chain: { hop: message.hop, intent: message.intent },
	});
	return true;
}

export async function copyFilesToComputer(
	config: { database: Database; computers?: BotComputersConfig; files?: FileStore },
	accountId: string,
	botId: string,
	folder: string,
	list: readonly { id: string; name: string }[],
): Promise<Map<string, string>> {
	const copied = new Map<string, string>();
	const { computers, files } = config;
	if (!computers || !files || list.length === 0) return copied;
	const access = await config.database.account(
		accountId,
		async (sql) => (await new SettingsStore(sql, accountId, botId).read()).computerAccess,
	);
	if (!access) return copied;
	const computer = await botComputerName(config.database, accountId, botId);
	const held = await acquireComputer(computers, computer, botId, "run").catch(() => undefined);
	if (!held || !("holdId" in held)) return copied;
	try {
		await onComputer(computers, computer, botId, async (env) => {
			for (const file of list) {
				const stored = await getFile(files, accountId, file.id);
				if (!stored) continue;
				const written = await env.writeFile(`${env.cwd}/${folder}/${safeName(file.name)}`, stored.body, context);
				if (written.ok) copied.set(file.id, `~/${folder}/${safeName(file.name)}`);
			}
		});
	} catch (error) {
		console.error(`bot ${botId}: files were not copied to ~/${folder}`, error);
	} finally {
		await releaseHold(computers, computer, held.holdId).catch(() => undefined);
	}
	return copied;
}

async function receiveFiles(config: BotMessagesConfig, accountId: string, message: BotMessage): Promise<string> {
	if (!message.files?.length) return "";
	const folder = `from-bots/${message.fromName.replace(/[^\w.-]+/g, "-") || "bot"}`;
	const copied = await copyFilesToComputer(config, accountId, message.toBot, folder, message.files);
	const lines = message.files.map((file) =>
		copied.has(file.id)
			? `- ${copied.get(file.id)} (${file.size} bytes)`
			: `- ${safeName(file.name)} (${file.size} bytes): not on your computer; the owner has it in your Library`,
	);
	return `\nFiles sent with it:\n${lines.join("\n")}`;
}

const safeName = (name: string) => name.replace(/[/\\]+/g, "-").replace(/\s+/g, " ");

export async function botRequestAdmitted(
	database: Database,
	bot: RunningBot,
	input: BotInput,
	submissionId: string,
): Promise<void> {
	if (!input.requestId.startsWith("bot:")) return;
	await database.account(bot.accountId, (sql) =>
		sql.query("UPDATE bot_requests SET submission_id = $1 WHERE bot_id = $2 AND request_id = $3", [
			submissionId,
			bot.botId,
			input.requestId,
		]),
	);
}

export async function returnResults(config: BotMessagesConfig, bot: RunningBot): Promise<void> {
	const { accountId, botId, harness } = bot;
	const { rows } = await config.database.account(accountId, (sql) =>
		sql.query<{
			request_id: string;
			submission_id: string;
			from_bot: string;
			message_id: string;
			hop: number;
			result_sent: boolean;
		}>(
			"SELECT request_id, submission_id, from_bot, message_id, hop, result_sent FROM bot_requests WHERE bot_id = $1 AND submission_id IS NOT NULL AND NOT parked",
			[botId],
		),
	);
	let again = false;
	for (const row of rows) {
		const submission = await harness.submission(row.submission_id as never, context);
		const record = submission ? await submission.status(context) : undefined;
		if (record && record.status !== "done" && record.status !== "unanswered") continue;
		const answered = !row.result_sent && record?.status === "done" && record.type !== "write";
		const root = await harness.root(context);
		const answer = answered
			? (await root.entries({ minEntryId: record.answer, maxEntryId: record.answer }, 1, undefined, context)).items[0]
			: undefined;
		const reply = answer?.model?.[0] as { content?: { type: string; text?: string }[] } | undefined;
		const text = (reply?.content ?? [])
			.filter((block) => block.type === "text")
			.map((block) => block.text)
			.join("");
		if (answered && !text) {
			const waits = await config.database.account(accountId, (sql) =>
				moveToCardRun(sql, "bot_requests", botId, row.request_id),
			);
			if (waits === "moved") again = true;
			if (waits !== "over") continue;
		}
		await config.database.account(accountId, (sql) =>
			sql.query("DELETE FROM bot_requests WHERE bot_id = $1 AND request_id = $2", [botId, row.request_id]),
		);
		const failed = !row.result_sent && record?.status === "unanswered" && MODEL_FAILURES.has(record.reason);
		if (!failed && (!answered || !text || isQuiet(text))) continue;
		const fromName = await config.database.account(
			accountId,
			async (sql) => (await new SettingsStore(sql, accountId, botId).read()).name,
		);
		const result: BotMessage = {
			id: `msg_${crypto.randomUUID()}`,
			fromBot: botId,
			fromName,
			toBot: row.from_bot,
			text: failed ? `${fromName} couldn't answer: its model failed.` : storedText(text.slice(0, MESSAGE_MAX)),
			intent: "result",
			hop: row.hop,
			replyTo: row.message_id,
		};
		if (await receiveBotMessage(config, accountId, result).catch(() => false))
			await noteBotMessage(config, accountId, botId, "to", result);
	}
	if (again) await returnResults(config, bot);
}

async function noteBotMessage(
	config: BotMessagesConfig,
	accountId: string,
	botId: string,
	direction: "to" | "from",
	message: BotMessage,
): Promise<void> {
	const peerBotId = direction === "to" ? message.toBot : message.fromBot;
	const at = Date.now();
	const preview = await config.database.account(accountId, async (sql) => {
		await addHostEntry(sql, accountId, botId, {
			kind: "bot-message",
			id: `bm-${direction}-${message.id}`,
			direction,
			peerBotId,
			intent: message.intent,
			text: message.text,
			createdAt: at,
		});
		const peer =
			direction === "from"
				? message.fromName
				: (await new SettingsStore(sql, accountId, message.toBot).read()).name || "another Bot";
		const text = previewLine(message.text);
		const line = direction === "to" ? `Messaged ${peer}` : `Message from ${peer}`;
		const preview = text ? `${line}: ${text}` : line;
		await noteActivity(sql, accountId, botId, preview, at);
		return preview;
	});
	await cardsChanged(config.pool, botId);
	await appendAccountEvent(config.pool, accountId, { kind: "bot-activity", botId, preview, at });
}
