import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import {
	type AssistantMessage,
	type FauxResponseFactory,
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxToolCall,
	type ToolResultMessage,
} from "@knightcode/ai";
import {
	createRegistry,
	defineExtension,
	defineTool,
	type EntryRecord,
	InboxDoc,
	SessionFailed,
	ToolResultEntry,
	type Wake,
} from "@knightcode/durable";
import { obj } from "@knightcode/schema";
import { hostEntry } from "@heygofer/core/threads";
import type { Sql } from "@heygofer/ports";
import { asSystem, inAccount, openFanout, publish, topics, type Fanout } from "@heygofer/db";
import { createTestDatabase, type TestDatabase, testServerUrl } from "@heygofer/db/testing";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
	botsToRecover,
	createBotRunner,
	inputHooks,
	type InputHooks,
	nextAlarm,
	type BotRunner,
	type RunningBot,
	takeInputs,
	wakeBot,
	wakeRun,
} from "../src/runs/index.ts";
import { queueInput } from "../src/runs/wake.ts";
import { jobQueueTemplateVariant, migrateJobQueue, openJobAdder } from "../src/providers/jobs/graphile/index.ts";
import { armBotAlarm } from "../src/runs/alarm.ts";

const context = BACKGROUND_CONTEXT;
const ACCOUNT = "acct-runtime";

function botWorld() {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = createRegistry();
	return { faux, models, registry };
}

type World = ReturnType<typeof botWorld>;

interface Process {
	pool: pg.Pool;
	fanout: Fanout;
	runner: BotRunner;
	wakes: Wake[];
	kill(): Promise<void>;
}

