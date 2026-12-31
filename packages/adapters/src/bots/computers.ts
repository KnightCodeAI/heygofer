import {
	addHold,
	BLOCK_MS,
	botUserFor,
	type ComputerProvider,
	type ComputerState,
	computerMeta,
	computerState,
	dropHold,
	type HoldKind,
	holdsComputer,
	holdsOf,
	IDLE_MS,
	MAX_AWAKE_MS,
	lastBotOf,
	nextDue,
	NOT_RESET,
	NOT_SAVED,
	NOT_STOPPED,
	noteFilled,
	noteRunning,
	noteUnfilled,
	lossToTell,
	noteLoss,
	noteSaved,
	noteUnsavable,
	noteUnsaved,
	parseComputerName,
	renewHold,
	type Lease,
	type MaintenanceKind,
	type RestorePlan,
	runMaintenance,
	SAVE_UNREADABLE,
	saveAgainAt,
	SaveCoordinator,
	saveWorkspace,
	setComputerMeta,
	type SleepReason,
	type UnsavedReason,
	checkWorkspace,
	storesWorkspace,
	restoreWorkspace,
	UnreadableSave,
} from "@heygofer/core/computers";
import { isDeleted } from "@heygofer/core/auth";
import { billingView, reserveFor, settle } from "@heygofer/core/billing";
import { recordingSessions } from "@heygofer/core/skills";
import type { ComputerState as ClientComputerState } from "@heygofer/protocol";
import { appendAccountEvent, LeaseHeldError, publish, withLease } from "@heygofer/db";
import { type Database, jobKeys, type ObjectStorage, type Sql } from "@heygofer/ports";
import { Connection, RemoteExecutionEnv, type Transport, type TransportEvents } from "@knightcode/env";
import type pg from "pg";
import type { JobAdder } from "../providers/jobs/graphile/index.ts";
import { type LocalModelsConfig } from "../desktop/local-models.ts";
import { addChatEvent, notifyOwner, type PushKeys } from "./inbox.ts";

export interface BotComputersConfig {
	pool: pg.Pool;
	database: Database;
	jobs: Pick<JobAdder, "add" | "remove">;
	storage: ObjectStorage;
	kek: CryptoKey;
	provider(computer: string): ComputerProvider;
	metered: boolean;
	idleMs?: number;
	now?: () => number;
	home?: LocalModelsConfig;
	push?: PushKeys;
}

export const computerClock = (config: Pick<BotComputersConfig, "now">) => config.now?.() ?? Date.now();
const clock = computerClock;

export const CONTROL_CHECK_IN_MS = 20_000;
export const CONTROL_IDLE_MS = 60_000;
const controlSeenKey = (botId: string) => `control_seen:${botId}`;
const controlWaitedKey = (botId: string) => `control_waited:${botId}`;
export const OWNER_HAS_CONTROL =
	"The owner has taken control of your screen, so your actions on it wait until they hand it back. Tell them what you need, or work on something else.";
export const CONTROL_RETURNED =
	"The owner left your screen, so it is yours again. Look at it first (browser_snapshot or computer_screenshot): they may have changed it.";

export async function controlCheckIn(config: BotComputersConfig, computer: string, botId: string): Promise<void> {
	const { accountId } = parseComputerName(computer);
	await inAccount(config, accountId, (sql) =>
		setComputerMeta(sql, accountId, computer, controlSeenKey(botId), String(clock(config))),
	);
}

export async function screenBusy(
	config: BotComputersConfig,
	computer: string,
	botId: string,
): Promise<string | undefined> {
	const { accountId } = parseComputerName(computer);
	const state = await inAccount(config, accountId, async (sql) => ({
		controllers: JSON.parse((await computerMeta(sql, computer, "controllers")) ?? "{}") as Record<string, string>,
		seen: Number((await computerMeta(sql, computer, controlSeenKey(botId))) ?? 0),
	}));
	if (state.controllers[botId] !== "user") return undefined;
	if (clock(config) - state.seen <= CONTROL_IDLE_MS) {
		await inAccount(config, accountId, (sql) =>
			setComputerMeta(sql, accountId, computer, controlWaitedKey(botId), "1"),
		);
		return OWNER_HAS_CONTROL;
	}
	await handBackControl(config, computer, botId);
	return CONTROL_RETURNED;
}

