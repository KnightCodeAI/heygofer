import {
	APPROVAL_TTL_MS,
	botApprovals,
	computerChecker,
	gate,
	getApproval,
	isOutside,
	markOutside,
	siteChecker,
} from "@heygofer/core/approvals";
import { cardsEnded, YES_OR_NO } from "@heygofer/core/channels";
import { END_TURN, type WriteAdapter } from "@heygofer/core/actions";
import { botEntity, meta, SettingsStore, setMeta, TAB_RECORDING_KEY } from "@heygofer/core/bots";

export const LAST_PAGE_KEY = "last_page";
import { NotesStore } from "@heygofer/core/memory";
import {
	botUserFor,
	type BrowserResult,
	type ComputerAccess,
	computerName,
	type ComputerRefusal,
	computerTools,
	browserRunTool,
	clockOf,
	type PageFunction,
	type ProgramSandbox,
	confirmPurchaseTool,
	metaSavedSteps,
	purchaseConfirmed,
	PURCHASE_SPENT_KEY,
	PurchaseGuard,
	rememberingComputer,
	waitOutCheck,
	savedStepsTool,
	StepRecorder,
} from "@heygofer/core/computers";
import { botOutput, SHARE_FILE_MAX, shareFileTool } from "@heygofer/core/files";
import { loadQuickJSWasm } from "@knightcode/codemode";
import { InlineCodemodeSandbox } from "@knightcode/codemode/portable";
import { addHostEntry, ASKED_OWNER, COMPUTER_ALLOWED_NOTE } from "@heygofer/core/threads";
import { ownWords, type Refused, refusedWith } from "@heygofer/core/web";
import { AUTHENTICATOR_FIELD, classifyLoginFailure, vaultEnvironment } from "@heygofer/core/vault";
import { appendAccountEvent } from "@heygofer/db";
import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import type { ToolRegistration } from "@knightcode/durable";
import { createBashTool, createEditTool, createReadTool, createWriteTool } from "@knightcode/durable/tools";
import { Connection, RemoteExecutionEnv } from "@knightcode/env";
import type { Database, ObjectStorage } from "@heygofer/ports";
import { type BotActionsConfig, cardsChanged, gateContext, noteCard, postFiles } from "./actions.ts";
import { tellWaitingChats } from "./channels.ts";
import {
	acquireComputer,
	type BotComputersConfig,
	heartbeatHold,
	openComputerTransport,
	releaseHold,
} from "./computers.ts";
import { computerBrowser, computerDesktop, computerFillLogin } from "../computers/screen-actions.ts";
import { resolveInboxItem } from "./inbox.ts";
import { COMPUTER_ALLOWED_KEY, OTHERS_KEY, RUN_KEY } from "../channels/turn-marks.ts";

const RENEW_WHILE_OPEN_MS = 5 * 60_000;
const COMPUTER_REASK_MS = 10 * 60_000;

export interface BotComputer {
	name(): Promise<string>;
	hold(): Promise<string>;
	release(): Promise<void>;
	env: RemoteExecutionEnv;
	tools(): ToolRegistration[];
	newRun(): void;
	finishRecording(): Promise<void>;
	pointAt(x: number, y: number): Promise<BrowserResult>;
	readFile(path: string): Promise<{ name: string; bytes: Uint8Array } | { error: string }>;
}

export async function botComputerName(database: Database, accountId: string, botId: string): Promise<string> {
	const settings = await database.account(accountId, (sql) => new SettingsStore(sql, accountId, botId).read());
	return computerName(accountId, settings.privateComputer ? botId : undefined);
}

const SCREEN = { width: 1280, height: 800 };