describe.skipIf(!testServerUrl)("bot runtime", () => {
	let database: TestDatabase;
	const processes: Process[] = [];

	beforeAll(async () => {
		database = await createTestDatabase({
			variant: jobQueueTemplateVariant(),
			prepare: (url) => migrateJobQueue(url, "bots_app"),
		});
	}, 120_000);

	afterEach(async () => {
		for (const process of processes.splice(0)) await process.kill().catch(() => undefined);
	});

	afterAll(async () => {
		await database?.drop();
	});

	async function startProcess(
		world: World,
		options: {
			idleMs?: number;
			withInputs?: boolean;
			hooks?: InputHooks;
			opened?: () => Promise<unknown>;
			woken?: (wake: Wake) => Promise<unknown>;
		} = {},
	): Promise<Process> {
		const pool = new pg.Pool({ connectionString: database.runtimeUrl, max: 6 });
		const fanout = await openFanout({ connectionString: database.runtimeUrl });
		const wakes: Wake[] = [];
		const inputs = options.withInputs ? inputHooks(pool, fanout, options.hooks) : undefined;
		const runner = createBotRunner({
			pool,
			fanout,
			harnessOptions: () => ({ models: world.models, registry: world.registry }),
			onOpen: async (bot: RunningBot) => {
				await bot.harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
				await inputs?.onOpen(bot);
				await options.opened?.();
			},
			onClose: (bot) => inputs?.onClose(bot),
			onWake: async (_bot, wake) => {
				wakes.push(wake);
				await options.woken?.(wake);
			},
			idleMs: options.idleMs ?? 200,
			...(options.hooks ? { inputHooks: options.hooks } : {}),
		});
		const process: Process = {
			pool,
			fanout,
			runner,
			wakes,
			async kill() {
				await fanout.close().catch(() => undefined);
				await pool.end().catch(() => undefined);
			},
		};
		processes.push(process);
		return process;
	}

	const stored = async (pool: pg.Pool, id: string) =>
		(await inAccount(pool, ACCOUNT, (db) => db.query("SELECT 1 FROM bot_inputs WHERE id = $1", [id]))).rowCount;

	const endLease = async ({ pool }: Process, botId: string): Promise<void> => {
		const toRecover = async () => (await botsToRecover(pool)).map((bot) => bot.botId);
		expect(await toRecover()).not.toContain(botId);
		await pool.query("UPDATE leases SET expires_at = clock_timestamp() WHERE key = 'bot:' || $1", [botId]);
		expect(await toRecover()).toContain(botId);
	};

	const entriesOf = async (bot: RunningBot): Promise<EntryRecord[]> => {
		const root = await bot.harness.root(context);
		return [...(await root.entries({}, 1000, undefined, context)).items].reverse();
	};

	const failed = (harness: RunningBot["harness"]): boolean => {
		try {
			harness.wake();
			return false;
		} catch (error) {
			return error instanceof SessionFailed;
		}
	};

	it("runs a bot in one process at a time: a second process is told, not given the bot", async () => {
		const world = botWorld();
		world.faux.setResponses([fauxAssistantMessage([fauxText("hello from the one runner")])]);
		const first = await startProcess(world, { idleMs: 60_000 });
		const second = await startProcess(world, { idleMs: 60_000 });
		const told: string[] = [];
		second.fanout.subscribe("bot-work:solo", () => told.push("second"));
		first.fanout.subscribe("bot-work:solo", () => told.push("first"));

		const here = await first.runner.wake("solo", ACCOUNT, async (bot) => {
			const root = await bot.harness.root(context);
			const submission = await root.submit({ type: "input", content: "hi", requestId: "m1" }, context);
			await submission.wait(context);
			return (await entriesOf(bot)).length;
		});
		expect(here.where).toBe("here");
		const elsewhere = await second.runner.wake("solo", ACCOUNT);
		expect(elsewhere).toEqual({ where: "elsewhere" });
		await expect.poll(() => told.length).toBeGreaterThan(0);
		expect(first.runner.running()).toEqual(["solo"]);
		expect(second.runner.running()).toEqual([]);
	});

	it("delivers a message sent through another process to the bot's run, which takes it in", async () => {
		const world = botWorld();
		const asks: string[] = [];
		let release!: () => void;
		const holding = new Promise<void>((resolve) => (release = resolve));
		world.faux.setResponses([
			async (transcript) => {
				asks.push(JSON.stringify(transcript.messages.map((message) => message.role)));
				await holding;
				return fauxAssistantMessage([fauxText("thinking")]);
			},
			async (transcript) => {
				asks.push(JSON.stringify(transcript.messages.map((message) => message.role)));
				return fauxAssistantMessage([fauxText("both seen")]);
			},
		]);
		const running = await startProcess(world, { idleMs: 60_000, withInputs: true });
		const front = await startProcess(world, { idleMs: 60_000, withInputs: true });
		await wakeRun(running.pool, running.runner, ACCOUNT, "steered", { requestId: "m1", content: "first" });
		await expect.poll(() => asks.length, { timeout: 10_000 }).toBe(1);
		await wakeRun(front.pool, front.runner, ACCOUNT, "steered", { requestId: "m2", content: "and second" });
		await expect.poll(() => front.runner.running()).toEqual([]);
		await expect
			.poll(() => stored(front.pool, "m2"), {
				timeout: 10_000,
			})
			.toBe(0);
		release();
		await expect.poll(() => asks.length, { timeout: 10_000 }).toBe(2);
		const outcome = await running.runner.wake("steered", ACCOUNT, async (bot) => {
			await bot.harness.waitForIdle(context);
			return (await entriesOf(bot)).map((entry) => entry.kind);
		});
		const kinds = outcome.where === "here" ? outcome.result! : [];
		expect(kinds).toEqual(["knightcode.user", "knightcode.assistant", "knightcode.user", "knightcode.assistant"]);
		expect(JSON.parse(asks[1]!)).toEqual(["user", "assistant", "user"]);
		await wakeRun(running.pool, running.runner, ACCOUNT, "steered", { requestId: "m2", content: "and second" });
		await expect.poll(() => stored(running.pool, "m2"), { timeout: 10_000 }).toBe(0);
		const again = await running.runner.wake("steered", ACCOUNT, async (bot) => {
			await bot.harness.waitForIdle(context);
			return (await entriesOf(bot)).filter((entry) => entry.kind === "knightcode.user").length;
		});
		expect(again.where === "here" ? again.result : undefined).toBe(2);
	}, 30_000);

	it("accepts a stored message when the bot does not start, and gives it to the bot once a little later", async () => {
		const world = botWorld();
		world.faux.setResponses([fauxAssistantMessage([fauxText("seen")])]);
		const { pool, runner } = await startProcess(world, { idleMs: 60_000, withInputs: true });
		const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
		let failures = 1;
		const flaky: BotRunner = {
			...runner,
			wake: (botId, accountId, work) => {
				if (failures-- > 0) return Promise.reject(new Error("no start"));
				return runner.wake(botId, accountId, work);
			},
		};
		await wakeRun(pool, flaky, ACCOUNT, "late", { requestId: "late-1", content: "hello" });
		await expect.poll(() => logged.mock.calls.length).toBe(1);
		logged.mockRestore();
		const waiting = () => stored(pool, "late-1");
		await expect.poll(() => runner.running(), { timeout: 10_000 }).toEqual(["late"]);
		await expect.poll(waiting, { timeout: 10_000 }).toBe(0);
		const outcome = await runner.wake("late", ACCOUNT, async (bot) => {
			await bot.harness.waitForIdle(context);
			return (await entriesOf(bot)).map((entry) => entry.kind);
		});
		expect(outcome.where === "here" ? outcome.result : undefined).toEqual(["knightcode.user", "knightcode.assistant"]);
	}, 30_000);

	it("keeps a bot open until the end of its turn is worked through, so a message that waited is still taken", async () => {
		const world = botWorld();
		world.faux.setResponses([fauxAssistantMessage([fauxText("done")]), fauxAssistantMessage([fauxText("next")])]);
		let answered = false;
		let ending = false;
		let openAtTheEnd: readonly string[] = [];
		const { pool, runner } = await startProcess(world, {
			idleMs: 200,
			withInputs: true,
			hooks: { waits: async (_bot, input) => input.requestId === "end-2" && !answered },
			woken: async (wake) => {
				if (wake.active) ending = true;
				if (wake.active || !ending || answered) return;
				await new Promise((resolve) => setTimeout(resolve, 1_500));
				openAtTheEnd = runner.running();
				answered = true;
				await publish(pool, { topic: topics.botWork("ending") });
			},
		});
		await wakeRun(pool, runner, ACCOUNT, "ending", { requestId: "end-1", content: "first" });
		await expect.poll(() => ending, { timeout: 10_000 }).toBe(true);
		await inAccount(pool, ACCOUNT, (db) =>
			queueInput(db, ACCOUNT, "ending", { requestId: "end-2", content: "from another chat" }),
		);
		await expect.poll(() => stored(pool, "end-2"), { timeout: 10_000 }).toBe(0);
		expect(openAtTheEnd).toEqual(["ending"]);
		await expect.poll(() => runner.running(), { timeout: 10_000 }).toEqual([]);
	}, 30_000);

	it("keeps a bot open while it takes a stored input, however long that needs, and says nothing failed", async () => {
		const world = botWorld();
		world.faux.setResponses([fauxAssistantMessage([fauxText("late but there")])]);
		const { pool, runner } = await startProcess(world, {
			idleMs: 200,
			withInputs: true,
			hooks: { beforeSubmit: () => new Promise((resolve) => setTimeout(resolve, 1_500)) },
		});
		const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
		await runner.wake("recalling", ACCOUNT);
		await inAccount(pool, ACCOUNT, (db) => queueInput(db, ACCOUNT, "recalling", { requestId: "rc-1", content: "hi" }));
		await publish(pool, { topic: topics.botWork("recalling") });
		await expect.poll(() => stored(pool, "rc-1"), { timeout: 10_000 }).toBe(0);
		expect(logged.mock.calls).toEqual([]);
		logged.mockRestore();
		await expect.poll(() => runner.running(), { timeout: 10_000 }).toEqual([]);
	}, 30_000);

	it("works through the end of a turn before a shutdown closes the bot, and takes what waited", async () => {
		const world = botWorld();
		world.faux.setResponses([fauxAssistantMessage([fauxText("done")]), fauxAssistantMessage([fauxText("next")])]);
		let ran = false;
		let ending = false;
		let answered = false;
		const { pool, runner } = await startProcess(world, {
			idleMs: 60_000,
			withInputs: true,
			hooks: { waits: async (_bot, input) => input.requestId === "sd-2" && !answered },
			woken: async (wake) => {
				if (wake.active) ran = true;
				if (wake.active || !ran || answered) return;
				ending = true;
				await new Promise((resolve) => setTimeout(resolve, 1_500));
				answered = true;
				wakeBot(pool, runner, ACCOUNT, "shutting");
			},
		});
		await wakeRun(pool, runner, ACCOUNT, "shutting", { requestId: "sd-1", content: "first" });
		await expect.poll(() => ending, { timeout: 10_000 }).toBe(true);
		await inAccount(pool, ACCOUNT, (db) =>
			queueInput(db, ACCOUNT, "shutting", { requestId: "sd-2", content: "from another chat" }),
		);
		await runner.drain();
		expect(await stored(pool, "sd-2")).toBe(0);
		expect(runner.running()).toEqual([]);
	}, 30_000);

	it("stops only the run a Stop was meant for, when two passes over the stored inputs overlap", async () => {
		const world = botWorld();
		world.faux.setResponses([fauxAssistantMessage([fauxText("not stopped")])]);
		const { pool, runner } = await startProcess(world, { idleMs: 60_000 });
		const stops: string[] = [];
		const hooks = {
			stopped: async () => void (await new Promise((resolve) => setTimeout(resolve, 50)), stops.push("stop")),
		};
		await addBot(pool, "overlap");
		await inAccount(pool, ACCOUNT, (db) => queueInput(db, ACCOUNT, "overlap", { kind: "stop", requestId: "o-stop" }));
		await runner.wake("overlap", ACCOUNT, async (bot) => {
			const first = takeInputs(pool, bot, hooks);
			await inAccount(pool, ACCOUNT, (db) =>
				queueInput(db, ACCOUNT, "overlap", { requestId: "o-1", content: "go on" }),
			);
			await Promise.all([first, takeInputs(pool, bot, hooks)]);
			await bot.harness.waitForIdle(context);
			expect((await entriesOf(bot)).map((entry) => entry.kind)).toEqual(["knightcode.user", "knightcode.assistant"]);
		});
		expect(stops).toEqual(["stop"]);
	}, 30_000);

	const heldAnswer = (text: string) => {
		const gate = Promise.withResolvers<void>();
		const answer: FauxResponseFactory = async (_context, options) => {
			options?.signal?.addEventListener("abort", () => gate.resolve());
			await gate.promise;
			return fauxAssistantMessage([fauxText(text)]);
		};
		return { open: gate.resolve, answer };
	};
	const unreadOf = async (pool: pg.Pool, botId: string, stopId: string) =>
		inAccount(pool, ACCOUNT, async (db) => {
			const entry = await hostEntry(db as Sql, botId, `unread-${stopId}`);
			return entry?.kind === "event" ? entry.unread : undefined;
		});
	const addBot = (pool: pg.Pool, botId: string) =>
		asSystem(pool, "test", async (db) => {
			await db.query("INSERT INTO accounts (id, workspace_id, created_at) VALUES ($1, $1, 0) ON CONFLICT DO NOTHING", [
				ACCOUNT,
			]);
			await db.query("INSERT INTO bots (id, account_id, name, purpose, created_at) VALUES ($1, $2, 'Bot', '', 0)", [
				botId,
				ACCOUNT,
			]);
		});
	const typed = (requestId: string) => ({ requestId, content: `do ${requestId}`, typed: true as const });

	it("names what a Stop dropped also when the first try broke off after the stop", async () => {
		const world = botWorld();
		const first = heldAnswer("too late");
		world.faux.setResponses([first.answer]);
		const { pool, runner } = await startProcess(world, { idleMs: 60_000 });
		await addBot(pool, "broken-stop");
		const queue = (input: Parameters<typeof queueInput>[3]) =>
			inAccount(pool, ACCOUNT, (db) => queueInput(db, ACCOUNT, "broken-stop", input));
		const ran = await runner.wake("broken-stop", ACCOUNT, async (bot) => {
			await queue(typed("n-1"));
			await takeInputs(pool, bot);
			await queue({ ...typed("n-2"), whenBusy: "followUp" });
			await queue({ kind: "stop", requestId: "n-stop" });
			const broken = takeInputs(pool, bot, { stopped: () => Promise.reject(new Error("broke off")) });
			await expect(broken).rejects.toThrow("broke off");
			expect(await unreadOf(pool, "broken-stop", "n-stop")).toBeUndefined();
			await takeInputs(pool, bot);
			expect(await unreadOf(pool, "broken-stop", "n-stop")).toEqual(["n-2"]);
			expect(await stored(pool, "n-stop")).toBe(0);
			expect((await entriesOf(bot)).map((entry) => entry.kind)).toEqual(["knightcode.user"]);
		});
		expect(ran.where).toBe("here");
	}, 30_000);

	it("gives back every message that waited for a routine when a Stop is tried again after the routine ended", async () => {
		const world = botWorld();
		const [first, second] = [heldAnswer("too late"), heldAnswer("never asked")];
		world.faux.setResponses([first.answer, second.answer, second.answer]);
		const { pool, runner } = await startProcess(world, { idleMs: 60_000 });
		await addBot(pool, "held-stop");
		const queue = (input: Parameters<typeof queueInput>[3]) =>
			inAccount(pool, ACCOUNT, (db) => queueInput(db, ACCOUNT, "held-stop", input));
		let routine = true;
		const waits = async (_bot: unknown, input: { whenBusy?: string }) => routine && input.whenBusy === "followUp";
		const ran = await runner.wake("held-stop", ACCOUNT, async (bot) => {
			await queue(typed("h-0"));
			await takeInputs(pool, bot, { waits });
			for (const id of ["h-1", "h-2"]) await queue({ ...typed(id), whenBusy: "followUp" });
			await queue({ kind: "stop", requestId: "h-stop" });
			const broken = takeInputs(pool, bot, { waits, stopped: () => Promise.reject(new Error("broke off")) });
			await expect(broken).rejects.toThrow("broke off");
			routine = false;
			await takeInputs(pool, bot, { waits });
			expect(await unreadOf(pool, "held-stop", "h-stop")).toEqual(["h-1", "h-2"]);
			for (const id of ["h-1", "h-2", "h-stop"]) expect(await stored(pool, id)).toBe(0);
			expect((await entriesOf(bot)).map((entry) => entry.kind)).toEqual(["knightcode.user"]);
		});
		expect(ran.where).toBe("here");
	}, 30_000);

	it("starts no later message before one that waited for the turn that just ended", async () => {
		const world = botWorld();
		const first = heldAnswer("first answered");
		world.faux.setResponses([first.answer, fauxAssistantMessage([fauxText("rest answered")])]);
		const { pool, runner } = await startProcess(world, { idleMs: 60_000 });
		await addBot(pool, "in-order");
		const queue = (input: Parameters<typeof queueInput>[3]) =>
			inAccount(pool, ACCOUNT, (db) => queueInput(db, ACCOUNT, "in-order", input));
		const ran = await runner.wake("in-order", ACCOUNT, async (bot) => {
			let judged = 0;
			const waits = async (_bot: unknown, input: { requestId: string }) => {
				if (input.requestId !== "later-1" || judged++ > 0) return false;
				first.open();
				await bot.harness.waitForIdle(context);
				return true;
			};
			await queue(typed("later-0"));
			await takeInputs(pool, bot);
			await queue(typed("later-1"));
			await queue(typed("later-2"));
			expect(await takeInputs(pool, bot, { waits })).toBe(0);
			expect(await takeInputs(pool, bot, { waits })).toBe(2);
			await bot.harness.waitForIdle(context);
			return (await entriesOf(bot)).flatMap((entry) => {
				const sentAs = (entry.data as { sentAs?: string } | undefined)?.sentAs;
				return sentAs ? [sentAs] : [];
			});
		});
		expect(ran.where === "here" ? ran.result : undefined).toEqual(["later-0", "later-1", "later-2"]);
	}, 30_000);

	it("does not start a waiting run that was called off, also when an earlier Stop is tried again in the same pass", async () => {
		const world = botWorld();
		const first = heldAnswer("too late");
		world.faux.setResponses([first.answer]);
		const { pool, runner } = await startProcess(world, { idleMs: 60_000 });
		await addBot(pool, "called-off");
		const started: string[] = [];
		const beforeSubmit = async (_bot: unknown, input: { requestId: string }) => void started.push(input.requestId);
		const queue = (input: Parameters<typeof queueInput>[3]) =>
			inAccount(pool, ACCOUNT, (db) => queueInput(db, ACCOUNT, "called-off", input));
		const stopRun = async (_bot: unknown, run: string) => {
			await inAccount(pool, ACCOUNT, (db) => db.query("DELETE FROM bot_inputs WHERE id = $1", [run]));
			return true;
		};
		const ran = await runner.wake("called-off", ACCOUNT, async (bot) => {
			await queue(typed("c-0"));
			await takeInputs(pool, bot);
			await queue({ requestId: "c-run", content: "sweep", whenBusy: "idle" });
			await queue({ kind: "stop", requestId: "c-stop" });
			const broken = takeInputs(pool, bot, { stopRun, stopped: () => Promise.reject(new Error("broke off")) });
			await expect(broken).rejects.toThrow("broke off");
			await queue({ kind: "stop", requestId: "c-stop-run", run: "c-run" });
			await takeInputs(pool, bot, { stopRun, beforeSubmit });
			expect(started).toEqual([]);
		});
		expect(ran.where).toBe("here");
	}, 30_000);

	it("leaves what other bots sent for after the Stop, also when the Stop is tried again", async () => {
		const world = botWorld();
		const first = heldAnswer("too late");
		world.faux.setResponses([first.answer, fauxAssistantMessage([fauxText("read the note")])]);
		const { pool, runner } = await startProcess(world, { idleMs: 60_000 });
		await addBot(pool, "others-stop");
		const queue = (input: Parameters<typeof queueInput>[3]) =>
			inAccount(pool, ACCOUNT, (db) => queueInput(db, ACCOUNT, "others-stop", input));
		let routine = true;
		const waits = async (_bot: unknown, input: { whenBusy?: string }) => routine && input.whenBusy === "followUp";
		const ran = await runner.wake("others-stop", ACCOUNT, async (bot) => {
			await queue(typed("o-0"));
			await takeInputs(pool, bot, { waits });
			await queue({ requestId: "o-note", content: "from another bot", whenBusy: "followUp" });
			await queue({ ...typed("o-1"), whenBusy: "followUp" });
			await queue({ kind: "stop", requestId: "o-stop" });
			const broken = takeInputs(pool, bot, { waits, stopped: () => Promise.reject(new Error("broke off")) });
			await expect(broken).rejects.toThrow("broke off");
			routine = false;
			await queue({ kind: "stop", requestId: "o-stop-again" });
			await takeInputs(pool, bot, { waits });
			expect(await unreadOf(pool, "others-stop", "o-stop")).toEqual(["o-1"]);
			first.open();
			await expect
				.poll(async () => (await entriesOf(bot)).map((entry) => entry.kind), { timeout: 10_000 })
				.toEqual(["knightcode.user", "knightcode.user", "knightcode.assistant"]);
			await queue(typed("o-1"));
			expect(await stored(pool, "o-1")).toBe(0);
			await queue(typed("o-2"));
			expect(await stored(pool, "o-2")).toBe(1);
		});
		expect(ran.where).toBe("here");
	}, 30_000);

	it("names what came into the queue between two tries of a Stop", async () => {
		const world = botWorld();
		const first = heldAnswer("too late");
		world.faux.setResponses([first.answer]);
		const { pool, runner } = await startProcess(world, { idleMs: 60_000 });
		await addBot(pool, "filled-stop");
		const queue = (input: Parameters<typeof queueInput>[3]) =>
			inAccount(pool, ACCOUNT, (db) => queueInput(db, ACCOUNT, "filled-stop", input));
		const ran = await runner.wake("filled-stop", ACCOUNT, async (bot) => {
			await queue(typed("f-1"));
			await takeInputs(pool, bot);
			await queue({ ...typed("f-2"), whenBusy: "followUp" });
			await queue({ kind: "stop", requestId: "f-stop", queued: [] });
			await takeInputs(pool, bot);
			expect(await unreadOf(pool, "filled-stop", "f-stop")).toEqual(["f-2"]);
		});
		expect(ran.where).toBe("here");
	}, 30_000);

	it("leaves a Stop to the process that has the bot now", async () => {
		const world = botWorld();
		const first = heldAnswer("too late");
		world.faux.setResponses([first.answer]);
		const { pool, runner } = await startProcess(world, { idleMs: 60_000 });
		await addBot(pool, "lost-stop");
		const queue = (input: Parameters<typeof queueInput>[3]) =>
			inAccount(pool, ACCOUNT, (db) => queueInput(db, ACCOUNT, "lost-stop", input));
		const ran = await runner.wake("lost-stop", ACCOUNT, async (bot) => {
			await queue(typed("l-1"));
			await takeInputs(pool, bot);
			await queue({ ...typed("l-2"), whenBusy: "followUp" });
			await queue({ kind: "stop", requestId: "l-stop" });
			const lost = { ...bot, lease: { ...bot.lease, fence: bot.lease.fence + 1 } };
			await expect(takeInputs(pool, lost, { waits: async () => true })).rejects.toThrow(/lease/i);
			for (const id of ["l-2", "l-stop"]) expect(await stored(pool, id)).toBe(1);
			expect(await unreadOf(pool, "lost-stop", "l-stop")).toBeUndefined();
			const later = { ...bot, lease: { ...bot.lease } };
			const stopped = async () => void later.lease.fence++;
			await expect(takeInputs(pool, later, { waits: async () => true, stopped })).rejects.toThrow(/lease/i);
			for (const id of ["l-2", "l-stop"]) expect(await stored(pool, id)).toBe(1);
			expect(await unreadOf(pool, "lost-stop", "l-stop")).toBeUndefined();
			first.open();
			await bot.harness.waitForIdle(context);
		});
		expect(ran.where).toBe("here");
	}, 30_000);

	it("does not name a message the bot took up just before the stop reached it", async () => {
		const world = botWorld();
		const [first, second] = [heldAnswer("done"), heldAnswer("too late")];
		world.faux.setResponses([first.answer, second.answer]);
		const { pool, runner } = await startProcess(world, { idleMs: 60_000 });
		await addBot(pool, "late-stop");
		const queue = (input: Parameters<typeof queueInput>[3]) =>
			inAccount(pool, ACCOUNT, (db) => queueInput(db, ACCOUNT, "late-stop", input));
		const ran = await runner.wake("late-stop", ACCOUNT, async (bot) => {
			await queue(typed("p-1"));
			await takeInputs(pool, bot);
			await queue({ ...typed("p-2"), whenBusy: "followUp" });
			await takeInputs(pool, bot);
			const read = bot.harness.snapshot.bind(bot.harness) as (...args: unknown[]) => Promise<unknown>;
			const reading = vi.spyOn(bot.harness, "snapshot").mockImplementation((async (...args: unknown[]) => {
				const queued = await read(...args);
				if (args[0] === InboxDoc) {
					first.open();
					await expect.poll(async () => (await entriesOf(bot)).length, { timeout: 10_000 }).toBe(3);
				}
				return queued;
			}) as never);
			await queue({ kind: "stop", requestId: "p-stop" });
			await takeInputs(pool, bot);
			reading.mockRestore();
			expect(await unreadOf(pool, "late-stop", "p-stop")).toBeUndefined();
			expect((await entriesOf(bot)).map((entry) => entry.kind)).toEqual([
				"knightcode.user",
				"knightcode.assistant",
				"knightcode.user",
			]);
		});
		expect(ran.where).toBe("here");
	}, 30_000);

	it("closes a bot whose database did not answer in time, and its run goes on when the owner writes again", async () => {
		const world = botWorld();
		const first = heldAnswer("lost on the way");
		world.faux.setResponses([
			first.answer,
			fauxAssistantMessage([fauxText("answered again")]),
			fauxAssistantMessage([fauxText("and the second")]),
		]);
		const { pool, runner } = await startProcess(world, { idleMs: 60_000, withInputs: true });
		const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
		try {
			await wakeRun(pool, runner, ACCOUNT, "cut-off", { requestId: "c-1", content: "first" });
			await expect.poll(() => world.faux.state.callCount, { timeout: 10_000 }).toBe(1);
			await expect.poll(() => stored(pool, "c-1"), { timeout: 10_000 }).toBe(0);
			const { harness } = runner.held("cut-off")!;
			pool.options.connectionTimeoutMillis = 200;
			const busy = await Promise.all(Array.from({ length: pool.options.max }, () => pool.connect()));
			first.open();
			await expect.poll(() => failed(harness), { timeout: 10_000 }).toBe(true);
			for (const client of busy) client.release();
			pool.options.connectionTimeoutMillis = 0;
			await expect.poll(() => runner.running(), { timeout: 10_000 }).toEqual([]);
			await wakeRun(pool, runner, ACCOUNT, "cut-off", { requestId: "c-2", content: "second" });
			await expect.poll(() => stored(pool, "c-2"), { timeout: 10_000 }).toBe(0);
			await expect.poll(() => world.faux.state.callCount, { timeout: 10_000 }).toBe(3);
			expect(logged.mock.calls.flat().filter((one) => String(one).startsWith("bot cut-off"))).toEqual([
				"bot cut-off: its storage failed, so it closes",
			]);
		} finally {
			logged.mockRestore();
		}
	}, 30_000);

	it("asks nothing of a bot that closed while work ran on it", async () => {
		const { runner } = await startProcess(botWorld(), { idleMs: 50 });
		const asked = await runner.wake("left", ACCOUNT, async (bot) => {
			(bot as RunningBot & { close(): void }).close();
			await expect.poll(() => runner.running(), { timeout: 10_000 }).toEqual([]);
			return vi.spyOn(bot.harness, "wake");
		});
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(asked.where === "here" ? asked.result!.mock.calls : undefined).toEqual([]);
	}, 30_000);

	it.each([
		["while it goes out", "look"],
		["once it is out", "send_email"],
	] as const)(
		"never sends an outward action again when the database stops answering %s",
		async (_when, endsFirst) => {
			const world = botWorld();
			const botId = `cut-off-${endsFirst}`;
			const began: string[] = [];
			const ended = { send_email: Promise.withResolvers<void>(), look: Promise.withResolvers<void>() };
			const held = (name: keyof typeof ended, replay: "safe" | "unsafe") =>
				defineTool({
					name,
					description: name,
					parameters: obj({}),
					replay,
					execute: async () => {
						began.push(name);
						await ended[name].promise;
						return { output: [{ type: "text" as const, text: "done" }] };
					},
				});
			world.registry.install(
				defineExtension({ name: "mail", tools: [held("send_email", "unsafe"), held("look", "safe")] }),
			);
			world.faux.setResponses([
				fauxAssistantMessage([fauxToolCall("send_email", {}, { id: "c1" }), fauxToolCall("look", {}, { id: "c2" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage([fauxText("I could not tell whether the email went out")]),
			]);
			const { pool, runner } = await startProcess(world, { idleMs: 60_000, withInputs: true });
			const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
			try {
				await wakeRun(pool, runner, ACCOUNT, botId, { requestId: botId, content: "email the report" });
				await expect.poll(() => began.toSorted(), { timeout: 10_000 }).toEqual(["look", "send_email"]);
				const { harness } = runner.held(botId)!;
				pool.options.connectionTimeoutMillis = 200;
				const busy = await Promise.all(Array.from({ length: pool.options.max }, () => pool.connect()));
				ended[endsFirst].resolve();
				await expect.poll(() => failed(harness), { timeout: 10_000 }).toBe(true);
				for (const client of busy) client.release();
				pool.options.connectionTimeoutMillis = 0;
				await new Promise((resolve) => setTimeout(resolve, 1_000));
				expect(runner.running()).toEqual([botId]);
				ended.send_email.resolve();
				ended.look.resolve();
				await expect.poll(() => runner.running(), { timeout: 10_000 }).toEqual([]);
				const after = await runner.wake(botId, ACCOUNT, async (bot) => {
					await bot.harness.waitForIdle(context);
					return (await entriesOf(bot))
						.filter((entry) => ToolResultEntry.is(entry))
						.map((entry) => entry.model![0] as ToolResultMessage);
				});
				expect(began.filter((name) => name === "send_email")).toHaveLength(1);
				const results = after.where === "here" ? after.result! : [];
				expect(JSON.stringify(results.find((one) => one.toolCallId === "c1"))).toContain("interrupted");
			} finally {
				logged.mockRestore();
			}
		},
		30_000,
	);

	it("opens a bot whose first stored input is a Stop that waits for work of the bot that wakes it", async () => {
		const world = botWorld();
		world.faux.setResponses([fauxAssistantMessage([fauxText("after the stop")])]);
		const { pool, runner } = await startProcess(world, {
			idleMs: 60_000,
			withInputs: true,
			hooks: {
				stopped: () => wakeRun(pool, runner, ACCOUNT, "itself", { requestId: "i-1", content: "found something" }),
			},
		});
		await inAccount(pool, ACCOUNT, (db) => queueInput(db, ACCOUNT, "itself", { kind: "stop", requestId: "i-stop" }));
		expect((await runner.wake("itself", ACCOUNT)).where).toBe("here");
		await expect.poll(() => stored(pool, "i-1"), { timeout: 5_000 }).toBe(0);
	}, 30_000);

	it("opens no bot once its process is shutting down, also when the wake waited for it to close", async () => {
		const { runner } = await startProcess(botWorld(), { idleMs: 60_000 });
		await runner.wake("closing", ACCOUNT);
		(runner.held("closing") as RunningBot & { close(): void }).close();
		const late = runner.wake("closing", ACCOUNT);
		await Promise.resolve();
		await runner.drain();
		expect(await late).toEqual({ where: "elsewhere" });
		expect(runner.running()).toEqual([]);
	}, 30_000);

	it("tries a bot again when it is open but could not take its stored inputs", async () => {
		const world = botWorld();
		world.faux.setResponses([fauxAssistantMessage([fauxText("seen")])]);
		const { pool, runner } = await startProcess(world, { idleMs: 60_000 });
		const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
		let failures = 1;
		const flaky: BotRunner = {
			...runner,
			inputHooks: {
				beforeSubmit: async () => {
					if (failures-- > 0) throw new Error("no database");
				},
			},
		};
		await wakeRun(pool, flaky, ACCOUNT, "stuck", { requestId: "s-1", content: "hello" });
		await expect.poll(() => logged.mock.calls.length, { timeout: 5_000 }).toBe(1);
		await expect.poll(() => stored(pool, "s-1"), { timeout: 10_000 }).toBe(0);
		logged.mockRestore();
		expect(failures).toBe(-1);
	}, 30_000);

	it("tries again to take the inputs another process announced", async () => {
		const world = botWorld();
		world.faux.setResponses([fauxAssistantMessage([fauxText("seen")])]);
		let failures = 0;
		const { pool, runner } = await startProcess(world, {
			idleMs: 60_000,
			withInputs: true,
			hooks: {
				beforeSubmit: async () => {
					if (failures++ === 0) throw new Error("no database");
				},
			},
		});
		await runner.wake("announced", ACCOUNT);
		const elsewhere = await startProcess(world);
		const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
		try {
			await wakeRun(elsewhere.pool, elsewhere.runner, ACCOUNT, "announced", { requestId: "a-1", content: "hello" });
			await expect.poll(() => stored(pool, "a-1"), { timeout: 10_000 }).toBe(0);
		} finally {
			logged.mockRestore();
		}
		expect(failures).toBe(2);
	}, 30_000);

	it("says that a Retry did not run when other work came first, and takes what was stored after it", async () => {
		const world = botWorld();
		let release!: () => void;
		const holding = new Promise<void>((resolve) => (release = resolve));
		world.faux.setResponses([
			async () => (await holding, fauxAssistantMessage([fauxText("done")])),
			fauxAssistantMessage([fauxText("that too")]),
		]);
		const { pool, runner } = await startProcess(world, { idleMs: 60_000 });
		await asSystem(pool, "test", async (db) => {
			await db.query("INSERT INTO accounts (id, workspace_id, created_at) VALUES ($1, $1, 0) ON CONFLICT DO NOTHING", [
				ACCOUNT,
			]);
			await db.query(
				"INSERT INTO bots (id, account_id, name, purpose, created_at) VALUES ('retried', $1, 'Bot', '', 0), ('beside-retried', $1, 'Bot', '', 0)",
				[ACCOUNT],
			);
			await db.query(
				"INSERT INTO run_inputs (request_id, account_id, bot_id, at) VALUES ('retry:failed-1', $1, 'beside-retried', 0)",
				[ACCOUNT],
			);
		});
		await wakeRun(pool, runner, ACCOUNT, "retried", { requestId: "r-1", content: "a routine's run" });
		await expect.poll(() => stored(pool, "r-1"), { timeout: 10_000 }).toBe(0);
		await wakeRun(pool, runner, ACCOUNT, "retried", { kind: "retry", requestId: "retry:failed-1" });
		await wakeRun(pool, runner, ACCOUNT, "retried", { requestId: "r-2", content: "and this" });
		await expect.poll(() => stored(pool, "r-2"), { timeout: 10_000 }).toBe(0);
		release();
		await expect
			.poll(() => inAccount(pool, ACCOUNT, (db) => hostEntry(db as Sql, "retried", "dropped-retry:failed-1")))
			.toMatchObject({ text: expect.stringContaining("did not run") });
		const kept = await inAccount(pool, ACCOUNT, (db) =>
			db.query("SELECT bot_id FROM run_inputs WHERE request_id = 'retry:failed-1'"),
		);
		expect(kept.rows).toEqual([{ bot_id: "beside-retried" }]);
	}, 30_000);

	it("recovers a bot whose stored input was not taken for a minute, not a paused one, and one after ten only when a server has just started", async () => {
		const { pool } = await startProcess(botWorld());
		await asSystem(pool, "test", async (db) => {
			await db.query("INSERT INTO accounts (id, workspace_id, created_at) VALUES ($1, $1, 0) ON CONFLICT DO NOTHING", [
				ACCOUNT,
			]);
			await db.query(
				`INSERT INTO account_docs (account_id, key, value)
				 VALUES ($1, 'sidebar', '{"bots":{"waits-3":{"paused":true},"waits-4":{"paused":true}}}')`,
				[ACCOUNT],
			);
		});
		await inAccount(pool, ACCOUNT, (db) =>
			db.query(
				`INSERT INTO bot_inputs (id, account_id, bot_id, input, created_at)
				 SELECT 'w-' || minutes, $1, 'waits-' || minutes, CASE minutes WHEN 4 THEN '{"kind":"stop"}' ELSE $2 END,
				 now() - minutes * interval '1 minute' FROM unnest(ARRAY[0, 2, 3, 4, 20]) minutes`,
				[ACCOUNT, JSON.stringify({ content: '"kind":"stop" \0', recall: "\u{1f600}".slice(0, 1) })],
			),
		);
		const waiting = async (heldForMs?: number) =>
			(await botsToRecover(pool, heldForMs))
				.map((bot) => bot.botId)
				.filter((id) => id.startsWith("waits-"))
				.sort();
		const found = [await waiting(), await waiting(24 * 60 * 60_000)];
		await inAccount(pool, ACCOUNT, (db) => db.query("DELETE FROM bot_inputs WHERE bot_id LIKE 'waits-%'"));
		expect(found).toEqual([
			["waits-2", "waits-4"],
			["waits-2", "waits-20", "waits-4"],
		]);
	});

	it("does not open a bot of a deleted account, and leaves nothing behind for it", async () => {
		const { pool, runner } = await startProcess(botWorld());
		await asSystem(pool, "test", (db) =>
			db.query("INSERT INTO deleted_accounts (account_id, deleted_at) VALUES ('acct-gone', 1)"),
		);
		const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
		await expect(runner.wake("gone", "acct-gone")).rejects.toThrow("its account was deleted");
		logged.mockRestore();
		const left = await asSystem(pool, "test", (db) =>
			db.query("SELECT 1 FROM durable_storages WHERE storage_key = 'bot:gone'"),
		);
		expect(left.rowCount).toBe(0);
	});

	it("resumes a model retry's backoff in the process holding the bot when the alarm fires in another", async () => {
		const world = botWorld();
		let retried = false;
		world.faux.setResponses([
			fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 The model is overloaded" }),
			async () => {
				retried = true;
				return fauxAssistantMessage([fauxText("answered after the retry")]);
			},
		]);
		const holder = await startProcess(world, { idleMs: 60_000, withInputs: true });
		const alarm = await startProcess(world, { idleMs: 60_000, withInputs: true });
		await wakeRun(holder.pool, holder.runner, ACCOUNT, "retrying", { requestId: "r1", content: "hello" });
		await expect.poll(() => holder.wakes.at(-1)?.at, { timeout: 10_000 }).toBeGreaterThan(0);
		const until = holder.wakes.at(-1)!.at!;
		await expect.poll(() => Date.now() >= until, { timeout: 10_000 }).toBe(true);
		expect(await alarm.runner.wake("retrying", ACCOUNT, async (bot) => bot.harness.resume())).toEqual({
			where: "elsewhere",
		});
		await expect.poll(() => retried, { timeout: 10_000 }).toBe(true);
	}, 30_000);

	it("resumes a model retry's backoff in another process after the holder closed the sleeping bot", async () => {
		const world = botWorld();
		let retried = false;
		world.faux.setResponses([
			fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 The model is overloaded" }),
			async () => {
				retried = true;
				return fauxAssistantMessage([fauxText("answered after the retry")]);
			},
		]);
		const holder = await startProcess(world, { idleMs: 200, withInputs: true });
		const alarm = await startProcess(world, { idleMs: 60_000, withInputs: true });
		await wakeRun(holder.pool, holder.runner, ACCOUNT, "closing", { requestId: "c1", content: "hello" });
		await expect.poll(() => holder.wakes.at(-1)?.at, { timeout: 10_000 }).toBeGreaterThan(0);
		await expect.poll(() => holder.runner.running(), { timeout: 10_000 }).toEqual([]);
		const until = holder.wakes.at(-1)!.at!;
		await expect.poll(() => Date.now() >= until, { timeout: 10_000 }).toBe(true);
		const fired = await alarm.runner.wake("closing", ACCOUNT, async (bot) => bot.harness.resume());
		expect(fired.where).toBe("here");
		await expect.poll(() => retried, { timeout: 10_000 }).toBe(true);
	}, 30_000);

	it("resumes the run in another process when the one running it dies mid-step", async () => {
		const world = botWorld();
		let reached!: () => void;
		const asked = new Promise<void>((resolve) => (reached = resolve));
		world.faux.setResponses([
			(_context, options) =>
				new Promise<AssistantMessage>((_resolve, reject) => {
					reached();
					options?.signal?.addEventListener("abort", () => reject(options.signal!.reason), { once: true });
				}),
			fauxAssistantMessage([fauxText("answered after the restart")]),
		]);
		const doomed = await startProcess(world, { idleMs: 60_000 });
		await doomed.runner.wake("phoenix", ACCOUNT, async (bot) => {
			const root = await bot.harness.root(context);
			await root.submit({ type: "input", content: "please answer", requestId: "m1" }, context);
		});
		await asked;
		await doomed.kill();

		const survivor = await startProcess(world, { idleMs: 60_000 });
		await endLease(survivor, "phoenix");
		const outcome = await survivor.runner.wake("phoenix", ACCOUNT, async (bot) => {
			await bot.harness.waitForIdle(context);
			return (await entriesOf(bot)).map((entry) => entry.model?.[0]).filter(Boolean);
		});
		expect(outcome.where).toBe("here");
		const texts = (outcome.where === "here" ? outcome.result! : []).map((message) =>
			message!.role === "assistant"
				? message!.content.map((part) => (part.type === "text" ? part.text : "")).join("")
				: message!.role,
		);
		expect(texts).toContain("answered after the restart");
	}, 30_000);

	it("gives a tool its bot while the bot is still opening, so the tool finds the run's limits", async () => {
		const world = botWorld();
		const seen: boolean[] = [];
		let holds = (): boolean => false;
		const ran = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const look = defineTool({
			name: "look",
			description: "Look",
			parameters: obj({}),
			replay: "safe",
			execute: async () => {
				seen.push(holds());
				ran[seen.length - 1]!.resolve();
				return seen.length === 1 ? new Promise<never>(() => undefined) : { output: [{ type: "text", text: "seen" }] };
			},
		});
		world.registry.install(defineExtension({ name: "looks", tools: [look] }));
		world.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("look", {}, { id: "c1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("looked")]),
		]);
		const doomed = await startProcess(world, { idleMs: 60_000 });
		holds = () => doomed.runner.held("opening") !== undefined;
		await doomed.runner.wake("opening", ACCOUNT, async (bot) => {
			const root = await bot.harness.root(context);
			await root.submit({ type: "input", content: "look", requestId: "m1" }, context);
		});
		await ran[0]!.promise;
		await doomed.kill();

		const survivor = await startProcess(world, {
			idleMs: 60_000,
			withInputs: true,
			opened: () => ran[1]!.promise,
		});
		holds = () => survivor.runner.held("opening") !== undefined;
		await endLease(survivor, "opening");
		await survivor.runner.wake("opening", ACCOUNT, (bot) => bot.harness.waitForIdle(context));
		expect(seen).toEqual([true, true]);
	}, 30_000);

	it("never sends an outward action again when its outcome is unknown after a crash", async () => {
		const world = botWorld();
		const sends: string[] = [];
		let sending!: () => void;
		const midSend = new Promise<void>((resolve) => (sending = resolve));
		const sendEmail = defineTool({
			name: "send_email",
			description: "Send an email",
			parameters: obj({}),
			replay: "unsafe",
			execute: async () => {
				sends.push("sent");
				sending();
				return new Promise<never>(() => undefined);
			},
		});
		world.registry.install(defineExtension({ name: "mail", tools: [sendEmail] }));
		world.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("send_email", {}, { id: "c1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("I could not tell whether the email went out")]),
		]);
		const doomed = await startProcess(world, { idleMs: 60_000 });
		await doomed.runner.wake("mailer", ACCOUNT, async (bot) => {
			const root = await bot.harness.root(context);
			await root.submit({ type: "input", content: "email the report", requestId: "m1" }, context);
		});
		await midSend;
		await doomed.kill();

		const survivor = await startProcess(world, { idleMs: 60_000 });
		await endLease(survivor, "mailer");
		const outcome = await survivor.runner.wake("mailer", ACCOUNT, async (bot) => {
			await bot.harness.waitForIdle(context);
			return (await entriesOf(bot))
				.filter((entry) => ToolResultEntry.is(entry))
				.map((entry) => entry.model![0] as ToolResultMessage);
		});
		expect(sends).toEqual(["sent"]);
		const results = outcome.where === "here" ? outcome.result! : [];
		expect(results).toHaveLength(1);
		expect(results[0]!.isError).toBe(true);
		expect(JSON.stringify(results[0])).toContain("interrupted");
	}, 30_000);

	it("closes an idle bot and releases its lease, so another process may take it", async () => {
		const world = botWorld();
		world.faux.setResponses([fauxAssistantMessage([fauxText("done")])]);
		const first = await startProcess(world, { idleMs: 100 });
		await first.runner.wake("napper", ACCOUNT, async (bot) => {
			const root = await bot.harness.root(context);
			await (await root.submit({ type: "input", content: "hi", requestId: "m1" }, context)).wait(context);
		});
		await expect.poll(() => first.runner.running(), { timeout: 5_000 }).toEqual([]);
		const second = await startProcess(world, { idleMs: 60_000 });
		expect((await second.runner.wake("napper", ACCOUNT)).where).toBe("here");
	});

	it("keeps a bot open while work through wake runs longer than its idle time", async () => {
		const world = botWorld();
		const first = await startProcess(world, { idleMs: 50 });
		const outcome = await first.runner.wake("slowpoke", ACCOUNT, async (bot) => {
			await new Promise((resolve) => setTimeout(resolve, 300));
			return (await bot.harness.root(context)).id;
		});
		expect(outcome.where).toBe("here");
		await expect.poll(() => first.runner.running(), { timeout: 5_000 }).toEqual([]);
	});

	it("drains: a stopping process closes its bots and hands their leases back", async () => {
		const world = botWorld();
		const first = await startProcess(world, { idleMs: 60_000 });
		await first.runner.wake("drained", ACCOUNT);
		expect(first.runner.running()).toEqual(["drained"]);
		await first.runner.drain();
		expect(first.runner.running()).toEqual([]);
		expect((await first.runner.wake("drained", ACCOUNT)).where).toBe("elsewhere");
		const second = await startProcess(world, { idleMs: 60_000 });
		expect((await second.runner.wake("drained", ACCOUNT)).where).toBe("here");
	});

	it("keeps one alarm job per bot, at the earliest time, and removes it when nothing is due", async () => {
		const jobs = await openJobAdder(database.runtimeUrl);
		const owner = new pg.Client({ connectionString: database.ownerUrl });
		await owner.connect();
		try {
			const bot = { botId: "alarmed", accountId: ACCOUNT };
			const now = Date.now();
			await armBotAlarm(jobs, bot, { active: false, at: now + 60 * 60_000 }, [], now);
			await armBotAlarm(jobs, bot, { active: false, at: now + 30 * 60_000 }, [], now);
			await armBotAlarm(jobs, bot, { active: false, at: now + 45 * 60_000 }, [now + 20 * 60_000], now);
			const pending = await owner.query<{ run_at: Date; max_attempts: number }>(
				"SELECT run_at, max_attempts FROM graphile_worker._private_jobs WHERE key = 'bot-alarm:alarmed'",
			);
			expect(pending.rows).toMatchObject([{ max_attempts: 32_767 }]);
			expect(Math.abs(pending.rows[0]!.run_at.getTime() - (now + 20 * 60_000))).toBeLessThan(1_000);
			await armBotAlarm(jobs, bot, { active: false }, [], now);
			expect(
				(await owner.query("SELECT 1 FROM graphile_worker._private_jobs WHERE key = 'bot-alarm:alarmed'")).rowCount,
			).toBe(0);
		} finally {
			await owner.end();
			await jobs.close();
		}
		expect(nextAlarm({ active: true }, [], 1_000, 60_000)).toBe(61_000);
		expect(nextAlarm({ active: false }, [], 1_000)).toBeUndefined();
	});
});