export type HoldRefused = { refused: "spending_limit" | "maintenance" };

const COMPUTER_LEASE_MS = 3 * 60_000;
const LOCK_WAIT_MS = 2 * 60_000;

export async function acquireComputer(
	config: BotComputersConfig,
	computer: string,
	botId: string,
	kind: HoldKind,
	ttlMs?: number,
): Promise<{ holdId: string } | HoldRefused> {
	const { accountId, botId: privateBot } = parseComputerName(computer);
	if (privateBot && botId !== privateBot) throw new Error("This computer belongs to another bot.");
	const inMaintenance = async () =>
		(await inAccount(config, accountId, (sql) => computerState(sql, computer))) === "maintenance";
	if (await inMaintenance()) return { refused: "maintenance" };
	const refused = await withComputer(config, computer, async () => {
		if (await inMaintenance()) return "maintenance" as const;
		return (await ensureRunning(config, computer)) ? undefined : ("spending_limit" as const);
	});
	if (refused) return { refused };
	const holdId = await inAccount(config, accountId, (sql) =>
		addHold(sql, accountId, computer, botId, kind, clock(config), ttlMs),
	);
	await armComputer(config, computer);
	return { holdId };
}

export function heartbeatHold(config: BotComputersConfig, computer: string, holdId: string): Promise<boolean> {
	const { accountId } = parseComputerName(computer);
	return inAccount(config, accountId, (sql) => renewHold(sql, accountId, computer, holdId, clock(config)));
}

export async function releaseHold(config: BotComputersConfig, computer: string, holdId: string): Promise<void> {
	const { accountId } = parseComputerName(computer);
	await inAccount(config, accountId, (sql) => dropHold(sql, accountId, computer, holdId, clock(config)));
	await armComputer(config, computer);
}

export async function budgetChanged(config: BotComputersConfig, computer: string): Promise<void> {
	const { accountId } = parseComputerName(computer);
	await withComputer(config, computer, async () => {
		if (!config.metered) return;
		if ((await inAccount(config, accountId, (sql) => computerState(sql, computer))) !== "running") return;
		const probe = await inAccount(config, accountId, (sql) => reserveFor(sql, accountId, "computer", 1));
		if (probe === "insufficient") await sleepComputer(config, computer, "spending_limit");
		else await inAccount(config, accountId, (sql) => settle(sql, accountId, probe.id, 0));
	});
	await armComputer(config, computer);
}

export async function computerAlarm(config: BotComputersConfig, computer: string): Promise<void> {
	const { accountId } = parseComputerName(computer);
	const idleMs = config.idleMs ?? IDLE_MS;
	const closed = await withComputer(config, computer, async () => {
		if (await accountClosed(config, accountId)) return true;
		const job = await inAccount(config, accountId, (sql) => computerMeta(sql, computer, "maintenance_job"));
		if (job) return void (await runJob(config, computer, JSON.parse(job) as MaintenanceJob));
		const now = clock(config);
		const decision = await inAccount(config, accountId, async (sql) => {
			await sql.query("DELETE FROM computer_holds WHERE computer = $1 AND expires_at <= $2", [computer, now]);
			if ((await computerState(sql, computer)) !== "running") return "none" as const;
			const holds = await holdsOf(sql, computer);
			const idle =
				holds.length === 0 && now - Number((await computerMeta(sql, computer, "last_active")) ?? now) >= idleMs;
			const since = Number((await computerMeta(sql, computer, "awake_since")) ?? now);
			const overtime = now - since >= MAX_AWAKE_MS && holds.every((hold) => hold.kind === "viewer");
			if ((idle || overtime) && (await saveAgainAt(sql, computer)) <= now)
				return idle ? ("idle" as const) : ("uptime" as const);
			const block = await computerMeta(sql, computer, "block");
			return !block || (JSON.parse(block) as { endsAt: number }).endsAt <= now ? ("block" as const) : ("none" as const);
		});
		if (decision === "idle" || decision === "uptime") await sleepComputer(config, computer, decision);
		else if (decision === "block") {
			await settleBlock(config, computer);
			if (!(await reserveBlock(config, computer))) await sleepComputer(config, computer, "spending_limit");
		}
		if ((await inAccount(config, accountId, (sql) => computerState(sql, computer))) === "running")
			await keepAlive(config, computer);
	});
	if (!closed) await armComputer(config, computer);
}

