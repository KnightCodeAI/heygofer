import { scopedDatabase } from "@heygofer/db";
import { createTestDatabase, type TestDatabase, testServerUrl } from "@heygofer/db/testing";
import { setMeta } from "@heygofer/core/bots";
import { hostEntry } from "@heygofer/core/threads";
import type { Database, Sql } from "@heygofer/ports";
import type { Harness, ToolRegistration } from "@knightcode/durable";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	ALONGSIDE,
	callingRoutine,
	claimBeside,
	inItsConversation,
	keepBeside,
	keepLimits,
	limitsAdmitted,
	lockSettling,
	notFound,
	ROUTINE_INPUT,
	runGrant,
	runningBeside,
	runStates,
} from "../src/bots/lane.ts";
import type { RunningBot } from "../src/runs/index.ts";
import { type AlongsideConfig, resumeAlongside, startAlongside } from "../src/bots/alongside.ts";
import { routinesCalledOff } from "../src/bots/routines.ts";
import { noteAppRead, noteAppWrite, RoutineStore, setRunVerdict, takeRunVerdict } from "@heygofer/core/routines";

const ACCOUNT = "acct-lanes";
const CHAT = 1;
const BESIDE = 5;
const startedBy: Record<number, number> = { 2: CHAT, 3: 2, 6: BESIDE, 7: 6 };

const harness = {
	commit: async (read: (tx: unknown) => unknown) =>
		read({
			conversation: async (id: number) => ({
				id,
				owner: startedBy[id] && { conversationId: startedBy[id], taskId: 0 },
			}),
			submissionByRequest: async (_conversation: number, requestId: string) =>
				requestId.includes("unrecorded") ? { id: 9 } : undefined,
		}),
	root: async () => ({ id: CHAT }),
	createConversation: async () => ({ id: BESIDE }),
	submission: async (id: string) => ({ status: async () => ({ status: "placed", entry: `e${id}` }) }),
} as unknown as Harness;