export async function botComputer(
	computers: BotComputersConfig,
	actions: BotActionsConfig,
	files: { storage: ObjectStorage },
	accountId: string,
	botId: string,
): Promise<BotComputer> {
	const { database } = actions;
	const name = () => botComputerName(database, accountId, botId);
	let held: { computer: string; hold: Promise<string> } | undefined;
	const hold = async (): Promise<string> => {
		const computer = await name();
		if (held?.computer === computer) {
			const holdId = await held.hold.catch(() => undefined);
			if (holdId && (await heartbeatHold(computers, computer, holdId))) return holdId;
		}
		const taking = acquireComputer(computers, computer, botId, "run").then((result) => {
			if ("holdId" in result) return result.holdId;
			throw new Error(
				result.refused === "spending_limit"
					? "The computer is stopped: the spending limit is reached. Chat still works; the owner can raise the limit in Usage & Billing."
					: "The computer is under maintenance; try again shortly.",
			);
		});
		held = { computer, hold: taking };
		taking.catch(() => {
			if (held?.hold === taking) held = undefined;
		});
		return taking;
	};
	const renewHeld = async () => {
		const current = held;
		const holdId = current && (await current.hold.catch(() => undefined));
		if (current && holdId) await heartbeatHold(computers, current.computer, holdId);
	};
	const release = async () => {
		const current = held;
		held = undefined;
		if (!current) return;
		const holdId = await current.hold.catch(() => undefined);
		if (holdId) await releaseHold(computers, current.computer, holdId).catch(() => undefined);
	};
	const connection = new Connection({
		transport: async (token, events) => {
			await hold();
			const renew = setInterval(() => void renewHeld().catch(() => undefined), RENEW_WHILE_OPEN_MS);
			try {
				return await openComputerTransport(computers, await name(), botId, token, {
					...events,
					end: (reason) => {
						clearInterval(renew);
						events.end(reason);
					},
				});
			} catch (error) {
				clearInterval(renew);
				throw error;
			}
		},
	});
	const env = new RemoteExecutionEnv({
		connection,
		id: `computer:${accountId}:${botId}`,
		cwd: `/home/${await botUserFor(botId)}`,
	});
	const readFile = async (path: string) => {
		const full = path.trim().replace(/^~(?=\/|$)/, env.cwd);
		const read = await env.readBinaryFile(full, BACKGROUND_CONTEXT);
		if (!read.ok) return { error: `${path}: ${read.error.message}` };
		if (read.value.length > SHARE_FILE_MAX) return { error: `${path} is over ${SHARE_FILE_MAX / 1024 / 1024} MB.` };
		return { name: full.split("/").filter(Boolean).pop() ?? "file", bytes: read.value };
	};
	const save = botOutput({ database, storage: files.storage, kek: actions.kek }, accountId, botId);
	const post = postFiles(actions, accountId, botId);
	const recordingChanged = async (since: number | undefined) => {
		const bot = await database.account(accountId, async (sql) => {
			if (since === undefined)
				await sql.query("DELETE FROM bot_meta WHERE bot_id = $1 AND key = $2", [botId, TAB_RECORDING_KEY]);
			else await setMeta(sql, accountId, botId, TAB_RECORDING_KEY, String(since));
			return botEntity(sql, accountId, botId);
		});
		await appendAccountEvent(actions.pool, accountId, { kind: "bot", bot });
	};
	const recorded = async (result: BrowserResult): Promise<BrowserResult> => {
		const recording = result.recording;
		if (!recording) return result;
		if (recording.active) {
			await recordingChanged(recording.startedAt ?? Date.now());
			return result;
		}
		await recordingChanged(undefined);
		const { data, ...told } = recording;
		const shown = { ...result, recording: told };
		if (!recording.path) return shown;
		const read = data ? { bytes: Uint8Array.from(atob(data), (c) => c.charCodeAt(0)) } : await readFile(recording.path);
		if ("error" in read)
			return { ...shown, error: `The recording was saved at ${recording.path} but could not be posted: ${read.error}` };
		const length = recording.seconds !== undefined ? ` (${clockOf(recording.seconds)})` : "";
		const seconds = Math.round(recording.seconds ?? 0);
		const fileName = `Tab recording (${seconds >= 60 ? `${Math.floor(seconds / 60)} min ${seconds % 60} s` : `${seconds} s`}).mp4`;
		const file = await save({ name: fileName, mime: "video/mp4", bytes: read.bytes });
		await post(`Recording of my browser tab${length}${recording.note ? `: ${recording.note}` : ""}.`, [file]);
		return { ...shown, posted: fileName };
	};
	let page: string | undefined;
	let filled: { origin: string; code: boolean; at: number } | undefined;
	const purchases = new PurchaseGuard({
		read: async (element, keys) =>
			computerBrowser(computers, await name(), botId, { action: "snapshot", element, ...(keys ? { keys } : {}) }),
		point: async (x, y) =>
			computerBrowser(computers, await name(), botId, {
				action: "point",
				x: x / SCREEN.width,
				y: y / SCREEN.height,
				press: true,
			}),
		confirmed: (scope, as) => database.account(accountId, (sql) => purchaseConfirmed(sql, botId, scope, as)),
		spent: () =>
			database.account(accountId, (sql) => setMeta(sql, accountId, botId, PURCHASE_SPENT_KEY, String(Date.now()))),
	});
	const checkComputer = computerChecker(gateContext(actions, accountId, botId));
	const access: ComputerAccess = {
		checkSite: siteChecker(gateContext(actions, accountId, botId)),
		siteNotes: async (url) =>
			(await database.account(accountId, (sql) => new NotesStore(sql, accountId, botId).forSite(url))).map((note) =>
				note.name.startsWith("site-") ? note.body : `${note.description}: ${note.body}`,
			),
		browser: async (asked) => {
			await hold();
			const guarded = await purchases.browser(asked);
			if ("refused" in guarded) return guarded.refused;
			const { request } = guarded;
			if (request.action !== "location" && request.action !== "dialog" && request.action !== "fill")
				await database.account(accountId, (sql) => markOutside(sql, accountId, botId, RUN_KEY, "web"));
			const computer = await name();
			const result = await waitOutCheck(
				(next) => computerBrowser(computers, computer, botId, next),
				await computerBrowser(computers, computer, botId, request),
			);
			if (request.action === "record") return recorded(result);
			if (result.dialog) await database.account(accountId, (sql) => markOutside(sql, accountId, botId, RUN_KEY, "web"));
			if (result.url && result.url !== page) {
				page = result.url;
				await database.account(accountId, (sql) => setMeta(sql, accountId, botId, LAST_PAGE_KEY, result.url!));
			}
			await purchases.saw(result);
			const refusal = filled && loginRefusal(result, filled);
			if (refusal) {
				filled = undefined;
				return { ...result, signInNote: [result.signInNote, refusal].filter(Boolean).join(" ") };
			}
			return result;
		},
		desktop: async (request) => {
			await hold();
			const refused = await purchases.desktop(request);
			if (refused) return refused;
			return computerDesktop(computers, await name(), botId, request);
		},
		fillLogin: async (ref, itemId, field) => {
			await hold();
			const result = await computerFillLogin(computers, await name(), botId, { ref, itemId, field });
			const origin = originOf(page);
			if (origin) filled = { origin, code: field !== undefined && AUTHENTICATOR_FIELD.test(field), at: Date.now() };
			return result;
		},
		showScreen: async (caption) => {
			await hold();
			const shot = await computerDesktop(computers, await name(), botId, { action: "screenshot", always: true });
			if (!shot.image) throw new Error(shot.error ?? "The screenshot failed.");
			const bytes = Uint8Array.from(atob(shot.image.data), (c) => c.charCodeAt(0));
			const fileName = `${
				caption
					.replace(/[\\/:*?"<>|\p{Cc}]+/gu, " ")
					.replace(/\s+/g, " ")
					.trim()
					.slice(0, 120) || "Screen"
			}.png`;
			const file = await save({ name: fileName, mime: shot.image.mimeType, bytes });
			await post(caption.slice(0, 500), [file]);
			return fileName;
		},
	};
	const allowed = computerAllowed(actions, accountId, botId);
	const recorder = new StepRecorder();
	const savedSteps = metaSavedSteps((work) => database.account(accountId, work), accountId, botId);
	return {
		newRun: () => recorder.clear(),
		pointAt: async (x, y) => {
			await hold();
			return computerBrowser(computers, await name(), botId, { action: "point", x, y });
		},
		finishRecording: async () => {
			const since = await database.account(accountId, (sql) => meta(sql, botId, TAB_RECORDING_KEY));
			if (!since) return;
			await access.browser({ action: "record", stop: true });
		},
		name,
		hold,
		release,
		env,
		readFile,
		tools: () => {
			const bash = createBashTool({
				prepare: async (execution) =>
					void Object.assign(
						execution.env,
						await database.account(accountId, (sql) => vaultEnvironment(sql, actions.kek, accountId, botId)),
					),
			});
			const checked = [
				{
					...bash,
					description: `${bash.description} It runs on your cloud computer; for the owner's own PC use run_on_my_computer. Edit files with edit (via tool_search), not sed.`,
				},
				createReadTool(),
				createWriteTool(),
				{ ...createEditTool(), deferred: true as const },
				...computerTools(rememberingComputer(access, botId)),
				confirmPurchaseTool(
					(intent, options) => gate(gateContext(actions, accountId, botId), intent, options),
					purchases,
				),
				shareFileTool({ read: readFile, save, post }),
			]
				.map((tool) => checkedComputerTool(tool as ToolRegistration, checkComputer, () => page))
				.map((tool) => guardComputerTool(tool, allowed))
				.map((tool) => (tool.name.startsWith("browser_") ? recordedTool(tool, recorder) : tool));
			const byName = new Map(checked.map((tool) => [tool.name, tool]));
			const browser = () => ({
				browser_navigate: byName.get("browser_navigate"),
				browser_snapshot: byName.get("browser_snapshot"),
				browser_act: byName.get("browser_act"),
				browser_page: byName.get("browser_page"),
			});
			const run = browserRunTool(browser, (globals) => tracedSandbox(botId, globals));
			const saved = savedStepsTool(
				savedSteps,
				() => recorder,
				browser,
				async (steps, replaced) => {
					await database.account(accountId, (sql) =>
						addHostEntry(sql, accountId, botId, {
							kind: "event",
							id: `event-steps-${crypto.randomUUID()}`,
							text: `${replaced ? "Updated" : "Saved"} the steps for “${steps.label}” (${steps.steps.length} ${steps.steps.length === 1 ? "step" : "steps"}): see Computer, Saved steps.`,
							createdAt: Date.now(),
						}),
					);
					await cardsChanged(actions.pool, botId);
				},
			);
			return [...checked, run, saved];
		},
	};
}