export async function armComputer(config: BotComputersConfig, computer: string): Promise<void> {
	const { accountId } = parseComputerName(computer);
	const due = await inAccount(config, accountId, async (sql) =>
		(await computerMeta(sql, computer, "maintenance_job"))
			? clock(config)
			: nextDue(sql, computer, config.idleMs ?? IDLE_MS, clock(config)),
	);
	if (due === undefined) return config.jobs.remove(jobKeys.computerAlarm(computer));
	await config.jobs.add(
		"computer-alarm",
		{ computer },
		{ jobKey: jobKeys.computerAlarm(computer), runAt: new Date(Math.max(clock(config), due)) },
	);
}

export async function openComputerTransport(
	config: BotComputersConfig,
	computer: string,
	botId: string,
	token: string,
	events: TransportEvents,
): Promise<Transport> {
	const { accountId } = parseComputerName(computer);
	if (!(await inAccount(config, accountId, (sql) => holdsComputer(sql, computer, botId))))
		throw new Error("the bot does not hold the computer");
	return config.provider(computer).transport(computer, await botUserFor(botId), token, events);
}

export async function onComputer<T>(
	config: BotComputersConfig,
	computer: string,
	botId: string,
	work: (env: RemoteExecutionEnv) => Promise<T>,
): Promise<T> {
	const connection = new Connection({
		transport: (token, events) => openComputerTransport(config, computer, botId, token, events),
	});
	const env = new RemoteExecutionEnv({
		connection,
		id: `computer:${computer}:${botId}`,
		cwd: `/home/${await botUserFor(botId)}`,
	});
	try {
		return await work(env);
	} finally {
		connection.close();
	}
}

export async function computerStatus(
	config: BotComputersConfig,
	computer: string,
): Promise<{ state: ComputerState; stoppedReason?: string; holds: number; savedGeneration?: number; step?: string }> {
	const { accountId } = parseComputerName(computer);
	const saved = await coordinatorOf(config, computer).latestCompleted();
	return inAccount(config, accountId, async (sql) => {
		const stoppedReason = await computerMeta(sql, computer, "stopped_reason");
		const step = await computerMeta(sql, computer, "step");
		return {
			state: await computerState(sql, computer),
			...(stoppedReason ? { stoppedReason } : {}),
			holds: (await holdsOf(sql, computer)).length,
			...(saved ? { savedGeneration: saved.generation } : {}),
			...(step ? { step } : {}),
		};
	});
}

export async function computerClientState(config: BotComputersConfig, computer: string): Promise<ClientComputerState> {
	const { accountId, botId: privateBot } = parseComputerName(computer);
	return inAccount(config, accountId, async (sql) => {
		const state = await computerState(sql, computer);
		const recordings = await recordingSessions(sql, accountId, privateBot);
		const step = await computerMeta(sql, computer, "step");
		const job = await computerMeta(sql, computer, "maintenance_job");
		const controllers = JSON.parse((await computerMeta(sql, computer, "controllers")) ?? "{}") as Record<
			string,
			"bot" | "user"
		>;
		const bots = new Set([...(await holdsOf(sql, computer)).map((hold) => hold.botId), ...Object.keys(controllers)]);
		const billing = await billingView(sql, accountId);
		const { rows } = await sql.query<{ generation: number; completed_at: string | null }>(
			"SELECT generation, completed_at FROM computer_saves WHERE computer = $1 AND state = 'completed' ORDER BY generation DESC LIMIT 1",
			[computer],
		);
		const saved = rows[0];
		return {
			status:
				state === "running"
					? "awake"
					: state === "maintenance"
						? "maintenance"
						: (await computerMeta(sql, computer, "stopped_reason")) === "stopped"
							? "off"
							: "sleeping",
			...(saved
				? { generation: saved.generation, ...(saved.completed_at ? { lastSavedAt: Number(saved.completed_at) } : {}) }
				: {}),
			screens: [...bots].map((botId) => ({ botId, controller: controllers[botId] ?? "bot" })),
			...(job
				? {
						job: {
							action: (JSON.parse(job) as { kind: NonNullable<ClientComputerState["job"]>["action"] }).kind,
							...(step ? { step } : {}),
						},
					}
				: {}),
			...((await computerMeta(sql, computer, "save_unreadable")) ? { saveUnreadable: true } : {}),
			...(recordings.length > 0 ? { recordings } : {}),
			hoursUsed: billing.computerHours.used,
			hoursIncluded: billing.computerHours.included,
		};
	});
}

