import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { jobQueueTemplateVariant, migrateJobQueue, openJobAdder, startWorker } from "@heygofer/adapters/providers/jobs/graphile";
import { RUNTIME_ROLE, scopedDatabase } from "@heygofer/db";
import { markApproved, recordAction, type WriteAdapter } from "@heygofer/core/actions";
import { type ChannelSender, type ChannelSenders, setLink as linkChat, unlink } from "@heygofer/core/channels";
import { AccountState } from "@heygofer/core/account";
import { hostEntries } from "@heygofer/core/threads";
import type { JobPayloads } from "@heygofer/ports";
import { gate } from "@heygofer/core/approvals";
import { gateContext } from "@heygofer/adapters";
import { createTestDatabase, type TestDatabase, testServerUrl } from "@heygofer/db/testing";
import { createHealthApp } from "../src/health.ts";
import { CRONTAB, jobHandlers } from "../src/jobs.ts";
import { pluginParts } from "@heygofer/core/connectors";
import { parseCrontab } from "graphile-worker";

describe.skipIf(!testServerUrl)("jobs", () => {
	let database: TestDatabase;

	beforeAll(async () => {
		database = await createTestDatabase({
			variant: jobQueueTemplateVariant(),
			prepare: (url) => migrateJobQueue(url, RUNTIME_ROLE),
		});
	}, 120_000);

	afterAll(async () => {
		await database?.drop();
	});

	it("runs a job another process added, as the runtime login", async () => {
		const seen: string[] = [];
		const runner = await startWorker({ connectionString: database.runtimeUrl, handlers: jobHandlers({ ran: (name) => seen.push(name) }, { wake: async () => ({ where: "elsewhere" }) }) });
		const adder = await openJobAdder(database.runtimeUrl);
		try {
			await adder.add("no-op", { note: "from the test" });
			await expect.poll(() => seen, { timeout: 15_000 }).toEqual(["no-op"]);
		} finally {
			await adder.close();
			await runner.stop();
		}
	});

	it("keeps one pending job per job key", async () => {
		const adder = await openJobAdder(database.runtimeUrl);
		const later = new Date(Date.now() + 60 * 60_000);
		try {
			await adder.add("no-op", { note: "first" }, { jobKey: "no-op:once", runAt: later });
			await adder.add("no-op", { note: "second" }, { jobKey: "no-op:once", runAt: later });
		} finally {
			await adder.close();
		}
		const owner = new pg.Client({ connectionString: database.ownerUrl });
		await owner.connect();
		try {
			const { rows } = await owner.query<{ payload: { note: string } }>(
				"SELECT payload FROM graphile_worker._private_jobs WHERE key = 'no-op:once'",
			);
			expect(rows.map((row) => row.payload.note)).toEqual(["second"]);
		} finally {
			await owner.end();
		}
	});

	it("ends the alarm of a deleted account's bot without waking it or firing its due routines", async () => {
		const owner = new pg.Client({ connectionString: database.ownerUrl });
		await owner.connect();
		await owner.query("INSERT INTO accounts (id, workspace_id, created_at) VALUES ('acct-gone', 'acct-gone', 0)");
		await owner.query("INSERT INTO bots (id, account_id, name, purpose, created_at) VALUES ('bot-gone', 'acct-gone', 'Bot', '', 0)");
		await owner.query(
			"INSERT INTO routines (id, account_id, bot_id, name, prompt, triggers, grant_json, active, created_at, updated_at, color, next_at) VALUES ('rt-gone', 'acct-gone', 'bot-gone', 'Brief', 'Brief me.', $1, '{}', true, 0, 0, 'blue', 1)",
			[JSON.stringify([{ kind: "schedule", cron: "0 9 * * *", timeZone: "UTC" }])],
		);
		await owner.query("INSERT INTO deleted_accounts (account_id, deleted_at) VALUES ('acct-gone', 1)");
		const pool = new pg.Pool({ connectionString: database.runtimeUrl, max: 2 });
		const seen: string[] = [];
		const wake = vi.fn(async () => Promise.reject(new Error("acct-gone was deleted")));
		const routines = { pool, database: scopedDatabase(pool) } as unknown as Parameters<typeof jobHandlers>[4];
		try {
			await jobHandlers({ ran: (name) => seen.push(name) }, { wake }, undefined, undefined, routines)["bot-alarm"]({ botId: "bot-gone", accountId: "acct-gone" });
			expect(seen).toEqual(["bot-alarm"]);
			expect(wake).not.toHaveBeenCalled();
			const left = await owner.query("SELECT (SELECT count(*)::int FROM routine_runs) AS runs, (SELECT count(*)::int FROM bot_inputs) AS inputs, (SELECT count(*)::int FROM host_entries) AS notes, (SELECT next_at::int FROM routines WHERE id = 'rt-gone') AS next");
			expect(left.rows).toEqual([{ runs: 0, inputs: 0, notes: 0, next: 1 }]);
		} finally {
			await owner.end();
			await pool.end();
		}
	});

	it("reports the runner and the jobs it ran on /healthz", async () => {
		const up = createHealthApp({ running: () => true, jobsRun: () => ({ "no-op": 2 }) });
		const response = await up.request("/healthz");
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ ok: true, jobsRun: { "no-op": 2 } });
		const down = await createHealthApp({ running: () => false, jobsRun: () => ({}) }).request("/healthz");
		expect(down.status).toBe(503);
	});

	it("sends a chat reply the app put off, puts it off again while asked, and gives up with a line in the bot's chat", async () => {
		const owner = new pg.Client({ connectionString: database.ownerUrl });
		await owner.connect();
		await owner.query("INSERT INTO accounts (id, workspace_id, created_at) VALUES ('acct-reply', 'acct-reply', 0)");
		await owner.query("INSERT INTO bots (id, account_id, name, purpose, created_at) VALUES ('bot-reply', 'acct-reply', 'Bot', '', 0)");
		await owner.end();
		const pool = new pg.Pool({ connectionString: database.runtimeUrl, max: 4 });
		const chat = { channel: "telegram", externalChat: "1", accountId: "acct-reply" } as const;
		await scopedDatabase(pool).system("test: link", (sql) => linkChat(sql, { ...chat, mode: "direct" }));
		const sends: string[] = [];
		let busy = 1;
		const telegram: ChannelSender = {
			send: async (_link, message) => {
				sends.push(message.text);
				return busy-- > 0 ? { ok: false, error: "Telegram answered 429", retryable: true, waitMs: 3_000 } : { ok: true };
			},
		};
		const added: { payload: JobPayloads["chat-reply"]; runAt: number }[] = [];
		const woken: string[] = [];
		const actions = {
			pool,
			database: scopedDatabase(pool),
			models: {},
			kek: undefined as never,
			jobs: { add: async (_name: string, payload: unknown, options?: { runAt?: Date }) => void added.push({ payload: payload as JobPayloads["chat-reply"], runAt: options!.runAt!.getTime() - Date.now() }), remove: async () => undefined },
			channels: { senders: { telegram } as unknown as ChannelSenders, appOrigin: "http://localhost" },
		};
		const wake = async (botId: string) => {
			woken.push(botId);
			throw new Error("the bot could not be woken");
		};
		const handler = jobHandlers({ ran: () => undefined }, { wake: wake as never }, actions as never)["chat-reply"];
		const job = (attempt: number) => ({ accountId: "acct-reply", botId: "bot-reply", reply: { requestId: "channel:telegram:1:2", link: { channel: "telegram", externalChat: "1", accountId: "acct-reply", botId: "bot-reply", mode: "direct" }, text: "It is at nine.", attempt } });
		try {
			await handler(job(2));
			expect(added).toMatchObject([{ payload: { reply: { text: "It is at nine.", attempt: 3 } } }]);
			expect(added[0]!.runAt).toBeGreaterThan(2_000);
			await handler(added[0]!.payload);
			expect(sends).toHaveLength(2);
			expect([added.length, woken]).toEqual([1, []]);
			const system = vi.spyOn(actions.database, "system").mockRejectedValueOnce(new Error("the database did not answer"));
			await handler(job(2));
			system.mockRestore();
			expect(sends).toHaveLength(2);
			await actions.database.account("acct-reply", (sql) => unlink(sql, "acct-reply", "telegram", "1"));
			await handler(job(2));
			await actions.database.system("test: link", (sql) => linkChat(sql, { ...chat, mode: "direct" }));
			expect(sends).toHaveLength(2);
			expect(added.splice(1)).toMatchObject([{ payload: { reply: { text: "It is at nine.", attempt: 3 } } }]);
			busy = 1;
			await handler(job(5));
			expect([added.length, woken]).toEqual([1, ["bot-reply"]]);
			const entries = await actions.database.account("acct-reply", (sql) => hostEntries(sql, "bot-reply"));
			expect(entries).toMatchObject([{ kind: "event", text: "An answer did not reach Telegram: Telegram answered 429. It is only here." }]);
		} finally {
			await pool.end();
		}
	}, 60_000);

	it("chooses the chat for a routine's words again when they were put off", async () => {
		const owner = new pg.Client({ connectionString: database.ownerUrl });
		await owner.connect();
		await owner.query("INSERT INTO accounts (id, workspace_id, created_at) VALUES ('acct-put-off', 'acct-put-off', 0)");
		for (const id of ["bot-put-off", "bot-beside"]) await owner.query("INSERT INTO bots (id, account_id, name, purpose, created_at) VALUES ($1, 'acct-put-off', $1, '', 0)", [id]);
		await owner.end();
		const pool = new pg.Pool({ connectionString: database.runtimeUrl, max: 4 });
		const scoped = scopedDatabase(pool);
		const sends: string[] = [];
		const sender = (channel: string): ChannelSender => ({ send: async (link, message) => (sends.push(`${channel} ${link.externalChat}: ${message.text}`), { ok: true }) });
		const actions = {
			pool,
			database: scoped,
			models: {},
			kek: undefined as never,
			jobs: { add: async () => undefined, remove: async () => undefined },
			channels: { senders: { telegram: sender("telegram"), slack: sender("slack") } as unknown as ChannelSenders, appOrigin: "http://localhost" },
		};
		const handler = jobHandlers({ ran: () => undefined }, { wake: async () => ({ where: "elsewhere" }) } as never, actions as never)["chat-reply"];
		const evening = { channel: "telegram", externalChat: "7", accountId: "acct-put-off", botId: "bot-put-off", mode: "direct" } as const;
		const morning = async () => {
			sends.length = 0;
			await handler({ accountId: "acct-put-off", botId: "bot-put-off", reply: { requestId: "report:run-1", link: evening, text: "The river rose.", byItself: true, attempt: 2 } });
			return [...sends];
		};
		const chat = (channel: "telegram" | "slack", externalChat: string, botId?: string) =>
			scoped.system("test: link", (sql) => linkChat(sql, { channel, externalChat, accountId: "acct-put-off", mode: "direct", ...(botId ? { botId } : {}) }));
		try {
			await chat("telegram", "7");
			expect(await morning()).toEqual(["telegram 7: The river rose."]);
			await chat("telegram", "7", "bot-beside");
			expect(await morning()).toEqual([]);
			await scoped.account("acct-put-off", (sql) => unlink(sql, "acct-put-off", "telegram", "7"));
			await chat("slack", "T1:U1");
			expect(await morning()).toEqual(["slack T1:U1: The river rose."]);
			await scoped.account("acct-put-off", (sql) => new AccountState(sql, "acct-put-off").updateProfile({ routinesInChat: false }));
			expect(await morning()).toEqual([]);
		} finally {
			await pool.end();
		}
	}, 60_000);

	it("delivers an approved action whose direct send failed, through the backup delivery job", async () => {
		const owner = new pg.Client({ connectionString: database.ownerUrl });
		await owner.connect();
		await owner.query("INSERT INTO accounts (id, workspace_id, created_at) VALUES ('acct-jobs', 'acct-jobs', 0)");
		await owner.query("INSERT INTO bots (id, account_id, name, purpose, created_at) VALUES ('bot-jobs', 'acct-jobs', 'Bot', '', 0)");
		await owner.end();
		const pool = new pg.Pool({ connectionString: database.runtimeUrl, max: 4 });
		const adder = await openJobAdder(database.runtimeUrl);
		let attempts = 0;
		const flaky: WriteAdapter = { id: "test.flaky", kind: "idempotent", send: async () => (++attempts === 1 ? { ok: false, error: "503" } : { ok: true, confirmed: true }) };
		const actions = { pool, database: scopedDatabase(pool), models: {}, kek: undefined as never, jobs: adder, adapters: new Map([["test.flaky", flaky]]) };
		const seen: string[] = [];
		const published = vi.spyOn(pool, "query");
		const runner = await startWorker({ connectionString: database.runtimeUrl, handlers: jobHandlers({ ran: (name) => seen.push(name) }, { wake: async () => ({ where: "elsewhere" }) }, actions) });
		try {
			await actions.database.account("acct-jobs", (sql) =>
				sql.query("INSERT INTO account_docs (account_id, key, value) VALUES ('acct-jobs', 'approvals', $1::jsonb)", [
					JSON.stringify({ mode: "ask", allow: [{ id: "r", kind: "tool", value: "test.flaky" }], block: [] }),
				]),
			);
			const context = { ...gateContext(actions, "acct-jobs", "bot-jobs"), outside: async () => false };
			const result = await gate(context, { tool: "test.flaky", title: "post", target: "x", args: {} });
			expect(result).toMatchObject({ decision: "run", state: "pending" });
			expect(attempts).toBe(1);
			await adder.add("action-delivery", { botId: "bot-jobs", accountId: "acct-jobs", actionId: (result as { actionId: string }).actionId }, { jobKey: `action-delivery:bot-jobs:${(result as { actionId: string }).actionId}` });
			await expect.poll(() => attempts, { timeout: 15_000 }).toBe(2);
			const jobs = new pg.Client({ connectionString: database.ownerUrl });
			await jobs.connect();
			try {
				await expect
					.poll(async () => (await jobs.query("SELECT count(*)::int AS n FROM graphile_worker._private_jobs WHERE key LIKE 'action-delivery:%'")).rows[0].n, { timeout: 15_000 })
					.toBe(0);
			} finally {
				await jobs.end();
			}
			expect(attempts).toBe(2);
			expect(JSON.stringify(published.mock.calls)).toContain("cards");
			const state = await actions.database.account("acct-jobs", (sql) => sql.query<{ state: string }>("SELECT state FROM actions"));
			expect(state.rows.map((row) => row.state)).toEqual(["confirmed"]);
			expect(seen).toContain("action-delivery");
			const waiting = await actions.database.account("acct-jobs", (sql) => recordAction(sql, "acct-jobs", "bot-jobs", { tool: "test.flaky", title: "post", target: "x", args: { n: 2 } }));
			await adder.add("action-delivery", { botId: "bot-jobs", accountId: "acct-jobs", actionId: waiting.id }, { jobKey: "action-delivery:unapproved" });
			await adder.add("no-op", { note: "after" });
			await expect.poll(() => seen, { timeout: 15_000 }).toContain("no-op");
			await new Promise((resolve) => setTimeout(resolve, 500));
			expect(attempts).toBe(2);
		} finally {
			await runner.stop();
			await adder.close();
			await pool.end();
		}
	}, 60_000);

	it("queues the next backup delivery before it sends, so a send that never ends is still found", async () => {
		const owner = new pg.Client({ connectionString: database.ownerUrl });
		await owner.connect();
		await owner.query("INSERT INTO accounts (id, workspace_id, created_at) VALUES ('acct-hangs', 'acct-hangs', 0)");
		await owner.query("INSERT INTO bots (id, account_id, name, purpose, created_at) VALUES ('bot-hangs', 'acct-hangs', 'Bot', '', 0)");
		const pool = new pg.Pool({ connectionString: database.runtimeUrl, max: 4 });
		const adder = await openJobAdder(database.runtimeUrl);
		const sending = Promise.withResolvers<{ ok: true }>();
		let sends = 0;
		const hangs: WriteAdapter = { id: "test.hangs", kind: "neither", send: () => (sends++, sending.promise) };
		const actions = { pool, database: scopedDatabase(pool), models: {}, kek: undefined as never, jobs: adder, adapters: new Map([["test.hangs", hangs]]) };
		const runner = await startWorker({ connectionString: database.runtimeUrl, handlers: jobHandlers({ ran: () => undefined }, { wake: async () => ({ where: "elsewhere" }) }, actions) });
		try {
			const { id } = await actions.database.account("acct-hangs", async (sql) => {
				const action = await recordAction(sql, "acct-hangs", "bot-hangs", { tool: "test.hangs", title: "post", target: "x", args: {} });
				await markApproved(sql, action.id);
				return action;
			});
			const jobKey = `action-delivery:bot-hangs:${id}`;
			const waiting = async () => (await owner.query("SELECT count(*)::int AS n FROM graphile_worker._private_jobs WHERE key = $1 AND locked_at IS NULL AND run_at > now()", [jobKey])).rows[0].n;
			await adder.add("action-delivery", { botId: "bot-hangs", accountId: "acct-hangs", actionId: id }, { jobKey });
			await expect.poll(() => sends, { timeout: 15_000 }).toBe(1);
			expect(await waiting()).toBe(1);
			sending.resolve({ ok: true });
			await expect.poll(waiting, { timeout: 15_000 }).toBe(0);
			expect(sends).toBe(1);
		} finally {
			sending.resolve({ ok: true });
			await runner.stop();
			await adder.close();
			await pool.end();
			await owner.end();
		}
	}, 60_000);

	it("counts a delivery that throws and leaves its retry to the next run, waiting longer each time, and after a day gives it up and tells the bot", async () => {
		const owner = new pg.Client({ connectionString: database.ownerUrl });
		await owner.connect();
		await owner.query("INSERT INTO accounts (id, workspace_id, created_at) VALUES ('acct-throws', 'acct-throws', 0)");
		await owner.query("INSERT INTO bots (id, account_id, name, purpose, created_at) VALUES ('bot-throws', 'acct-throws', 'Bot', '', 0)");
		const pool = new pg.Pool({ connectionString: database.runtimeUrl, max: 4 });
		const adder = await openJobAdder(database.runtimeUrl);
		const adapters = { get: () => { throw new Error("the connection was lost"); } };
		const actions = { pool, database: scopedDatabase(pool), models: {}, kek: undefined as never, jobs: adder, adapters: adapters as never, wakeBot: () => undefined };
		const runner = await startWorker({ connectionString: database.runtimeUrl, handlers: jobHandlers({ ran: () => undefined }, { wake: async () => ({ where: "elsewhere" }) }, actions) });
		try {
			const { id: actionId } = await actions.database.account("acct-throws", async (sql) => {
				const action = await recordAction(sql, "acct-throws", "bot-throws", { tool: "test.throws", title: "post", target: "x", args: {} });
				await markApproved(sql, action.id);
				return action;
			});
			const jobKey = `action-delivery:bot-throws:${actionId}`;
			const job = { botId: "bot-throws", accountId: "acct-throws", actionId };
			const jobs = async () => (await owner.query("SELECT key, attempts, payload->'failures' AS failures, round(extract(epoch FROM run_at - now()) / 60)::int AS minutes FROM graphile_worker._private_jobs WHERE payload->>'actionId' = $1", [actionId])).rows;
			await adder.add("action-delivery", job, { jobKey });
			await expect.poll(jobs, { timeout: 15_000 }).toEqual([{ key: jobKey, attempts: 0, failures: 1, minutes: 2 }]);
			await adder.add("action-delivery", { ...job, failures: 7 }, { jobKey });
			await expect.poll(jobs, { timeout: 15_000 }).toEqual([{ key: jobKey, attempts: 0, failures: 8, minutes: 240 }]);
			await adder.add("action-delivery", { ...job, failures: 12 }, { jobKey });
			await expect.poll(jobs, { timeout: 15_000 }).toEqual([]);
			expect((await owner.query("SELECT state, error FROM actions WHERE id = $1", [actionId])).rows).toEqual([
				{ state: "failed", error: "No attempt to send it worked for a day: the connection was lost" },
			]);
			const told = async () => (await owner.query("SELECT id FROM bot_inputs WHERE bot_id = 'bot-throws'")).rows.map((row) => row.id);
			expect(await told()).toEqual([`action-failed:${actionId}`]);
			await owner.query("UPDATE actions SET state = 'unknown', sending_until = $2 WHERE id = $1", [actionId, Date.now() + 60_000]);
			await adder.add("action-delivery", { ...job, failures: 12 }, { jobKey });
			await expect.poll(jobs, { timeout: 15_000 }).toEqual([{ key: jobKey, attempts: 0, failures: 13, minutes: 2 }]);
			const runNow = () => owner.query("SELECT graphile_worker.reschedule_jobs(array_agg(id), run_at := now()) FROM graphile_worker._private_jobs WHERE key = $1", [jobKey]);
			await runNow();
			await expect.poll(async () => (await jobs())[0]?.minutes, { timeout: 15_000 }).toBe(2);
			expect(await told()).toHaveLength(1);
			await owner.query("UPDATE actions SET sending_until = 0 WHERE id = $1", [actionId]);
			await runNow();
			await expect.poll(jobs, { timeout: 15_000 }).toEqual([]);
			expect(await told()).toContain(`action-unknown:${actionId}`);
			const ended = async (error: string | null) => {
				const { id } = await actions.database.account("acct-throws", async (sql) => {
					const action = await recordAction(sql, "acct-throws", "bot-throws", { tool: "test.throws", title: "post", target: "x", args: {} });
					await markApproved(sql, action.id);
					return action;
				});
				await owner.query("UPDATE actions SET error = $2 WHERE id = $1", [id, error]);
				await adder.add("action-delivery", { ...job, actionId: id, failures: 13 }, { jobKey: `action-delivery:bot-throws:${id}` });
				const row = async () => (await owner.query("SELECT state, error FROM actions WHERE id = $1", [id])).rows[0];
				await expect.poll(async () => (await row()).state, { timeout: 15_000 }).toBe("failed");
				return (await row()).error;
			};
			expect(await ended("GitHub answered 503")).toBe("No attempt to send it worked for a day: GitHub answered 503");
			expect(await ended(null)).toBe("No attempt to send it worked for a day: the last send never ended");
		} finally {
			await runner.stop();
			await adder.close();
			await pool.end();
			await owner.end();
		}
	}, 60_000);

	it("indexes the plugin marketplaces on the daily crontab, asking GitHub with a User-Agent", async () => {
		expect(parseCrontab(CRONTAB).map((item) => item.task)).toEqual(["plugin-index", "deletion-sweep"]);
		const pool = new pg.Pool({ connectionString: database.runtimeUrl, max: 2 });
		const PATHS = ["plugins/pr-tools/commands/review.md", "plugins/pr-tools/agents/test-writer.md", "plugins/pr-tools/skills/changelog/SKILL.md"];
		const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input instanceof Request ? input.url : input);
			if (url === "https://api.github.com/repos/anthropics/claude-plugins-official/git/trees/HEAD?recursive=1")
				return new Headers(init?.headers).get("user-agent") ? Response.json({ tree: PATHS.map((path) => ({ path, type: "blob" })) }) : new Response("forbidden", { status: 403 });
			if (url === "https://raw.githubusercontent.com/anthropics/claude-plugins-official/HEAD/.claude-plugin/marketplace.json")
				return Response.json({ plugins: [{ name: "pr-tools", source: "./plugins/pr-tools" }] });
			return new Response("not found", { status: 404 });
		}) as typeof fetch;
		const seen: string[] = [];
		const actions = { pool, database: scopedDatabase(pool), models: {}, kek: undefined as never, jobs: { add: async () => {}, remove: async () => {} } };
		const handlers = jobHandlers({ ran: (name) => seen.push(name) }, { wake: async () => ({ where: "elsewhere" }) }, actions, { connectors: () => undefined as never, fetch: fetcher });
		try {
			await handlers["plugin-index"]({});
			expect(seen).toEqual(["plugin-index"]);
			const parts = await actions.database.system("test", (sql) => pluginParts(sql, "pr-tools"));
			expect(parts!.parts.map((part) => `${part.kind}:${part.name}`)).toEqual(["command:review", "agent:test-writer", "skill:changelog"]);
			const owner = new pg.Client({ connectionString: database.ownerUrl });
			await owner.connect();
			try {
				await owner.query("INSERT INTO accounts (id, workspace_id, created_at) VALUES ('acct-plugins', 'acct-plugins', 0)");
			} finally {
				await owner.end();
			}
			const read = await actions.database.account("acct-plugins", (sql) => sql.query("SELECT id FROM plugin_catalog"));
			expect(read.rows).toEqual([{ id: "pr-tools" }]);
			await expect(actions.database.account("acct-plugins", (sql) => sql.query("DELETE FROM plugin_catalog"))).resolves.toMatchObject({ rowCount: 0 });
		} finally {
			await pool.end();
		}
	});
});