function recordedTool(tool: ToolRegistration, recorder: StepRecorder): ToolRegistration {
	return {
		...tool,
		execute: (async (args: Record<string, unknown>, ...rest: unknown[]) => {
			const result = await (tool.execute as (args: unknown, ...more: unknown[]) => Promise<unknown>)(args, ...rest);
			const shaped = (result ?? {}) as {
				output?: { type: string; text?: string }[];
				isError?: boolean;
				control?: unknown;
			};
			if (shaped.control === undefined) recorder.record(tool.name, args ?? {}, shaped);
			return result;
		}) as ToolRegistration["execute"],
	};
}

export function computerAllowed(
	actions: BotActionsConfig,
	accountId: string,
	botId: string,
): () => Promise<ComputerRefusal | undefined> {
	let asking: Promise<ComputerRefusal | undefined> | undefined;
	return async () => {
		const free = await actions.database.account(
			accountId,
			async (sql) => !(await isOutside(sql, botId, OTHERS_KEY)) || (await isOutside(sql, botId, COMPUTER_ALLOWED_KEY)),
		);
		if (free) return undefined;
		asking ??= askForComputer(actions, accountId, botId).finally(() => {
			asking = undefined;
		});
		return asking;
	};
}

async function askForComputer(
	actions: BotActionsConfig,
	accountId: string,
	botId: string,
): Promise<ComputerRefusal | undefined> {
	const waiting = {
		text: `The owner was asked to let you keep using the computer after reading outside text. ${ASKED_OWNER}`,
		asked: true,
	};
	const pending = (await actions.database.account(accountId, (sql) => botApprovals(sql, botId, "pending"))).filter(
		(approval) => approval.action.tool === "computer.use",
	);
	const askedAt = (approval: { expiresAt: number }) => approval.expiresAt - APPROVAL_TTL_MS;
	const asked = pending.find((approval) => Date.now() - askedAt(approval) < COMPUTER_REASK_MS);
	if (asked) {
		const chats = await noteCard(actions, accountId, botId, [asked.id, asked.actionId]);
		if (actions.channels)
			await tellWaitingChats(actions.database, actions.channels, botId, chats, asked.action.title, "approval", {
				card: asked.id,
				words: YES_OR_NO,
			});
		return waiting;
	}
	for (const stale of pending) {
		const allowed = await actions.database.account(accountId, async (sql) => {
			const { rowCount } = await sql.query(
				"UPDATE approvals SET state = 'expired', expires_at = $1 WHERE id = $2 AND state = 'pending'",
				[Date.now(), stale.id],
			);
			if (rowCount) await cardsEnded(sql, botId, [stale.id]);
			return !rowCount && (await getApproval(sql, stale.id))?.state === "allowed";
		});
		if (allowed) return undefined;
		await resolveInboxItem(actions, accountId, { approvalId: stale.id });
	}
	const result = await gate(gateContext(actions, accountId, botId), {
		tool: "computer.use",
		title: "Keep using the computer after reading outside text",
		target: "computer",
		args: {},
	});
	if (result.decision === "run") return undefined;
	return result.decision === "refuse" ? { text: "A block rule stops the computer here.", asked: false } : waiting;
}