export async function setComputerControl(
	config: BotComputersConfig,
	computer: string,
	botId: string,
	take: boolean,
): Promise<ClientComputerState> {
	const { accountId } = parseComputerName(computer);
	await inAccount(config, accountId, async (sql) => {
		const controllers = JSON.parse((await computerMeta(sql, computer, "controllers")) ?? "{}") as Record<
			string,
			"bot" | "user"
		>;
		controllers[botId] = take ? "user" : "bot";
		await setComputerMeta(sql, accountId, computer, "controllers", JSON.stringify(controllers));
		if (take) await setComputerMeta(sql, accountId, computer, controlSeenKey(botId), String(clock(config)));
		if (take) await setComputerMeta(sql, accountId, computer, controlWaitedKey(botId), undefined);
	});
	await screensRecheck(config, computer);
	return computerClientState(config, computer);
}

export async function controlWaited(config: BotComputersConfig, computer: string, botId: string): Promise<boolean> {
	const { accountId } = parseComputerName(computer);
	return inAccount(config, accountId, async (sql) => {
		const waited = (await computerMeta(sql, computer, controlWaitedKey(botId))) === "1";
		if (waited) await setComputerMeta(sql, accountId, computer, controlWaitedKey(botId), undefined);
		return waited;
	});
}

export const CONTROL_HANDED_BACK =
	"The owner handed your screen back. Look at it first (browser_snapshot or computer_screenshot): they may have changed it. Then go on with what you were doing.";

export async function handBackControl(config: BotComputersConfig, computer: string, botId: string): Promise<void> {
	const { accountId } = parseComputerName(computer);
	const handed = await inAccount(config, accountId, async (sql) => {
		const controllers = JSON.parse((await computerMeta(sql, computer, "controllers")) ?? "{}") as Record<
			string,
			"bot" | "user"
		>;
		if (controllers[botId] !== "user") return false;
		controllers[botId] = "bot";
		await setComputerMeta(sql, accountId, computer, "controllers", JSON.stringify(controllers));
		return true;
	});
	if (handed) await changed(config, computer);
}

export async function saveComputer(config: BotComputersConfig, computer: string, job: string): Promise<void> {
	if (await isUnfilled(config, computer))
		throw new Error("The computer's files were not put back, so it is not saved over its last save.");
	const coordinator = coordinatorOf(config, computer);
	await coordinator.save(await coordinator.acquire(job));
	const { accountId } = parseComputerName(computer);
	const { failed } = await inAccount(config, accountId, (sql) => noteSaved(sql, accountId, computer));
	if (failed) await tellOwner(config, computer, "The computer is saved again.");
}

async function staysUnsaved(config: BotComputersConfig, computer: string, reason: UnsavedReason): Promise<boolean> {
	const { accountId } = parseComputerName(computer);
	if (await isUnfilled(config, computer)) {
		await inAccount(config, accountId, (sql) => noteUnsavable(sql, accountId, computer, clock(config)));
		return false;
	}
	const there = await config
		.provider(computer)
		.reconnect(computer)
		.catch(() => true);
	const { stays, begins, first, lastTry } = await inAccount(config, accountId, (sql) =>
		noteUnsaved(sql, accountId, computer, there ? reason : "provider", clock(config)),
	);
	if (stays && begins) await tellOwner(config, computer, NOT_SAVED, first ? "push" : undefined);
	else if (stays && lastTry && reason === "stopped") await tellOwner(config, computer, NOT_STOPPED);
	return stays;
}

async function tellLoss(config: BotComputersConfig, computer: string): Promise<void> {
	const { accountId } = parseComputerName(computer);
	const now = clock(config);
	const loss = await inAccount(config, accountId, (sql) => lossToTell(sql, computer, now));
	if (!loss) return;
	const told = await tellOwner(config, computer, loss.text, loss.push ? "push" : undefined);
	await inAccount(config, accountId, (sql) => noteLoss(sql, accountId, computer, { told, push: loss.push, now }));
}