describe.skipIf(!testServerUrl)("which run a tool call belongs to", () => {
	let testDatabase: TestDatabase;
	let pool: pg.Pool;
	let database: Database;

	beforeAll(async () => {
		testDatabase = await createTestDatabase();
		const owner = new pg.Client({ connectionString: testDatabase.ownerUrl });
		await owner.connect();
		await owner.query("INSERT INTO accounts (id, workspace_id, created_at) VALUES ($1, $1, 0)", [ACCOUNT]);
		for (const id of [
			"lanes",
			"claims",
			"handed",
			"unsaid",
			"taken",
			"late",
			"other",
			"twice",
			"again",
			"clash",
			"turned",
			"ending",
		])
			await owner.query("INSERT INTO bots (id, account_id, name, purpose, created_at) VALUES ($1, $2, $1, '', 0)", [
				id,
				ACCOUNT,
			]);
		await owner.end();
		pool = new pg.Pool({ connectionString: testDatabase.runtimeUrl, max: 4 });
		database = scopedDatabase(pool);
	}, 120_000);

	afterAll(async () => {
		await pool?.end();
		await testDatabase?.drop();
	});

	const grantAt = async (conversationId: number, botId = "lanes") => {
		let found: Awaited<ReturnType<typeof runGrant>>;
		const tool = inItsConversation({
			execute: async () => {
				found = await runGrant(database, harness, ACCOUNT, botId);
				return { output: [] };
			},
		} as unknown as ToolRegistration);
		await tool.execute({}, { conversationId } as never, {} as never);
		return found;
	};
	const beside = (record: object) =>
		database.account(ACCOUNT, async (sql) => {
			await sql.query("DELETE FROM bot_meta WHERE bot_id = 'lanes' AND key = $1", [ALONGSIDE]);
			const run = { requestId: "run-1", routineId: "r1", name: "Fares", conversationId: String(BESIDE), ...record };
			await claimBeside(sql, ACCOUNT, "lanes", run);
		});
	const grant = { actions: ["send_email"], targets: ["dana@example.com"], limits: {} };

	it("counts a helper, and a helper's helper, to the run that started it", async () => {
		await beside({ grant: { ...grant, tellOnly: true }, startedAt: 40 });
		for (const id of [BESIDE, 6, 7]) expect(await grantAt(id)).toEqual({ grant, since: 40, tellOnly: true });
		for (const id of [CHAT, 2, 3]) expect(await grantAt(id)).toBeUndefined();
	});

	it("takes the grant kept with the run when its record has none, and allows nothing when neither has one", async () => {
		await beside({ startedAt: 40 });
		expect(await grantAt(6)).toEqual({
			grant: { actions: [], targets: [], limits: {} },
			since: 40,
			tellOnly: true,
			unsure: true,
		});
		await database.account(ACCOUNT, (sql) =>
			sql.query(
				"INSERT INTO run_inputs (request_id, account_id, bot_id, submission_id, grant_json, at) VALUES ('run-1', $1, 'lanes', NULL, $2, 40)",
				[ACCOUNT, JSON.stringify(grant)],
			),
		);
		expect(await grantAt(6)).toEqual({ grant, since: 40 });
	});

	it("asks before everything once a routine that only tells was handed into the owner's work", async () => {
		const place = (requestId: string, submission: string, kept: object | null) =>
			database.account(ACCOUNT, (sql) =>
				sql.query(
					"INSERT INTO run_inputs (request_id, account_id, bot_id, submission_id, grant_json, at) VALUES ($1, $2, 'handed', $3, $4, $5)",
					[requestId, ACCOUNT, submission, kept && JSON.stringify(kept), 40 + Number(submission)],
				),
			);
		await place("owner", "1", null);
		expect(await grantAt(CHAT, "handed")).toBeUndefined();
		await place("fares", "2", { ...grant, tellOnly: true });
		expect(await grantAt(CHAT, "handed")).toEqual({
			grant: { actions: [], targets: [], limits: {} },
			since: 42,
			tellOnly: true,
		});
		await database.account(ACCOUNT, (sql) => sql.query("DELETE FROM run_inputs WHERE request_id = 'owner'"));
		expect(await grantAt(CHAT, "handed")).toEqual({ grant, since: 42, tellOnly: true });
	});

	it("finds the run of an input whose submission was not recorded, and leaves out one that never started", async () => {
		await database.account(ACCOUNT, async (sql) => {
			for (const requestId of ["unrecorded", "never-started"])
				await sql.query(
					"INSERT INTO run_inputs (request_id, account_id, bot_id, submission_id, grant_json, at) VALUES ($1, $2, 'unsaid', NULL, $3, 40)",
					[requestId, ACCOUNT, JSON.stringify(requestId === "unrecorded" ? { ...grant, tellOnly: true } : null)],
				);
		});
		expect(await grantAt(CHAT, "unsaid")).toEqual({ grant, since: 40, tellOnly: true });
	});

	it("keeps an offered retry's limits for a week from when it is pressed, and counts from when the run began", async () => {
		const day = 24 * 60 * 60_000;
		const began = Date.now() - 9 * day;
		await database.account(ACCOUNT, async (sql) => {
			await keepLimits(sql, ACCOUNT, "late", "retry:unrecorded", { grant: { ...grant, tellOnly: true }, at: began });
			await sql.query("UPDATE run_inputs SET at = $1 WHERE request_id = 'retry:unrecorded'", [Date.now() - 8 * day]);
		});
		await database.account(ACCOUNT, async (sql) => {
			await keepLimits(sql, ACCOUNT, "late", "retry:unrecorded", notFound(Date.now()));
			await keepLimits(sql, ACCOUNT, "late", "steered", { grant: null, at: Date.now() });
		});
		expect(await grantAt(CHAT, "late")).toEqual({ grant, since: began, tellOnly: true });
	});

	it("keeps a bot's limits apart from another bot's under the same id, and says so when it cannot keep them", async () => {
		const row = async () =>
			(
				await database.account(ACCOUNT, (sql) =>
					sql.query("SELECT bot_id, submission_id FROM run_inputs WHERE request_id = 'same'"),
				)
			).rows;
		await database.account(ACCOUNT, async (sql) => {
			await keepLimits(sql, ACCOUNT, "other", "same", { grant: null, at: 40 });
			await limitsAdmitted(sql, "other", "same", "7");
		});
		await expect(
			database.account(ACCOUNT, (sql) => keepLimits(sql, ACCOUNT, "late", "same", { grant, at: 40 })),
		).rejects.toThrow("another bot has that id");
		await database.account(ACCOUNT, async (sql) => {
			await keepLimits(sql, ACCOUNT, "late", "same", { grant: null, at: 40 });
			await limitsAdmitted(sql, "late", "same", "8");
		});
		expect(await row()).toEqual([{ bot_id: "other", submission_id: "7" }]);
	});

	const answered = {
		...harness,
		submission: async () => ({
			status: async () => ({ status: "done", conversationId: BESIDE }),
			wait: async () => ({ status: "done", type: "input", conversationId: BESIDE, answer: 1 }),
		}),
		conversation: async () => ({
			entries: async () => ({ items: [{ model: [{ content: [{ type: "text", text: "The fare is $90." }] }] }] }),
		}),
	};
	const besideRun = (botId: string) => {
		const own = { ...answered } as unknown as Harness;
		const bot = { botId, accountId: ACCOUNT, harness: own, lease: {} } as unknown as RunningBot;
		const reported = vi.fn(async () => undefined);
		const runner = () => ({ held: () => bot, wake: async () => ({ where: "elsewhere" }) }) as never;
		const run = { requestId: `run-${botId}`, routineId: "r1", name: "Fares", conversationId: String(BESIDE) };
		const config: AlongsideConfig = { pool, database, runner, reported };
		return { bot, reported, config, record: { ...run, submissionId: 9 } };
	};
	const placed = (botId: string) => database.account(ACCOUNT, (sql) => runningBeside(sql, botId));

	it("ends a run beside the chat once, also when its place was read just before it ended", async () => {
		const { bot, reported, config, record } = besideRun("twice");
		await database.account(ACCOUNT, (sql) => claimBeside(sql, ACCOUNT, "twice", record));
		await resumeAlongside(config, bot);
		await expect.poll(() => placed("twice"), { timeout: 10_000 }).toBeUndefined();
		await expect.poll(() => reported.mock.calls.length, { timeout: 10_000 }).toBe(1);
		await new Promise((resolve) => setTimeout(resolve, 500));
		const account = async (id: string, work: (sql: Sql) => Promise<unknown>) => {
			stale.database = database;
			return work({ query: async () => ({ rows: [{ value: JSON.stringify(record) }] }) } as unknown as Sql);
		};
		const stale = { ...config, database: { ...database, account } as Database };
		await resumeAlongside(stale, bot);
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		expect(reported).toHaveBeenCalledTimes(1);
	}, 30_000);

	it("looks for a run beside the chat again when its place could not be read", async () => {
		const { bot, reported, config, record } = besideRun("again");
		await database.account(ACCOUNT, (sql) => claimBeside(sql, ACCOUNT, "again", record));
		const broken = { ...config, database: { ...database, account: () => Promise.reject(new Error("no database")) } };
		const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
		try {
			await resumeAlongside(broken, bot);
			broken.database = database as never;
			await expect.poll(() => placed("again"), { timeout: 10_000 }).toBeUndefined();
			await expect.poll(() => reported.mock.calls.length, { timeout: 10_000 }).toBe(1);
		} finally {
			logged.mockRestore();
		}
	}, 30_000);

	it("reads, moves and deletes no other bot's limits under the id of a run beside the chat", async () => {
		const { bot, reported, config } = besideRun("clash");
		const run = { requestId: "theirs", routineId: "r1", name: "Fares" };
		const begun = { ...run, conversationId: String(BESIDE), startedAt: 40 };
		await database.account(ACCOUNT, async (sql) => {
			await keepLimits(sql, ACCOUNT, "other", "theirs", { grant, at: 40 });
			await limitsAdmitted(sql, "other", "theirs", "7");
			await claimBeside(sql, ACCOUNT, "clash", begun);
		});
		expect(await grantAt(BESIDE, "clash")).toMatchObject({ grant: { actions: [] }, tellOnly: true });
		await database.account(ACCOUNT, (sql) => keepBeside(sql, ACCOUNT, "clash", run, ""));
		const createConversation = async () => ({ id: BESIDE, submit: async () => ({ id: 9 }) });
		const theirs = async () =>
			(
				await database.account(ACCOUNT, (sql) =>
					sql.query("SELECT bot_id, submission_id FROM run_inputs WHERE request_id = 'theirs'"),
				)
			).rows;
		await startAlongside(
			config,
			{ ...bot, harness: Object.assign(bot.harness, { createConversation }) } as RunningBot,
			{ kind: "alongside", ...run, prompt: "Go", shown: {} as never },
			[],
		);
		expect(await theirs()).toEqual([{ bot_id: "other", submission_id: "7" }]);
		await expect.poll(() => reported.mock.calls.length, { timeout: 10_000 }).toBe(1);
		await expect.poll(() => placed("clash"), { timeout: 10_000 }).toBeUndefined();
		expect(await theirs()).toEqual([{ bot_id: "other", submission_id: "7" }]);
	}, 30_000);

	it("waits longer after each time a run beside the chat could not be ended", async () => {
		const { bot, config } = besideRun("again");
		const reads: number[] = [];
		const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
		vi.useFakeTimers({ now: 0 });
		try {
			const account = () => (reads.push(Date.now()), Promise.reject(new Error("no database")));
			await resumeAlongside({ ...config, database: { ...database, account } as Database }, bot);
			await vi.advanceTimersByTimeAsync(20 * 60_000);
		} finally {
			vi.useRealTimers();
			logged.mockRestore();
		}
		expect(reads.map((at) => at / 1_000)).toEqual([0, 5, 15, 35, 75, 155, 315, 615, 915]);
	});

	it("does not start a routine beside the chat while another one holds the place, and tells the owner", async () => {
		const held = { requestId: "first", routineId: "r1", name: "First" };
		await database.account(ACCOUNT, async (sql) => {
			await claimBeside(sql, ACCOUNT, "taken", held);
			await sql.query("INSERT INTO bot_inputs (id, account_id, bot_id, input) VALUES ('second', $1, 'taken', '{}')", [
				ACCOUNT,
			]);
		});
		const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const createConversation = vi.fn();
		try {
			await startAlongside(
				{ pool, database, runner: () => ({}) as never },
				{
					botId: "taken",
					accountId: ACCOUNT,
					harness: { ...harness, createConversation } as never,
					lease: {} as never,
				},
				{ kind: "alongside", requestId: "second", routineId: "r2", name: "Second", prompt: "Go", shown: {} as never },
				[],
			);
			expect(logged).toHaveBeenCalledOnce();
		} finally {
			logged.mockRestore();
		}
		expect(createConversation).not.toHaveBeenCalled();
		await database.account(ACCOUNT, async (sql) => {
			expect(await runningBeside(sql, "taken")).toEqual(held);
			expect((await sql.query("SELECT 1 FROM bot_inputs WHERE bot_id = 'taken'")).rowCount).toBe(0);
			expect(await hostEntry(sql, "taken", "refused-second")).toMatchObject({
				text: 'Routine "Second" did not run, because another routine was running beside the chat.',
			});
		});
	});

	it("keeps and clears the place beside the chat only for the run that holds it", async () => {
		const place = (requestId: string, value: string) =>
			database.account(ACCOUNT, (sql) => keepBeside(sql, ACCOUNT, "handed", { requestId }, value));
		const held = () => database.account(ACCOUNT, (sql) => runningBeside(sql, "handed"));
		const record = (requestId: string) => JSON.stringify({ requestId, routineId: "r", name: "R" });
		expect(await place("one", record("one"))).toBe(true);
		expect(await place("two", record("two"))).toBe(false);
		expect(await place("two", "")).toBe(false);
		expect((await held())?.requestId).toBe("one");
		expect(await place("one", "")).toBe(true);
		expect(await held()).toBeUndefined();
		expect(await place("two", record("two"))).toBe(true);
	});

	it("fails a silent run for each app that no read of worked, and leaves one that said something", async () => {
		const reads = (...notes: [app: string, failure?: string][]) =>
			database.account(ACCOUNT, async (sql) => {
				for (const [app, failure] of notes) await noteAppRead(sql, ACCOUNT, "lanes", "run-9", app, failure);
			});
		const take = (silent: boolean) => database.account(ACCOUNT, (sql) => takeRunVerdict(sql, "lanes", "run-9", silent));

		await reads(["Gmail", "the sign-in\n ended"], ["Calendar"], ["Gmail", "a later reason"]);
		expect(await take(true)).toEqual({
			failed: "Could not check everything. Gmail: the sign-in ended",
			tell: true,
		});
		expect(await take(true)).toBeUndefined();

		await reads(
			["Gmail", "not found"],
			["Slack", `${"x".repeat(299)}\u{1f600}${"x".repeat(900)}`],
			["Gmail"],
			["Gmail", "too late"],
			["Drive", "\u0000"],
		);
		const lead = "Could not check everything. ".length;
		const { failed } = (await take(true)) as { failed: string };
		expect(failed).toMatch(/Drive: .+; Slack: x+$|Slack: x+; Drive: .+$/);
		expect(failed.length).toBeLessThanOrEqual(lead + 300);

		await reads(...Array.from({ length: 160 }, (_, n): [string, string] => [`App ${n}`, "y".repeat(280)]));
		expect(((await take(true)) as { failed: string }).failed.length).toBeLessThanOrEqual(lead + 300);

		await reads(["Gmail", "not found"]);
		expect(await take(false)).toBeUndefined();
		await reads(["Gmail", "not found"]);
		await database.account(ACCOUNT, (sql) =>
			setRunVerdict(sql, ACCOUNT, "lanes", "run-9", { failed: "I could not sign in." }),
		);
		expect(await take(true)).toEqual({ failed: "I could not sign in." });
	});

	it("keeps a write that failed with the run: a silent run fails, one that reported says so, one that was stopped does not, and a later try that worked clears it", async () => {
		const mail = { tool: "gmail.SEND", what: "Gmail, Send email" };
		const label = { tool: "gmail.LABEL", what: "Gmail, Add label" };
		const writes = (...notes: [write: typeof mail, failure?: string][]) =>
			database.account(ACCOUNT, async (sql) => {
				for (const [write, failure] of notes) await noteAppWrite(sql, ACCOUNT, "lanes", "run-w", write, failure);
			});
		const take = (silent: boolean) => database.account(ACCOUNT, (sql) => takeRunVerdict(sql, "lanes", "run-w", silent));

		await writes([mail], [mail, "address\n not found"], [label]);
		expect(await take(false)).toEqual({ note: "Could not do everything. Gmail, Send email: address not found" });
		expect(await take(false)).toBeUndefined();

		await writes([mail, "address not found"], [mail]);
		expect(await take(true)).toBeUndefined();

		await writes([mail, "timed out"], [label, ""]);
		await database.account(ACCOUNT, async (sql) => {
			await noteAppRead(sql, ACCOUNT, "lanes", "run-w", "Calendar", "the sign-in ended");
			await setRunVerdict(sql, ACCOUNT, "lanes", "run-w", { quiet: true });
		});
		expect(await take(true)).toEqual({
			failed:
				"Could not do everything. Gmail, Send email: timed out; Gmail, Add label: no reason given; Calendar: the sign-in ended",
			tell: true,
		});

		await writes([mail, "timed out"]);
		await database.account(ACCOUNT, (sql) => setRunVerdict(sql, ACCOUNT, "lanes", "run-w", { quiet: true }));
		const stopped = await database.account(ACCOUNT, (sql) => takeRunVerdict(sql, "lanes", "run-w", false, true));
		expect(stopped).toEqual({ quiet: true });
	});

	it("counts work in the chat to a routine only while its own turn runs, not the turn that follows it", async () => {
		const runIn = async (turn: number[], conversation: number) => {
			const chat = {
				...harness,
				snapshot: async () => ({ run: turn.length ? { inputs: turn } : undefined }),
				submission: async (id: string) => ({ status: async () => ({ id: Number(id), status: "done" }) }),
			} as unknown as Harness;
			let found: Awaited<ReturnType<typeof callingRoutine>>;
			const tool = inItsConversation({
				execute: async () => {
					found = await callingRoutine(database, chat, ACCOUNT, "turned");
					return { output: [] };
				},
			} as unknown as ToolRegistration);
			await tool.execute({}, { conversationId: conversation } as never, {} as never);
			return found?.requestId;
		};
		const pending = (more: object) =>
			database.account(ACCOUNT, (sql) =>
				setMeta(
					sql,
					ACCOUNT,
					"turned",
					ROUTINE_INPUT,
					JSON.stringify({ requestId: "run-4", routineId: "r4", run: {}, submission: "4", ...more }),
				),
			);
		await pending({});
		for (const conversation of [CHAT, 3]) {
			expect(await runIn([4], conversation)).toBe("run-4");
			expect(await runIn([4, 5], conversation)).toBe("run-4");
			expect(await runIn([], conversation)).toBe("run-4");
			expect(await runIn([5], conversation)).toBeUndefined();
		}
		expect(await runIn([4], BESIDE)).toBeUndefined();
		await pending({ carriedOn: "unrecorded-backup" });
		expect(await runIn([9], CHAT)).toBe("run-4");
		expect(await runIn([5], CHAT)).toBeUndefined();
	});

	it("waits for a chat run that is ending before it writes a Stop to it, so that neither waits for the other", async () => {
		const run = { requestId: "ending-run", submission: "1" };
		await database.account(ACCOUNT, async (sql) => {
			const grant = { actions: [], targets: [], limits: {} };
			const input = { botId: "ending", name: "Fares", prompt: "Look up the fares.", triggers: [], grant };
			const { id } = await new RoutineStore(sql, ACCOUNT, "ending").create(input);
			await setMeta(sql, ACCOUNT, "ending", ROUTINE_INPUT, JSON.stringify({ ...run, routineId: id }));
			await sql.query(
				"INSERT INTO routine_runs (id, account_id, bot_id, routine_id, fired_at, title, started_by, late_ms, request_id) VALUES ('ending', $1, 'ending', $3, 1, 'Fares', 'routine', 0, $2)",
				[ACCOUNT, run.requestId, id],
			);
		});
		const bot = { accountId: ACCOUNT, botId: "ending" } as RunningBot;
		let stop: Promise<void> | undefined;
		await database.account(ACCOUNT, async (sql) => {
			await lockSettling(sql, run.requestId);
			stop = database.account(ACCOUNT, (other) =>
				routinesCalledOff(other, bot, { kind: "stop", requestId: "stop", why: "Stopped by hand." }),
			);
			stop.catch(() => undefined);
			await vi.waitFor(async () => {
				const { rows } = await sql.query(
					"SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
				);
				expect(rows).toHaveLength(1);
			});
			await new RoutineStore(sql, ACCOUNT, "ending").markEnded(run.requestId, false);
			await setMeta(sql, ACCOUNT, "ending", ROUTINE_INPUT, "");
		});
		await stop;
		const { rows } = await database.account(ACCOUNT, (sql) =>
			sql.query("SELECT stopped, fail_reason, ended_at IS NOT NULL AS ended FROM routine_runs WHERE id = 'ending'"),
		);
		expect(rows).toEqual([{ stopped: false, fail_reason: null, ended: true }]);
		expect(await database.account(ACCOUNT, (sql) => runStates(sql, "ending"))).toEqual({});
	});

	it("lets one of two routines that come due at once run beside the chat", async () => {
		const claim = (requestId: string) =>
			database.account(ACCOUNT, async (sql) => {
				const claimed = await claimBeside(sql, ACCOUNT, "claims", { requestId, routineId: requestId, name: requestId });
				await new Promise((resolve) => setTimeout(resolve, 100));
				return claimed;
			});
		expect((await Promise.all([claim("a"), claim("b"), claim("c")])).filter(Boolean)).toHaveLength(1);
	});
});