export function computerUseAdapter(actions: BotActionsConfig, accountId: string, botId: string): WriteAdapter {
	return {
		id: "computer.use",
		kind: "neither",
		tellsDone: true,
		send: async (action) => {
			if (!action.approvalId)
				await actions.database.account(accountId, (sql) =>
					markOutside(sql, accountId, botId, COMPUTER_ALLOWED_KEY, "web"),
				);
			await actions.tellBot?.(accountId, botId, COMPUTER_ALLOWED_NOTE, `computer-allowed:${action.id}`);
			return { ok: true, confirmed: true };
		},
	};
}

export function checkedComputerTool(
	tool: ToolRegistration,
	check: (tool: string, args: Record<string, unknown>, page?: string) => Promise<Refused | undefined>,
	page?: () => string | undefined,
): ToolRegistration {
	const execute = tool.execute as (...args: unknown[]) => unknown;
	return {
		...tool,
		execute: (async (...args: unknown[]) => {
			const refused = await check(tool.name, (args[0] ?? {}) as Record<string, unknown>, page?.());
			if (refused) return refusedWith(refused);
			return execute(...args);
		}) as ToolRegistration["execute"],
	} as ToolRegistration;
}

export function guardComputerTool(
	tool: ToolRegistration,
	allowed: () => Promise<ComputerRefusal | undefined>,
): ToolRegistration {
	const execute = tool.execute as (...args: unknown[]) => unknown;
	return {
		...tool,
		execute: (async (...args: unknown[]) => {
			const instead = await allowed();
			if (instead === undefined) return execute(...args);
			return instead.asked ? { ...ownWords(instead.text, false), control: END_TURN } : ownWords(instead.text);
		}) as ToolRegistration["execute"],
	} as ToolRegistration;
}