async function tellOwner(config: BotComputersConfig, computer: string, text: string, push?: "push"): Promise<boolean> {
	const { accountId, botId: privateBot } = parseComputerName(computer);
	let told = false;
	try {
		const botId = privateBot ?? (await inAccount(config, accountId, (sql) => lastBotOf(sql, accountId, computer)));
		if (!botId) return true;
		await addChatEvent(config, accountId, botId, text, clock(config));
		told = true;
		if (push) await notifyOwner(config, accountId, botId, "input", text, "problems");
	} catch (error) {
		console.error(`computer ${computer}: telling the owner`, error);
	}
	return told;
}

export const inAccount = <T>(
	config: Pick<BotComputersConfig, "database">,
	accountId: string,
	work: (sql: Sql) => Promise<T>,
) => config.database.account(accountId, work);

const accountClosed = (config: Pick<BotComputersConfig, "database">, accountId: string) =>
	config.database.system("computer: account closed?", (sql) => isDeleted(sql, accountId));

const isUnfilled = async (config: BotComputersConfig, computer: string) =>
	(await inAccount(config, parseComputerName(computer).accountId, (sql) => computerMeta(sql, computer, "unfilled"))) !==
	undefined;

const putAway = async (config: BotComputersConfig, computer: string, provider: ComputerProvider) =>
	(await isUnfilled(config, computer).catch(() => false)) ? provider.destroy(computer) : provider.stop(computer);

export const holds = (config: BotComputersConfig, computer: string, botId: string) =>
	inAccount(config, parseComputerName(computer).accountId, (sql) => holdsComputer(sql, computer, botId));

const chains = new Map<string, Promise<unknown>>();

export async function withComputer<T>(
	config: Pick<BotComputersConfig, "pool" | "now">,
	computer: string,
	work: () => Promise<T>,
): Promise<T> {
	const previous = chains.get(computer) ?? Promise.resolve();
	const run = previous
		.catch(() => undefined)
		.then(async () => {
			const deadline = clock(config) + LOCK_WAIT_MS;
			for (;;) {
				try {
					return await withLease(config.pool, `computer:${computer}`, { ttlMs: COMPUTER_LEASE_MS }, () => work());
				} catch (error) {
					if (!(error instanceof LeaseHeldError) || clock(config) > deadline) throw error;
					await new Promise((resolve) => setTimeout(resolve, 500));
				}
			}
		});
	chains.set(computer, run);
	try {
		return await run;
	} finally {
		if (chains.get(computer) === run) chains.delete(computer);
	}
}

async function ensureRunning(config: BotComputersConfig, computer: string): Promise<boolean> {
	const { accountId } = parseComputerName(computer);
	const provider = config.provider(computer);
	if ((await inAccount(config, accountId, (sql) => computerState(sql, computer))) === "running") {
		if (await provider.reconnect(computer)) return true;
		await settleBlock(config, computer);
		await inAccount(config, accountId, async (sql) => {
			await sql.query("DELETE FROM computer_holds WHERE computer = $1", [computer]);
			await setComputerMeta(sql, accountId, computer, "state", "stopped");
		});
	}
	await tellLoss(config, computer);
	if (await accountClosed(config, accountId))
		throw new Error("This account is being deleted, so its computer stays off.");
	if (!(await reserveBlock(config, computer))) {
		await inAccount(config, accountId, (sql) =>
			setComputerMeta(sql, accountId, computer, "stopped_reason", "spending_limit"),
		);
		return false;
	}
	try {
		await start(config, computer, provider);
		return true;
	} catch (error) {
		try {
			await putAway(config, computer, provider);
		} finally {
			await inAccount(config, accountId, async (sql) => {
				const block = await computerMeta(sql, computer, "block");
				if (block) await settle(sql, accountId, (JSON.parse(block) as { id: string }).id, 0);
				await setComputerMeta(sql, accountId, computer, "block", undefined);
			});
		}
		throw error;
	}
}

const generationOf = (plan: RestorePlan) =>
	plan.kind === "snapshot" ? plan.handle.generation : plan.kind === "archive" ? plan.generation : undefined;

async function start(config: BotComputersConfig, computer: string, provider: ComputerProvider): Promise<void> {
	if (await isUnfilled(config, computer)) {
		await provider.destroy(computer);
		const { accountId } = parseComputerName(computer);
		await inAccount(config, accountId, (sql) => setComputerMeta(sql, accountId, computer, "unfilled", undefined));
	}
	if (provider.resume && (await provider.resume(computer))) return awake(config, computer);
	const plan = await coordinatorOf(config, computer).restorePlan();
	if (plan.kind === "snapshot") {
		try {
			await provider.restoreSnapshot(computer, plan.handle);
			return awake(config, computer);
		} catch {}
	}
	const { accountId, botId } = parseComputerName(computer);
	const known = await inAccount(config, accountId, (sql) => computerMeta(sql, computer, "save_unreadable"));
	const generation = generationOf(plan);
	if (known && generation !== undefined)
		await checkWorkspace(config, accountId, generation, botId).catch((error: unknown) => {
			throw error instanceof UnreadableSave ? new Error(SAVE_UNREADABLE, { cause: error }) : error;
		});
	const attempt = await provisionUnfilled(config, computer, provider);
	await fill(config, computer, provider, plan, attempt);
	await awake(config, computer);
}

async function provisionUnfilled(config: BotComputersConfig, computer: string, provider: ComputerProvider) {
	const { accountId } = parseComputerName(computer);
	const attempt = crypto.randomUUID();
	await inAccount(config, accountId, (sql) => noteUnfilled(sql, accountId, computer, attempt));
	await provider.provision(computer);
	return attempt;
}

async function fill(
	config: BotComputersConfig,
	computer: string,
	provider: ComputerProvider,
	plan: RestorePlan,
	attempt: string,
): Promise<void> {
	const { accountId, botId } = parseComputerName(computer);
	const generation = generationOf(plan);
	if (generation !== undefined)
		try {
			await restoreWorkspace(config, provider, computer, accountId, generation, botId);
		} catch (error) {
			if (!(error instanceof UnreadableSave)) throw error;
			await inAccount(config, accountId, (sql) => setComputerMeta(sql, accountId, computer, "save_unreadable", "1"));
			await changed(config, computer);
			throw new Error(SAVE_UNREADABLE, { cause: error });
		}
	await inAccount(config, accountId, (sql) => noteFilled(sql, accountId, computer, attempt));
	const script = await inAccount(config, accountId, (sql) => computerMeta(sql, computer, "setup_script"));
	if (script && provider.runSetup) {
		const result = await provider.runSetup(computer, script);
		await inAccount(config, accountId, (sql) =>
			setComputerMeta(
				sql,
				accountId,
				computer,
				"setup_result",
				JSON.stringify({ code: result.code, output: result.output.slice(-4_000), at: clock(config) }),
			),
		);
	}
}

async function awake(config: BotComputersConfig, computer: string): Promise<void> {
	const { accountId } = parseComputerName(computer);
	await inAccount(config, accountId, async (sql) => {
		if (!(await noteRunning(sql, accountId, computer))) throw new Error("Another start of the computer took over.");
		await setComputerMeta(sql, accountId, computer, "stopped_reason", undefined);
		await setComputerMeta(sql, accountId, computer, "awake_since", String(clock(config)));
	});
	await changed(config, computer);
}

async function sleepComputer(config: BotComputersConfig, computer: string, reason: SleepReason): Promise<void> {
	const { accountId } = parseComputerName(computer);
	const provider = config.provider(computer);
	if (!provider.keepsMemory)
		try {
			await saveComputer(config, computer, `sleep:${reason}`);
		} catch (error) {
			console.error(`computer ${computer}: save before sleep`, error);
			if (await staysUnsaved(config, computer, reason)) return;
		}
	await provider.stop(computer);
	await settleBlock(config, computer);
	await inAccount(config, accountId, async (sql) => {
		await sql.query("DELETE FROM computer_holds WHERE computer = $1", [computer]);
		await setComputerMeta(sql, accountId, computer, "state", "stopped");
		await setComputerMeta(sql, accountId, computer, "stopped_reason", reason);
		await setComputerMeta(sql, accountId, computer, "awake_since", undefined);
	});
	await changed(config, computer);
	await tellLoss(config, computer);
}