const originOf = (url: string | undefined) => {
	try {
		return url ? new URL(url).origin : undefined;
	} catch {
		return undefined;
	}
};

const LOGIN_ANSWER_MS = 3 * 60_000;

export function loginRefusal(
	result: BrowserResult,
	filled: { origin: string; code: boolean; at: number },
	now = Date.now(),
): string | undefined {
	if (!result.signIn || now - filled.at > LOGIN_ANSWER_MS || originOf(result.url) !== filled.origin) return undefined;
	const words =
		/Page text[^:]*:\n([\s\S]*?)(?:\n\nElements:|$)/.exec(result.snapshot ?? "")?.[1]?.slice(0, 1_500) ?? "";
	const verdict = classifyLoginFailure({ step: filled.code ? "code" : "login", alert: words });
	if (verdict === "invalid")
		return filled.code
			? "The site says the code from the saved authenticator key was wrong: the key may be out of date. Ask the owner with request_secret (kind code), or hand them the screen."
			: "The site says the saved login is wrong. Ask the owner for the right one with request_secret (kind login, the same name replaces it); do not try it again.";
	if (verdict === "transient" && /\S/.test(words))
		return "The site's trouble looks passing (a rate limit, an outage or a check), not a wrong login: keep the saved login and try again later.";
	return undefined;
}

function tracedSandbox(botId: string, globals: PageFunction[]): ProgramSandbox {
	const started = Date.now();
	const program = crypto.randomUUID().slice(0, 8);
	const log = (what: string) =>
		console.info(`bot ${botId}: browser_run ${program} ${what} at ${Date.now() - started} ms`);
	const box = new InlineCodemodeSandbox({
		wasm: loadQuickJSWasm(),
		globals: globals.map((global) =>
			global.name === "find"
				? global
				: {
						...global,
						execute: async (args: unknown) => {
							const from = Date.now();
							log(`${global.name} starts`);
							try {
								return await global.execute(args);
							} finally {
								log(`${global.name} took ${Date.now() - from} ms`);
							}
						},
					},
		),
		memoryLimitBytes: 64 * 1024 * 1024,
	});
	return {
		execute: async (script, options) => {
			log("starts");
			const result = await box.execute(script, options).catch((error: unknown) => {
				log("threw");
				throw error;
			});
			log(result.ok ? "ended" : options?.signal?.aborted ? "paused" : "failed");
			return result;
		},
		close: () => box.close(),
	};
}