async function reserveBlock(config: BotComputersConfig, computer: string): Promise<boolean> {
	if (!config.metered) return true;
	const { accountId } = parseComputerName(computer);
	return inAccount(config, accountId, async (sql) => {
		const reservation = await reserveFor(sql, accountId, "computer", 1);
		if (reservation === "insufficient") return false;
		await setComputerMeta(
			sql,
			accountId,
			computer,
			"block",
			JSON.stringify({ id: reservation.id, endsAt: clock(config) + BLOCK_MS }),
		);
		return true;
	});
}

async function settleBlock(config: BotComputersConfig, computer: string): Promise<void> {
	const { accountId } = parseComputerName(computer);
	await inAccount(config, accountId, async (sql) => {
		const block = await computerMeta(sql, computer, "block");
		if (!block) return;
		await settle(sql, accountId, (JSON.parse(block) as { id: string }).id, 1);
		await setComputerMeta(sql, accountId, computer, "block", undefined);
	});
}

async function keepAlive(config: BotComputersConfig, computer: string): Promise<void> {
	const provider = config.provider(computer);
	if (!provider.keepAlive) return;
	try {
		if (!(await provider.keepAlive(computer))) await sleepComputer(config, computer, "provider");
	} catch (error) {
		console.error(`computer ${computer}: keep-alive`, error);
	}
}

function coordinatorOf(config: BotComputersConfig, computer: string): SaveCoordinator {
	const { accountId, botId } = parseComputerName(computer);
	const provider = config.provider(computer);
	const upload = async (lease: Lease) => {
		await saveWorkspace(config, accountId, lease.generation, provider.exportWorkspace(computer), botId);
		try {
			await coordinator.recordSnapshot(await provider.snapshot(computer, lease.generation));
		} catch {}
	};
	const coordinator = new SaveCoordinator(config.database, accountId, computer, upload, () => clock(config));
	return coordinator;
}

async function changed(config: BotComputersConfig, computer: string): Promise<void> {
	const { accountId, botId } = parseComputerName(computer);
	await screensRecheck(config, computer);
	try {
		await appendAccountEvent(config.pool, accountId, {
			kind: "computer",
			state: await computerClientState(config, computer),
			...(botId ? { botId } : {}),
		});
	} catch (error) {
		console.error(`computer ${computer}: state event`, error);
	}
}

export const computerTopic = (computer: string) => `computer:${computer}`;

export async function screensRecheck(config: Pick<BotComputersConfig, "pool">, computer: string): Promise<void> {
	await publish(config.pool, { topic: computerTopic(computer) }).catch((error: unknown) =>
		console.error(`computer ${computer}: screens signal`, error),
	);
}

export async function revokeScreens(config: BotComputersConfig, computer: string, botId?: string): Promise<void> {
	const { accountId } = parseComputerName(computer);
	await inAccount(config, accountId, (sql) =>
		botId
			? sql.query("UPDATE computer_screens SET revoked = true WHERE computer = $1 AND bot_id = $2", [computer, botId])
			: sql.query("UPDATE computer_screens SET revoked = true WHERE computer = $1", [computer]),
	);
	await screensRecheck(config, computer);
}

type MaintenanceJob = {
	kind: MaintenanceKind;
	running: boolean;
	saved?: boolean;
	giveUpSaves?: boolean;
};

export async function startMaintenance(
	config: BotComputersConfig,
	computer: string,
	kind: MaintenanceKind,
	giveUpSaves = false,
): Promise<ClientComputerState> {
	const { accountId } = parseComputerName(computer);
	const started = await inAccount(config, accountId, async (sql) => {
		const running = (await computerState(sql, computer)) === "running";
		const job: MaintenanceJob = { kind, running, ...(giveUpSaves ? { giveUpSaves } : {}) };
		const { rowCount } = await sql.query(
			"INSERT INTO computer_meta (account_id, computer, key, value) VALUES ($1, $2, 'maintenance_job', $3) ON CONFLICT (computer, key) DO NOTHING",
			[accountId, computer, JSON.stringify(job)],
		);
		if (!rowCount) return false;
		await setComputerMeta(sql, accountId, computer, "state", "maintenance");
		return true;
	});
	if (started) {
		await armComputer(config, computer);
		await changed(config, computer);
	}
	return computerClientState(config, computer);
}

const beginJob = (config: BotComputersConfig, computer: string, stored: MaintenanceJob) => {
	const { accountId } = parseComputerName(computer);
	return inAccount(config, accountId, async (sql) => {
		const state = await computerState(sql, computer);
		const job: MaintenanceJob =
			state === "maintenance" ? stored : { ...stored, running: state === "running", saved: false };
		await setComputerMeta(sql, accountId, computer, "maintenance_job", JSON.stringify(job));
		await setComputerMeta(sql, accountId, computer, "state", "maintenance");
		return job;
	});
};

async function runJob(config: BotComputersConfig, computer: string, stored: MaintenanceJob) {
	const job = await beginJob(config, computer, stored);
	const { kind, running, saved } = job;
	const { accountId, botId } = parseComputerName(computer);
	const provider = config.provider(computer);
	const setMeta = (key: string, value: string | undefined) =>
		inAccount(config, accountId, (sql) => setComputerMeta(sql, accountId, computer, key, value));
	const markSaved = () => setMeta("maintenance_job", JSON.stringify({ ...job, saved: true } satisfies MaintenanceJob));
	let steps = Promise.resolve();
	let done = false;
	let attempt = "";
	try {
		if (
			kind === "reset" &&
			job.giveUpSaves &&
			(await inAccount(config, accountId, (sql) => computerMeta(sql, computer, "save_unreadable")))
		)
			try {
				if (!(await storesWorkspace(config, accountId, botId)))
					throw new Error("storage holds nothing of this computer, so none of its saves is given up");
				await coordinatorOf(config, computer).giveUpUnreadable((generation) =>
					checkWorkspace(config, accountId, generation, botId),
				);
			} catch (error) {
				await tellOwner(config, computer, NOT_RESET);
				throw error;
			}
		await runMaintenance(kind, {
			provider,
			id: computer,
			running: running && !saved,
			...(kind === "update" && !running && !saved && provider.resume
				? {
						wake: async () => {
							const woke = !(await isUnfilled(config, computer)) && (await provider.resume!(computer));
							if (!woke) await markSaved();
							return woke;
						},
					}
				: {}),
			save: async () => {
				await saveComputer(config, computer, `maintenance:${kind}`).catch(async (error: unknown) => {
					if (kind !== "stop" || (!provider.keepsMemory && (await staysUnsaved(config, computer, "stopped"))))
						throw error;
					console.error(`computer ${computer}: save before stop`, error);
				});
				await markSaved();
			},
			provision: async () => {
				attempt = await provisionUnfilled(config, computer, provider);
			},
			restore: async () =>
				fill(config, computer, provider, await coordinatorOf(config, computer).restorePlan(), attempt),
			progress: (step) => {
				steps = steps
					.then(() => setMeta("step", step))
					.then(() => changed(config, computer))
					.catch((error: unknown) => console.error(`computer ${computer}: job step`, error));
			},
		});
		done = true;
	} finally {
		await steps;
		const ended = async (sql: Sql) => {
			await setComputerMeta(sql, accountId, computer, "step", undefined);
			await setComputerMeta(sql, accountId, computer, "maintenance_job", undefined);
		};
		const up =
			running &&
			!(kind === "stop" && done) &&
			(await inAccount(config, accountId, async (sql) => {
				if (!(await noteRunning(sql, accountId, computer))) return false;
				await ended(sql);
				return true;
			}));
		if (kind !== "stop" && !up)
			await putAway(config, computer, provider).catch((error: unknown) =>
				console.error(`computer ${computer}: stop after job`, error),
			);
		if (!up) {
			await settleBlock(config, computer);
			await inAccount(config, accountId, async (sql) => {
				await ended(sql);
				await setComputerMeta(sql, accountId, computer, "state", "stopped");
				await sql.query("DELETE FROM computer_holds WHERE computer = $1", [computer]);
				await setComputerMeta(sql, accountId, computer, "awake_since", undefined);
				if (kind === "stop") await setComputerMeta(sql, accountId, computer, "stopped_reason", "stopped");
			});
		}
		if (kind === "stop" && !up) await revokeScreens(config, computer);
		if (up && kind !== "stop") await awake(config, computer);
		else await changed(config, computer);
		if (!up) await tellLoss(config, computer);
	}
}
