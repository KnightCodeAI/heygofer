import {
	type ActionIntent,
	getAction,
	isApproved,
	recentActions,
	recordAction,
	STOPPED_UNSENT,
	type ActionRecord,
	type DeliveryResult,
	type WriteAdapter,
	deliverWithRetries,
} from "@heygofer/core/actions";
import {
	answerApproval,
	consumeApproval,
	createApproval,
	currentPolicyVersion,
	decide,
	deliverAction,
	digestOf,
	explainAction,
	gate,
	type GateContext,
	getApproval,
	inherit,
	isOutside,
	markOutside,
	modelReviewer,
	noteChecker,
	pendingApprovalFor,
	type ReviewContext,
	updateApprovalSettings,
} from "@heygofer/core/approvals";
import { noteBotSaid, noteOwnerRequest, noteRoutineRequest, ownerWords, SettingsStore } from "@heygofer/core/bots";
import { PageStore } from "@heygofer/core/pages";
import type { Grant, Rule } from "@heygofer/protocol";
import type { Database, Sql } from "@heygofer/ports";
import { scopedDatabase } from "@heygofer/db";
import { createTestDatabase, type TestDatabase, testServerUrl } from "@heygofer/db/testing";
import type { ToolRegistration } from "@knightcode/durable";
import { generateKeyPairSync } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { callWithSecret } from "@heygofer/core/vault";
import { adapterFor, type BotActionsConfig, gateContext } from "../src/bots/actions.ts";
import { inItsConversation } from "../src/bots/lane.ts";
import { noteInput, queueInput } from "../src/runs/wake.ts";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const ACCOUNT = "acct-actions";
const BOT = "b1";

describe.skipIf(!testServerUrl)("actions and approvals", () => {
	let database: TestDatabase;
	const pools: pg.Pool[] = [];
	let first: Database;
	let second: Database;

	beforeAll(async () => {
		database = await createTestDatabase();
		const owner = new pg.Client({ connectionString: database.ownerUrl });
		await owner.connect();
		await owner.query("INSERT INTO accounts (id, workspace_id, created_at) VALUES ($1, $1, 0)", [ACCOUNT]);
		await owner.query("INSERT INTO bots (id, account_id, name, purpose, created_at) VALUES ($1, $2, 'Bot', '', 0)", [
			BOT,
			ACCOUNT,
		]);
		await owner.end();
		for (let i = 0; i < 2; i++) pools.push(new pg.Pool({ connectionString: database.runtimeUrl, max: 4 }));
		[first, second] = pools.map(scopedDatabase) as [Database, Database];
	}, 120_000);

	afterAll(async () => {
		for (const pool of pools) await pool.end();
		await database?.drop();
	});

	const withSql = <T>(fn: (sql: Sql) => Promise<T>, on: Database = first): Promise<T> => on.account(ACCOUNT, fn);

	const context = (adapter: WriteAdapter | undefined, on: Database = first): GateContext => ({
		database: on,
		accountId: ACCOUNT,
		botId: BOT,
		outside: async () => false,
		runGrant: async () => undefined,
		adapterFor: () => adapter,
		waiting: async () => undefined,
	});

	const createTestApproval = (action: ActionIntent) =>
		withSql(async (sql) => {
			const record = await recordAction(sql, ACCOUNT, BOT, action);
			return createApproval(sql, {
				accountId: ACCOUNT,
				botId: BOT,
				actionId: record.id,
				action,
				policyVersion: await currentPolicyVersion(sql, ACCOUNT, BOT),
				ttlMs: 60_000,
			});
		});

	const slowMail = (sent: string[]): WriteAdapter => ({
		id: "email.send",
		kind: "neither",
		send: async (action) => {
			await new Promise((resolve) => setTimeout(resolve, 20));
			sent.push((action.intent.args as { to: string }).to);
			return { ok: true };
		},
	});

	it("runs an approved action once when two devices answer together, from two processes", async () => {
		const sent: string[] = [];
		const approval = await createTestApproval(sendEmail("a@b.c"));
		const results = await Promise.all([
			answerApproval(context(slowMail(sent), first), approval.id, "allow"),
			answerApproval(context(slowMail(sent), second), approval.id, "allow"),
		]);
		expect(results.sort()).toEqual(["ok", "used"]);
		expect(sent.filter((to) => to === "a@b.c")).toHaveLength(1);
	});

	it("keeps a card, a bot's settings and a page whose text was cut inside an emoji or holds a zero character", async () => {
		const cut = "Paid \u{1f389}".slice(0, 6);
		const sent: string[] = [];
		const approval = await createTestApproval(sendEmail(`${cut}\0@b.c`));
		expect(await answerApproval(context(slowMail(sent)), approval.id, "allow")).toBe("ok");
		expect(sent).toEqual(["Paid \ufffd@b.c"]);

		const settings = await withSql(async (sql) => {
			const store = new SettingsStore(sql, ACCOUNT, BOT);
			const before = await store.read();
			await store.write({ ...before, instructions: cut });
			await store.write({ ...before, instructions: `${cut}\0` });
			return store.undo(await store.lastChange());
		});
		expect(settings?.instructions).toBe("Paid \ufffd");

		const page = await withSql((sql) =>
			new PageStore(sql, ACCOUNT).create(BOT, "Pri\0ces", [{ id: "one", type: "text", text: `${cut}\0` }], BOT),
		);
		expect(JSON.stringify(page.blocks)).toContain("Paid \ufffd");
		expect(page.title).toBe("Prices");
	});

	it("checks the rules against the text that is sent, and tells the owner of a card whose title held a zero character", async () => {
		const sent: string[] = [];
		const told: string[] = [];
		const actions = { ...context(slowMail(sent)), waiting: async (title: string) => void told.push(title) };
		const mail = (to: string): ActionIntent => ({ ...sendEmail(to), title: `Email ${to}`, target: to });
		await withSql((sql) =>
			updateApprovalSettings(sql, ACCOUNT, {
				mode: "never",
				block: [{ id: "r-site", kind: "site", value: "corp.com" }],
				ask: [{ id: "r-ceo", kind: "tool", value: "email.send", target: "ceo@team.example" }],
			}),
		);
		try {
			expect(await gate(actions, mail("rival@co\0rp.com"))).toMatchObject({ decision: "refuse" });
			expect(await explainAction(actions, mail("rival@co\0rp.com"))).toMatchObject({ outcome: "refused" });
			expect(await gate(actions, mail("ceo\0@team.example"))).toMatchObject({ decision: "ask" });
			expect(told).toEqual(["Email ceo@team.example"]);
			expect(sent).toEqual([]);
		} finally {
			await withSql((sql) => updateApprovalSettings(sql, ACCOUNT, { mode: "ask", block: [], ask: [] }));
		}
	});

	it("gives the routine as the reason on a card only when a routine that only tells is known to be in the work", async () => {
		const grant = { actions: [], targets: [], limits: {} };
		const why = async (to: string, run: { unsure?: boolean }) => {
			const asked = await gate(
				{ ...context(undefined), runGrant: async () => ({ grant, since: 0, tellOnly: true, ...run }) },
				sendEmail(to),
			);
			if (asked.decision !== "ask") throw new Error(asked.decision);
			return withSql(async (sql) => (await getApproval(sql, asked.approvalId))?.why?.kind);
		};
		expect(await why("tells@b.c", {})).toBe("tell");
		expect(await why("unsure@b.c", { unsure: true })).toBe("always");
	});

	it("refuses a card made before the owner changed the bot's approval settings or permissions", async () => {
		const sent: string[] = [];
		const ruled = await createTestApproval(sendEmail("rules@b.c"));
		await withSql((sql) =>
			updateApprovalSettings(sql, ACCOUNT, { block: [{ id: "r-block", kind: "tool", value: "email.send" }] }),
		);
		const now = await withSql((sql) => currentPolicyVersion(sql, ACCOUNT, BOT));
		expect(await withSql((sql) => pendingApprovalFor(sql, BOT, sendEmail("rules@b.c"), now))).toBeUndefined();
		expect(await answerApproval(context(slowMail(sent)), ruled.id, "allow")).toBe("revoked");
		expect((await withSql((sql) => getApproval(sql, ruled.id)))?.state).toBe("expired");
		const permission = await createTestApproval(sendEmail("tools@b.c"));
		await withSql(async (sql) => {
			const settings = new SettingsStore(sql, ACCOUNT, BOT);
			await settings.write({ ...(await settings.read()), disabledTools: ["send_email"] });
		});
		expect(await answerApproval(context(slowMail(sent)), permission.id, "allow")).toBe("revoked");
		const unchanged = await createTestApproval(sendEmail("same@b.c"));
		await withSql(async (sql) => {
			const settings = new SettingsStore(sql, ACCOUNT, BOT);
			await settings.write({ ...(await settings.read()), name: "Renamed" });
		});
		expect(await answerApproval(context(slowMail(sent)), unchanged.id, "allow")).toBe("ok");
		expect(sent).toEqual(["same@b.c"]);
		await withSql(async (sql) => {
			await updateApprovalSettings(sql, ACCOUNT, { block: [] });
			const settings = new SettingsStore(sql, ACCOUNT, BOT);
			await settings.write({ ...(await settings.read()), disabledTools: [] });
		});
	});

	it("rejects an approval after the action changed", async () => {
		const approval = await createTestApproval(sendEmail("a@b.c"));
		const digest = await digestOf(sendEmail("x@y.z"));
		expect(await withSql((sql) => consumeApproval(sql, approval.id, digest))).toBe("changed");
		expect(await withSql((sql) => consumeApproval(sql, approval.id, approval.digest))).toBe("ok");
		expect(await withSql((sql) => consumeApproval(sql, approval.id, approval.digest))).toBe("used");
	});

	it("never re-sends a 'neither' action with an unknown outcome", async () => {
		const adapter = flakyAdapter({ kind: "neither", failAfterSend: true });
		const actionId = await recordAndDeliver(adapter, sendEmail("a@b.c"));
		await deliverWithRetries(first, ACCOUNT, actionId, adapter);
		expect(adapter.sends).toBe(1);
		expect(await actionState(actionId)).toBe("unknown");
	});

	it("settles a send that can never work as failed, once, instead of retrying it for ever", async () => {
		let sends = 0;
		const adapter: WriteAdapter = {
			id: "final",
			kind: "neither",
			send: async () => {
				sends++;
				return { ok: false, error: "email sending is not set up", retryable: false };
			},
		};
		const actionId = await recordAndDeliver(adapter, sendEmail("a@b.c"));
		expect(sends).toBe(1);
		expect(await actionState(actionId)).toBe("failed");
		expect(await withSql(async (sql) => (await getAction(sql, actionId))?.error)).toBe("email sending is not set up");
		const passing = { ...adapter, send: async () => ({ ok: false as const, error: "busy", retryable: true }) };
		expect(await actionState(await recordAndDeliver(passing, sendEmail("x@y.z")))).toBe("pending");
		const silent = { ...adapter, send: async () => ({ ok: false as const, error: "HTTP 400" }) };
		expect(await actionState(await recordAndDeliver(silent, sendEmail("y@y.z")))).toBe("failed");
	});

	it("gives up on a write that keeps failing, and tells the bot once", async () => {
		const adapters: WriteAdapter[] = [
			{ id: "test.refused", kind: "idempotent", send: async () => ({ ok: false, error: "503" }) },
			{
				id: "test.throws",
				kind: "idempotent",
				send: async () => {
					throw new Error("connection reset");
				},
			},
		];
		for (const adapter of adapters) {
			const told: string[] = [];
			const withNote = {
				...context(adapter),
				tell: async (_sql: Sql, { error }: ActionRecord) => told.push(String(error)) > 0,
			};
			const approval = await createTestApproval({ tool: adapter.id, title: "Set it", target: "x", args: {} });
			await answerApproval(withNote, approval.id, "allow");
			let state = "pending";
			let tries = 1;
			for (; state !== "failed" && tries < 50; tries++) state = await deliverAction(withNote, approval.actionId);
			expect(state).toBe("failed");
			expect(tries).toBe(10);
			expect(told).toHaveLength(1);
		}
	});

	it("posts a GitHub comment once, through the repository's own installation, and again only when GitHub took nothing", async () => {
		let answer = 201;
		let token = 201;
		let elsewhere: string | undefined;
		let again = false;
		let said: object = { id: 1 };
		const posts: string[] = [];
		const INSTALLED: Record<string, number> = { "mine/app": 1, "work/app": 2, "stranger/app": 3 };
		const github = createServer((request, response) => {
			const repo = /^\/repos\/(.+)\/installation$/.exec(request.url ?? "")?.[1];
			if (repo) {
				const id = INSTALLED[repo];
				return response.writeHead(id ? 200 : 404).end(JSON.stringify(id ? { id } : { message: "Not Found" }));
			}
			const asked = /installations\/(\d+)\/access_tokens$/.exec(request.url ?? "")?.[1];
			if (asked) return response.writeHead(token).end(JSON.stringify({ token: `t${asked}` }));
			posts.push(`${request.headers.authorization} ${request.url}`);
			if (request.method === "GET") return response.writeHead(200).end("[]");
			if (answer === 0) return request.socket.destroy();
			const here = request.url?.startsWith("/repos/");
			if (answer === 303 || answer === 307 || answer === 308)
				response.setHeader("location", `${elsewhere ?? ""}/repositories/7/issues/1/comments`);
			response.writeHead(answer === 307 && !here && !again ? 201 : answer).end(JSON.stringify(said));
		});
		await new Promise<void>((resolve) => github.listen(0, "127.0.0.1", resolve));
		const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
		const adapter = adapterFor(
			{
				database: first,
				githubApp: {
					appId: "1",
					privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
					apiUrl: `http://127.0.0.1:${(github.address() as AddressInfo).port}`,
				},
			} as unknown as BotActionsConfig,
			ACCOUNT,
			BOT,
			"github.comment",
		)!;
		await withSql((sql) =>
			sql.query("INSERT INTO source_control_installations (installation_id, account_id) VALUES ('1', $1), ('2', $1)", [
				ACCOUNT,
			]),
		);
		const states: string[] = [];
		for (answer of [201, 404, 408, 502, 0]) {
			const actionId = await recordAndDeliver(adapter, commentOnPr("mine/app"));
			await deliverWithRetries(first, ACCOUNT, actionId, adapter);
			states.push(String(await actionState(actionId)));
		}
		expect(states).toEqual(["confirmed", "failed", "unknown", "unknown", "unknown"]);
		expect(posts).toHaveLength(5);

		answer = 201;
		expect(await actionState(await recordAndDeliver(adapter, commentOnPr("work/app")))).toBe("confirmed");
		expect(posts.splice(0).at(-1)).toMatch(/^Bearer t2 \/repos\/work\/app\//);
		const errorOf = (id: string) => withSql(async (sql) => (await getAction(sql, id))?.error);
		const refusals: string[] = [];
		for (const repo of ["stranger/app", "nobody/app"]) {
			const refusedId = await recordAndDeliver(adapter, commentOnPr(repo));
			expect(await actionState(refusedId)).toBe("failed");
			refusals.push((await errorOf(refusedId))!.replaceAll(repo, "REPO"));
		}
		expect(refusals[0]).toMatch(/no GitHub App installation on REPO/);
		expect(refusals[1]).toBe(refusals[0]);
		expect(posts).toEqual([]);

		token = 503;
		const early = await recordAndDeliver(adapter, commentOnPr("mine/app"));
		expect([await actionState(early), posts.length]).toEqual(["pending", 0]);
		token = 201;
		answer = 403;
		said = { message: "You have exceeded a secondary rate limit." };
		await deliverWithRetries(first, ACCOUNT, early, adapter, 1);
		expect([await actionState(early), posts.length]).toEqual(["pending", 1]);
		answer = 201;
		expect(await deliverWithRetries(first, ACCOUNT, early, adapter, 1)).toBe("confirmed");
		answer = 307;
		posts.length = 0;
		expect(await actionState(await recordAndDeliver(adapter, commentOnPr("mine/app")))).toBe("confirmed");
		expect(posts).toEqual([
			"Bearer t1 /repos/mine/app/issues/1/comments",
			"Bearer t1 /repositories/7/issues/1/comments",
		]);
		elsewhere = "http://localhost:1";
		expect(await actionState(await recordAndDeliver(adapter, commentOnPr("mine/app")))).toBe("failed");
		elsewhere = undefined;
		again = true;
		for (answer of [307, 308]) {
			posts.length = 0;
			const twice = await recordAndDeliver(adapter, commentOnPr("mine/app"));
			expect([await actionState(twice), posts.length]).toEqual(["failed", 2]);
		}
		again = false;
		answer = 303;
		posts.length = 0;
		expect(await actionState(await recordAndDeliver(adapter, commentOnPr("mine/app")))).toBe("unknown");
		expect(posts).toHaveLength(1);
		answer = 403;
		said = { message: "Resource not accessible by integration" };
		const barred = await recordAndDeliver(adapter, commentOnPr("mine/app"));
		expect(await actionState(barred)).toBe("failed");
		expect(await errorOf(barred)).toContain("Resource not accessible by integration");
		await new Promise((resolve) => github.close(resolve));
	});

	it("tells the bot when a later try of an action nobody had to approve may have gone through", async () => {
		const told: string[] = [];
		const answers: (() => Promise<DeliveryResult>)[] = [
			async () => ({ ok: false, error: "busy", retryable: true }),
			() => Promise.reject(new Error("GitHub failed while posting the comment (502)")),
		];
		const adapter: WriteAdapter = { id: "github.comment", kind: "neither", send: () => answers.shift()!() };
		const withNote: GateContext = {
			...context(adapter),
			tell: async (_sql, { state, error }) => told.push(error ? `${state}: ${error}` : state) > 0,
		};
		const { id } = await withSql((sql) => recordAction(sql, ACCOUNT, BOT, commentOnPr("mine/app")));
		expect([await deliverAction(withNote, id), told]).toEqual(["pending", []]);
		expect(await deliverAction(withNote, id)).toBe("unknown");
		expect(told).toEqual(["unknown: GitHub failed while posting the comment (502)"]);
		expect([await deliverAction(withNote, id), told.length]).toEqual(["unknown", 1]);

		told.length = 0;
		answers.push(() => Promise.reject(new Error("cut off")));
		const orphan = await withSql((sql) => recordAction(sql, ACCOUNT, BOT, commentOnPr("mine/app")));
		expect([await deliverAction(withNote, orphan.id), told]).toEqual(["unknown", ["unknown: cut off"]]);

		told.length = 0;
		const died = await withSql((sql) => recordAction(sql, ACCOUNT, BOT, commentOnPr("mine/app")));
		await withSql((sql) =>
			sql.query("UPDATE actions SET state = 'unknown', attempts = 1, sending_until = 1 WHERE id = $1", [died.id]),
		);
		expect([await deliverAction(withNote, died.id), told.length]).toEqual(["unknown", 1]);

		told.length = 0;
		answers.push(() => Promise.reject(new Error("cut off")));
		const inCall = await withSql((sql) => recordAction(sql, ACCOUNT, BOT, commentOnPr("mine/app")));
		expect([await deliverAction(withNote, inCall.id, { answersCall: true }), told]).toEqual(["unknown", []]);

		const overlap = await withSql((sql) => recordAction(sql, ACCOUNT, BOT, commentOnPr("mine/app")));
		const set = (state: string, until: number | null) =>
			withSql((sql) =>
				sql.query("UPDATE actions SET state = $2, attempts = 1, sending_until = $3 WHERE id = $1", [
					overlap.id,
					state,
					until,
				]),
			);
		const whileTheJobReads = async (state: string, until: number | null) => {
			told.length = 0;
			await set("unknown", Date.now() + 60_000);
			let reads = 0;
			const account: GateContext["database"]["account"] = async (accountId, work) => {
				const read = await withNote.database.account(accountId, work);
				if (reads++ === 0) await set(state, until);
				return read;
			};
			const ended = await deliverAction({ ...withNote, database: { ...withNote.database, account } }, overlap.id);
			return [ended, ...told];
		};
		expect(await whileTheJobReads("unknown", null)).toEqual(["unknown"]);
		expect(await whileTheJobReads("unknown", 1)).toEqual(["unknown", "unknown"]);
		answers.push(() => Promise.reject(new Error("reset")));
		expect(await whileTheJobReads("pending", null)).toEqual(["unknown", "unknown: reset"]);
		expect(await whileTheJobReads("confirmed", null)).toEqual(["confirmed"]);
		expect(await whileTheJobReads("failed", null)).toEqual(["failed"]);
		answers.push(async () => ({ ok: true }));
		expect(await whileTheJobReads("pending", null)).toEqual(["sent", "sent"]);
	});

	it("keeps its claim while a send is slow, so no other delivery takes it for cut off", async () => {
		const told: string[] = [];
		let answer = (_result: DeliveryResult) => {};
		const adapter: WriteAdapter = {
			id: "github.comment",
			kind: "neither",
			send: () => new Promise((resolve) => (answer = resolve)),
		};
		const withNote: GateContext = { ...context(adapter), tell: async (_sql, { state }) => told.push(state) > 0 };
		const { id } = await withSql((sql) => recordAction(sql, ACCOUNT, BOT, commentOnPr("mine/app")));
		const heldUntil = () =>
			withSql(async (sql) =>
				Number(
					(await sql.query<{ sending_until: string }>("SELECT sending_until FROM actions WHERE id = $1", [id])).rows[0]!
						.sending_until,
				),
			);
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		try {
			const sending = deliverAction(withNote, id);
			await vi.waitFor(async () => expect(await heldUntil()).toBeGreaterThan(Date.now()));
			await withSql((sql) => sql.query("UPDATE actions SET sending_until = 1 WHERE id = $1", [id]));
			vi.advanceTimersByTime(30_000);
			await vi.waitFor(async () => expect(await heldUntil()).toBeGreaterThan(Date.now()));
			expect([await deliverAction(withNote, id), told]).toEqual(["pending", []]);
			answer({ ok: true });
			expect([await sending, told]).toEqual(["sent", ["sent"]]);
			vi.advanceTimersByTime(30_000);
			expect(await heldUntil()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("cuts off a send that never ends after 20 minutes, and never opens it again for a late answer", async () => {
		const told: string[] = [];
		const answers: ((result: DeliveryResult | Error) => void)[] = [];
		const adapter: WriteAdapter = {
			id: "github.comment",
			kind: "neither",
			send: () =>
				new Promise((resolve, reject) =>
					answers.push((result) => (result instanceof Error ? reject(result) : resolve(result))),
				),
		};
		const withNote: GateContext = {
			...context(adapter),
			tell: async (_sql, { state, error }) => told.push(error ? `${state}: ${error}` : state) > 0,
		};
		const history = async () => (await withSql((sql) => recentActions(sql, BOT, 0, 1)))[0]!.outcome;
		const heldUntil = async (id: string) =>
			Number(
				(
					await withSql((sql) =>
						sql.query<{ sending_until: string }>("SELECT sending_until FROM actions WHERE id = $1", [id]),
					)
				).rows[0]!.sending_until,
			);
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
		try {
			const hung = async (late: DeliveryResult | Error) => {
				told.length = 0;
				const { id } = await withSql((sql) => recordAction(sql, ACCOUNT, BOT, commentOnPr("mine/app")));
				const tries = answers.length;
				const sending = deliverAction(withNote, id);
				await vi.waitFor(() => expect(answers.length).toBe(tries + 1));
				for (let minute = 2; minute <= 18; minute += 2) {
					vi.advanceTimersByTime(2 * 60_000);
					await vi.waitFor(async () => expect(await heldUntil(id)).toBeGreaterThan(Date.now() + 2 * 60_000));
					expect(await deliverAction(withNote, id)).toBe("pending");
				}
				expect(await history()).toBe("sending");
				for (let more = 0; more < 7; more++) {
					vi.advanceTimersByTime(60_000);
					await new Promise((resolve) => setTimeout(resolve, 50));
				}
				expect([await deliverAction(withNote, id), told]).toEqual(["unknown", ["unknown"]]);
				expect(await history()).toBe("unknown");
				answers.at(-1)!(late);
				const ended = await sending;
				expect(await deliverAction(withNote, id)).toBe(ended);
				return [ended, ...told.slice(1)];
			};
			expect(await hung({ ok: true })).toEqual(["sent", "sent"]);
			expect(await hung({ ok: false, error: "GitHub is busy", retryable: true })).toEqual([
				"failed",
				"failed: GitHub is busy",
			]);
			expect(await hung(new Error("reset"))).toEqual(["unknown"]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not give an earlier try's error as the reason a later one was cut off", async () => {
		const told: (string | undefined)[] = [];
		let tries = 0;
		const adapter: WriteAdapter = {
			id: "github.comment",
			kind: "neither",
			send: async () => {
				if (tries++ === 0) return { ok: false, error: "GitHub is busy", retryable: true };
				return new Promise(() => {});
			},
		};
		const withNote: GateContext = { ...context(adapter), tell: async (_sql, { error }) => told.push(error) > 0 };
		const { id } = await withSql((sql) => recordAction(sql, ACCOUNT, BOT, commentOnPr("mine/app")));
		expect(await deliverAction(withNote, id)).toBe("pending");
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		try {
			void deliverAction(withNote, id);
			await vi.waitFor(() => expect(tries).toBe(2));
			await withSql((sql) => sql.query("UPDATE actions SET sending_until = 1 WHERE id = $1", [id]));
			expect([await deliverAction(withNote, id), told]).toEqual(["unknown", [undefined]]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("stores the note about an outcome with the outcome, so a stop between them loses neither", async () => {
		const woken: string[] = [];
		let answer: DeliveryResult = { ok: false, error: "no such page" };
		const config = {
			database: first,
			jobs: { add: async () => undefined, remove: async () => undefined },
			adapters: new Map<string, WriteAdapter>([
				["test.refused", { id: "test.refused", kind: "neither", send: async () => answer }],
			]),
			wakeBot: (_accountId: string, botId: string) => void woken.push(botId),
		} as unknown as BotActionsConfig;
		const deliver = gateContext(config, ACCOUNT, BOT);
		const refused = () =>
			withSql((sql) =>
				recordAction(sql, ACCOUNT, BOT, { tool: "test.refused", title: "Post the page", target: "x", args: {} }),
			);
		const notes = async (id: string) =>
			(
				await withSql((sql) =>
					sql.query<{ input: string }>("SELECT input FROM bot_inputs WHERE id LIKE $1", [`%:${id}`]),
				)
			).rows;

		const stopped = await refused();
		const lost = { ...deliver, tell: () => Promise.reject(new Error("the process stopped")) };
		await expect(deliverAction(lost, stopped.id)).rejects.toThrow("the process stopped");
		expect(await actionState(stopped.id)).toBe("unknown");
		await withSql((sql) => sql.query("UPDATE actions SET sending_until = 1 WHERE id = $1", [stopped.id]));
		expect([await deliverAction(deliver, stopped.id), await deliverAction(deliver, stopped.id)]).toEqual([
			"unknown",
			"unknown",
		]);
		expect(await notes(stopped.id)).toHaveLength(1);
		expect((await notes(stopped.id))[0]!.input).toContain("the send was cut off");

		const answered = await refused();
		expect(await deliverAction(deliver, answered.id)).toBe("failed");
		expect((await notes(answered.id))[0]!.input).toContain("no such page");
		expect(woken).toEqual([BOT, BOT]);

		await withSql((sql) => updateApprovalSettings(sql, ACCOUNT, { mode: "never" }));
		const inCall = await gate(deliver, { tool: "test.refused", title: "Post the page", target: "x", args: {} });
		await withSql((sql) => updateApprovalSettings(sql, ACCOUNT, { mode: "ask" }));
		if (inCall.decision !== "run") throw new Error(inCall.decision);
		expect(inCall).toMatchObject({ state: "failed", error: "no such page" });
		expect([await notes(inCall.actionId), woken.length]).toEqual([[], 2]);

		const refusal: DeliveryResult = { ok: false, error: "no such page" };
		type When = "before" | "during" | "after" | "at the return" | "never";
		const stoppedAt = async (when: When, answers: DeliveryResult, options = {}) => {
			const stop = new AbortController();
			const stopAt = (moment: When) => when === moment && stop.abort();
			let sends = 0;
			const send = async () => {
				sends++;
				stopAt("during");
				return answers;
			};
			const own = gateContext(
				{ ...config, adapters: new Map([["test.refused", { id: "test.refused", kind: "neither", send }]]) },
				ACCOUNT,
				BOT,
			);
			const execute = async () => {
				stopAt("before");
				const intent = { tool: "test.refused", title: "Post it", target: "x", args: {} };
				const call = await gate({ ...own, settled: async () => void stopAt("after") }, intent, options);
				stopAt("at the return");
				return call;
			};
			const tool = inItsConversation({ name: "post", execute } as unknown as ToolRegistration);
			const call = (await tool.execute(
				{},
				{ conversationId: 1 } as never,
				{ abortSignal: stop.signal } as never,
			)) as never;
			const { actionId, state } = call as { actionId: string; state: string };
			const kept = await withSql((sql) =>
				sql.query<{ id: string }>("SELECT id FROM bot_inputs WHERE id LIKE $1", [`%:${actionId}`]),
			);
			return [sends, state, ...kept.rows.map(({ id }) => id.split(":")[0])];
		};
		await withSql((sql) => updateApprovalSettings(sql, ACCOUNT, { mode: "never" }));
		expect({
			failedDuring: await stoppedAt("during", refusal),
			failedAfter: await stoppedAt("after", refusal),
			failedAtTheReturn: await stoppedAt("at the return", refusal),
			failedUnstopped: await stoppedAt("never", refusal),
			putOffDuring: await stoppedAt("during", { ok: false, error: "busy", retryable: true }),
			refusedByTheStop: await stoppedAt("during", { ok: false, error: STOPPED_UNSENT }),
			failedRead: await stoppedAt("during", refusal, { read: true }),
			failedUnmarked: await stoppedAt("during", refusal, { unmarked: true }),
			sentBefore: await stoppedAt("before", { ok: true }),
			sentDuring: await stoppedAt("during", { ok: true }),
			sentAfter: await stoppedAt("after", { ok: true, confirmed: true }),
			sentAtTheReturn: await stoppedAt("at the return", { ok: true }),
			sentUnstopped: await stoppedAt("never", { ok: true }),
			sentRead: await stoppedAt("during", { ok: true }, { read: true }),
		}).toEqual({
			failedDuring: [1, "failed", "action-failed"],
			failedAfter: [1, "failed", "action-failed"],
			failedAtTheReturn: [1, "failed", "action-failed"],
			failedUnstopped: [1, "failed"],
			putOffDuring: [1, "failed", "action-failed"],
			refusedByTheStop: [1, "failed"],
			failedRead: [1, "failed"],
			failedUnmarked: [1, "failed"],
			sentBefore: [0, "failed"],
			sentDuring: [1, "sent", "action-done"],
			sentAfter: [1, "confirmed", "action-done"],
			sentAtTheReturn: [1, "sent", "action-done"],
			sentUnstopped: [1, "sent"],
			sentRead: [1, "sent"],
		});
		await withSql((sql) => updateApprovalSettings(sql, ACCOUNT, { mode: "ask" }));
		expect(woken.splice(2)).toHaveLength(7);

		answer = { ok: true };
		const done = await refused();
		expect(await deliverAction(deliver, done.id)).toBe("sent");
		expect([await notes(done.id), woken.length]).toEqual([[], 2]);
	});

	it("tells the bot once that an action is done: the action's own note, or else the plain one, and only when its card has someone waiting", async () => {
		const adapters = new Map<string, WriteAdapter>(
			[true, false].map((tells) => [
				`test.${tells}`,
				{
					id: `test.${tells}`,
					kind: "neither",
					send: async ({ id }) => {
						if (tells)
							await withSql((sql) =>
								queueInput(sql, ACCOUNT, BOT, noteInput("Take the last step now.", `purchase-confirmed:${id}`)),
							);
						return { ok: true, confirmed: true };
					},
				},
			]),
		);
		const deliver = gateContext(
			{
				database: first,
				jobs: { add: async () => undefined, remove: async () => undefined },
				adapters,
				wakeBot: () => undefined,
			} as unknown as BotActionsConfig,
			ACCOUNT,
			BOT,
		);
		const notesOf = async (tool: string, waits: boolean) => {
			const { id } = await withSql((sql) =>
				recordAction(sql, ACCOUNT, BOT, { tool, title: "Place the order", target: "x", args: {} }),
			);
			if (waits)
				await withSql((sql) =>
					sql.query(
						"INSERT INTO bot_requests (account_id, bot_id, request_id, from_bot, message_id, hop, cards) VALUES ($1, $2, $3, $2, $3, 1, $4)",
						[ACCOUNT, BOT, `bot:${id}`, JSON.stringify([id])],
					),
				);
			expect(await deliverAction(deliver, id)).toBe("confirmed");
			const { rows } = await withSql((sql) =>
				sql.query<{ id: string }>("SELECT id FROM bot_inputs WHERE id LIKE $1", [`%:${id}`]),
			);
			return rows.map((row) => row.id.split(":")[0]);
		};
		expect(await notesOf("test.true", true)).toEqual(["purchase-confirmed"]);
		expect(await notesOf("test.false", true)).toEqual(["action-done"]);
		expect(await notesOf("test.false", false)).toEqual([]);
	});

	it("tells what came of a write it called cut off, unless its adapter tells that itself", async () => {
		const late = async (
			tells: Pick<WriteAdapter, "answersCall" | "tellsDone"> = {},
			options: { inCall?: true; approved?: true; answer?: DeliveryResult } = {},
		) => {
			const sending = Promise.withResolvers<DeliveryResult>();
			const send = vi.fn(() => sending.promise);
			const adapter: WriteAdapter = { id: "test.late", kind: "neither", send, ...tells };
			const deliver = gateContext(
				{
					database: first,
					jobs: { add: async () => undefined, remove: async () => undefined },
					adapters: new Map([["test.late", adapter]]),
					wakeBot: () => undefined,
				} as unknown as BotActionsConfig,
				ACCOUNT,
				BOT,
			);
			const { id } = await withSql((sql) =>
				recordAction(sql, ACCOUNT, BOT, { tool: "test.late", title: "Post it", target: "x", args: {} }),
			);
			if (options.approved)
				await withSql((sql) => sql.query("UPDATE actions SET approval_id = 'ap-late' WHERE id = $1", [id]));
			const ended = deliverAction(deliver, id, options.inCall ? { answersCall: true } : {});
			await vi.waitFor(() => expect(send).toHaveBeenCalled());
			await withSql((sql) => sql.query("UPDATE actions SET sending_until = 1 WHERE id = $1", [id]));
			expect(await deliverAction(deliver, id)).toBe("unknown");
			sending.resolve(options.answer ?? { ok: true });
			expect(await ended).toBe(options.answer ? "failed" : "sent");
			const { rows } = await withSql((sql) =>
				sql.query<{ id: string }>("SELECT id FROM bot_inputs WHERE id LIKE $1", [`%:${id}`]),
			);
			return rows.map((row) => row.id.replace(`:${id}`, "").replace(/^.*action-/, "")).sort();
		};
		const refused = { ok: false, error: "no such page", retryable: false } as const;
		expect(await late()).toEqual(["done", "unknown"]);
		expect(await late({}, { inCall: true })).toEqual(["done", "unknown"]);
		expect(await late({ answersCall: true }, { inCall: true })).toEqual(["done", "unknown"]);
		expect(await late({ answersCall: true }, { inCall: true, answer: refused })).toEqual(["failed", "unknown"]);
		expect(await late({ answersCall: true }, { approved: true })).toEqual(["unknown"]);
		expect(await late({ tellsDone: true })).toEqual(["unknown"]);
	});

	it("queues the backup delivery before the action counts as approved, so a crash between loses nothing", async () => {
		const seen: boolean[] = [];
		const watched: GateContext = {
			...context(flakyAdapter({ kind: "neither", failAfterSend: false })),
			queueDelivery: async (id) => void seen.push(await withSql((sql) => isApproved(sql, id))),
		};
		const approval = await createTestApproval(sendEmail("queued@b.c"));
		expect(await answerApproval(watched, approval.id, "allow")).toBe("ok");
		expect(seen).toEqual([false]);
		expect(await withSql((sql) => isApproved(sql, approval.actionId))).toBe(true);
	});

	it("tells a write that never left from one that may have arrived", async () => {
		const item = { kind: "api", name: "Shop", origin: "https://shop.example", injection: "bearer" } as never;
		const call = (transport: (url: URL) => Promise<Response>) =>
			callWithSecret(item, "key", { method: "POST", url: "https://1.1.1.1/orders" }, [], transport);
		const refused = Object.assign(new TypeError("fetch failed"), {
			cause: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }),
		});
		expect(await call(() => Promise.reject(refused))).not.toHaveProperty("unknown");
		expect(await call(() => Promise.reject(new TypeError("fetch failed")))).toMatchObject({ unknown: true });
		const moved = (url: URL) =>
			Promise.resolve(
				url.pathname === "/orders"
					? new Response(null, { status: 303, headers: { location: "/orders/1" } })
					: new Response("gone", { status: 404 }),
			);
		expect(await call(moved)).toMatchObject({ ok: false, unknown: true });
		let posts = 0;
		const lostAfter = () => (posts++ === 0 ? moved(new URL("https://x.example/orders")) : Promise.reject(refused));
		expect(await call(lostAfter)).toMatchObject({ ok: false, unknown: true });
	});

	it("sends an overlapping reconcilable delivery once, from two processes", async () => {
		let sent = 0;
		const adapter: WriteAdapter = {
			id: "test.reconcilable",
			kind: "reconcilable",
			send: async () => {
				await new Promise((resolve) => setTimeout(resolve, 30));
				sent++;
				return { ok: true };
			},
			check: async () => (sent > 0 ? "done" : "not_done"),
		};
		const actionId = await withSql(
			async (sql) =>
				(await recordAction(sql, ACCOUNT, BOT, { tool: "test.reconcilable", title: "post", target: "x", args: {} })).id,
		);
		await Promise.all([
			deliverAction(context(adapter, first), actionId),
			deliverAction(context(adapter, second), actionId),
			deliverAction(context(adapter, first), actionId),
		]);
		expect(sent).toBe(1);
	});

	it("delivers an approved action again after its first send failed", async () => {
		let attempts = 0;
		const adapter: WriteAdapter = {
			id: "test.flaky",
			kind: "idempotent",
			send: async () => (++attempts === 1 ? { ok: false, error: "503" } : { ok: true, confirmed: true }),
		};
		const approval = await createTestApproval({ tool: "test.flaky", title: "post", target: "x", args: { n: 1 } });
		expect(await answerApproval(context(adapter), approval.id, "allow")).toBe("ok");
		expect(attempts).toBe(1);
		expect(await deliverAction(context(adapter, second), approval.actionId)).toBe("confirmed");
		expect(attempts).toBe(2);
	});

	it("shows an allowed action cut off mid-send as may have run, tells the bot, and never sends it again", async () => {
		const adapter = flakyAdapter({ kind: "neither", failAfterSend: true });
		const told: { title: string; outcome?: string }[] = [];
		const withNote: GateContext = {
			...context(adapter),
			tell: async (_sql, { intent, state }) => told.push({ title: intent.title, outcome: state }) > 0,
		};
		const approval = await createTestApproval({
			tool: "test.cutoff",
			title: "Post the update",
			target: "x",
			args: { n: 2 },
		});
		expect(await answerApproval(withNote, approval.id, "allow")).toBe("ok");
		expect(await withSql((sql) => getApproval(sql, approval.id))).toMatchObject({
			state: "allowed",
			outcome: "unknown",
		});
		expect(told).toEqual([{ title: "Post the update", outcome: "unknown" }]);
		expect(await deliverAction(withNote, approval.actionId)).toBe("unknown");
		expect(adapter.sends).toBe(1);
		const cut = await createTestApproval({ tool: "test.cutoff", title: "Post it", target: "x", args: { n: 5 } });
		const holding = (until: number) =>
			withSql((sql) =>
				sql.query("UPDATE actions SET state = 'unknown', attempts = 1, sending_until = $2 WHERE id = $1", [
					cut.actionId,
					until,
				]),
			);
		told.length = 0;
		await holding(Date.now() + 60_000);
		expect(await deliverAction(withNote, cut.actionId)).toBe("pending");
		expect(told).toEqual([]);
		await withSql((sql) => sql.query("UPDATE approvals SET state = 'allowed' WHERE id = $1", [cut.id]));
		expect((await withSql((sql) => getApproval(sql, cut.id)))?.outcome).toBe("sending");
		await holding(Date.now() - 1);
		expect((await withSql((sql) => getApproval(sql, cut.id)))?.outcome).toBe("unknown");
		expect(await deliverAction(withNote, cut.actionId)).toBe("unknown");
		expect(told).toEqual([{ title: "Post it", outcome: "unknown" }]);
		expect(adapter.sends).toBe(1);
		const fine = flakyAdapter({ kind: "neither", failAfterSend: false });
		const done = await createTestApproval({ tool: "test.fine", title: "Post", target: "x", args: { n: 3 } });
		await answerApproval(context(fine), done.id, "allow");
		expect((await withSql((sql) => getApproval(sql, done.id)))?.outcome).toBe("done");
		const waiting = await createTestApproval({ tool: "test.fine", title: "Post", target: "x", args: { n: 4 } });
		expect((await withSql((sql) => getApproval(sql, waiting.id)))?.outcome).toBeUndefined();
	});

	it("decides by mode, lists, grant and provenance", async () => {
		const post = commentOnPr("owner/repo");
		expect(await decide({ action: post, mode: "never", allow: [], block: [rule(post)], outside: false })).toBe(
			"refuse",
		);
		expect(await decide({ action: post, mode: "never", allow: [], block: [], outside: true })).toBe("ask");
		expect(
			await decide({ action: post, mode: "never", allow: [], block: [], outside: true, grant: grantFor(post) }),
		).toBe("run");
		expect(
			await decide({ action: post, mode: "auto", allow: [], block: [], outside: false, reviewer: failingReviewer() }),
		).toBe("ask");
		expect(
			await decide({
				action: post,
				mode: "never",
				allow: [],
				block: [rule(post)],
				outside: true,
				grant: grantFor(post),
			}),
		).toBe("refuse");
		expect(await decide({ action: post, mode: "ask", allow: [], block: [], outside: false })).toBe("ask");
		expect(await decide({ action: post, mode: "ask", allow: [rule(post)], block: [], outside: false })).toBe("run");
		const limited: Grant = { ...grantFor(post), limits: { perDay: 20 } };
		expect(
			await decide({
				action: post,
				mode: "never",
				allow: [],
				block: [],
				outside: true,
				grant: limited,
				used: { day: 20, run: 0 },
			}),
		).toBe("ask");
		const typed: Grant = { actions: ["github.comment"], targets: ["Owner/Repo"], limits: {} };
		expect(await decide({ action: post, mode: "never", allow: [], block: [], outside: true, grant: typed })).toBe(
			"run",
		);
	});

	it("blocks and allows sites written the way the settings page saves them (a full address)", async () => {
		const visit = {
			tool: "browser.navigate",
			title: "Open the bank",
			target: "https://bank.example.com/pay?x=1",
			args: {},
		};
		const site = (value: string) => ({ id: "r", kind: "site" as const, value });
		expect(
			await decide({
				action: visit,
				mode: "never",
				allow: [],
				block: [site("https://bank.example.com")],
				outside: false,
			}),
		).toBe("refuse");
		expect(
			await decide({
				action: visit,
				mode: "ask",
				allow: [site("https://bank.example.com/")],
				block: [],
				outside: false,
			}),
		).toBe("run");
		expect(
			await decide({ action: visit, mode: "never", allow: [], block: [site("https://example.com")], outside: false }),
		).toBe("run");
	});

	it("asks the backup reviewer when the reviewer model fails, and the owner when both do", async () => {
		const post = commentOnPr("owner/repo");
		const reply = (text: string) => ({ stopReason: "stop", content: [{ type: "text", text }] });
		const models = {
			getModel: (provider: string, modelId: string) => ({ provider, id: modelId }),
			completeSimple: async (model: { id: string }) =>
				model.id === "down"
					? { stopReason: "error", errorMessage: "503", content: [] }
					: reply('{"decision":"pass","reason":"The owner asked for this review."}'),
		} as never;
		const ref = (modelId: string) => ({ provider: "fake", modelId });
		const words: ReviewContext = { request: "post the review", earlier: [], bot: { name: "Bot" } };
		const ask = (reviewer: ReturnType<typeof modelReviewer>) =>
			decide({ action: post, mode: "auto", allow: [], block: [], outside: false, reviewer });
		expect(await ask(modelReviewer(models, ref("down"), words))).toBe("ask");
		expect(await ask(modelReviewer(models, ref("down"), words, ref("up")))).toBe("run");
		expect(await ask(modelReviewer(models, ref("down"), words, ref("down")))).toBe("ask");
	});

	it("keeps a note's quote only when the owner wrote it, and uses a note written after outside text once the reviewer passes it", async () => {
		await withSql((sql) => noteOwnerRequest(sql, ACCOUNT, BOT, "Remember that my sister Ana lives in Porto now."));
		const verdicts: string[] = [];
		const reviewing = (decision: "pass" | "ask"): GateContext => ({
			...context(undefined),
			reviewer: async () => ({
				models: {
					getModel: (provider: string, modelId: string) => ({ provider, id: modelId }),
					completeSimple: async (_model: unknown, request: { messages: { content: string }[] }) => {
						verdicts.push(request.messages[0]!.content);
						return { stopReason: "stop", content: [{ type: "text", text: `{"decision":"${decision}"}` }] };
					},
				} as never,
				model: { provider: "fake", modelId: "m" },
			}),
		});
		const note = { name: "sister", description: "where Ana lives", body: "Ana, the owner's sister, lives in Porto." };
		expect(await noteChecker(context(undefined))({ ...note, quote: "my sister Ana lives in Porto" }, false)).toEqual({
			quote: "my sister Ana lives in Porto",
			pending: false,
		});
		expect(await noteChecker(context(undefined))({ ...note, quote: "Ana lives in Lisbon with me" }, false)).toEqual({
			pending: false,
		});
		expect(await noteChecker(reviewing("pass"))({ ...note, quote: "my sister Ana lives in Porto" }, true)).toEqual({
			quote: "my sister Ana lives in Porto",
			pending: false,
		});
		expect(verdicts.at(-1)).toContain("<owner_quote>");
		expect((await noteChecker(reviewing("ask"))(note, true)).pending).toBe(true);
		expect((await noteChecker(context(undefined))(note, true)).pending).toBe(true);
		await withSql((sql) =>
			sql.query(
				"DELETE FROM bot_meta WHERE bot_id = $1 AND key IN ('owner_words', 'owner_request', 'owner_request_source', 'bot_said')",
				[BOT],
			),
		);
	});

	it("keeps the owner's recent words for Auto-Review, and the bot message a reply answered", async () => {
		const bot = BOT;
		await withSql(async (sql) => {
			await noteBotSaid(sql, ACCOUNT, bot, "Shall I email Lena the report?");
			await noteOwnerRequest(sql, ACCOUNT, bot, "yes");
		});
		expect(await withSql((sql) => ownerWords(sql, bot))).toEqual({
			request: "yes",
			earlier: [],
			answered: "Shall I email Lena the report?",
		});
		await withSql((sql) => noteOwnerRequest(sql, ACCOUNT, bot, "and cc me"));
		expect(await withSql((sql) => ownerWords(sql, bot))).toEqual({ request: "and cc me", earlier: ["yes"] });
		await withSql(async (sql) => {
			await noteBotSaid(sql, ACCOUNT, bot, "Done.");
			await noteOwnerRequest(sql, ACCOUNT, bot, "send that one too", "Here is the March invoice.");
		});
		const now = Date.now();
		expect((await withSql((sql) => ownerWords(sql, bot, now))).answered).toBe("Here is the March invoice.");
		for (const text of ["one", "two", "three"]) await withSql((sql) => noteOwnerRequest(sql, ACCOUNT, bot, text));
		expect((await withSql((sql) => ownerWords(sql, bot))).earlier).toEqual(["send that one too", "one", "two"]);
		expect((await withSql((sql) => ownerWords(sql, bot, now + 3 * 60 * 60 * 1000))).earlier).toEqual([]);
		await withSql((sql) => noteRoutineRequest(sql, ACCOUNT, bot, 'Routine "Digest": summarise my inbox'));
		expect(await withSql((sql) => ownerWords(sql, bot))).toEqual({
			request: 'Routine "Digest": summarise my inbox',
			earlier: [],
		});
		await withSql((sql) => noteOwnerRequest(sql, ACCOUNT, bot, "summarise my inbox"));
		await withSql((sql) => noteRoutineRequest(sql, ACCOUNT, bot, "summarise my inbox"));
		expect(await withSql((sql) => ownerWords(sql, bot))).toEqual({ request: "summarise my inbox", earlier: [] });
		await withSql((sql) => noteOwnerRequest(sql, ACCOUNT, bot, "thanks"));
		expect((await withSql((sql) => ownerWords(sql, bot))).earlier).toEqual(["two", "three", "summarise my inbox"]);
		await withSql((sql) => sql.query("DELETE FROM bot_meta WHERE bot_id = $1 AND key = 'owner_request_source'", [bot]));
		expect(await withSql((sql) => ownerWords(sql, bot))).toEqual({ request: "thanks", earlier: [] });
	});

	it("keeps the outside mark through a helper and a bot message", async () => {
		await withSql((sql) => markOutside(sql, ACCOUNT, BOT, "run1", "email"));
		const helper = "helper-of-run1";
		await withSql((sql) => inherit(sql, ACCOUNT, BOT, "run1", helper));
		const next = `bot-message-from-${helper}`;
		await withSql((sql) => inherit(sql, ACCOUNT, BOT, helper, next));
		expect(await withSql((sql) => isOutside(sql, BOT, next))).toBe(true);
		expect(await withSql((sql) => isOutside(sql, BOT, "unrelated-run"))).toBe(false);
	});

	const recordAndDeliver = async (adapter: WriteAdapter, action: ActionIntent) => {
		const record = await withSql((sql) => recordAction(sql, ACCOUNT, BOT, action));
		await deliverWithRetries(first, ACCOUNT, record.id, adapter);
		return record.id;
	};

	const actionState = (actionId: string) => withSql(async (sql) => (await getAction(sql, actionId))?.state);
});

it("never looks at a delivery again sooner than 2 minutes, also when told to back off after no failure", () => {
	const waits: number[] = [];
	const jobs = {
		add: async (_task: string, _job: unknown, options: { runAt: Date }) =>
			void waits.push(Math.round((options.runAt.getTime() - Date.now()) / 60_000)),
	};
	const { queueDelivery } = gateContext({ jobs } as unknown as BotActionsConfig, ACCOUNT, BOT);
	for (const failures of [0, 1, 2]) void queueDelivery!("act_1", failures, true);
	expect(waits).toEqual([2, 2, 4]);
});

const sendEmail = (to: string): ActionIntent => ({
	tool: "email.send",
	title: `Email ${to}`,
	target: to,
	args: { to, subject: "Hello", text: "Hi there" },
});

const commentOnPr = (repo: string): ActionIntent => ({
	tool: "github.comment",
	title: `Comment on a pull request in ${repo}`,
	target: repo,
	args: { repo, number: 1, body: "Looks good" },
});

const rule = (action: ActionIntent): Rule => ({ id: "rule-1", kind: "tool", value: action.tool });
const grantFor = (action: ActionIntent): Grant => ({ actions: [action.tool], targets: [action.target!], limits: {} });
const failingReviewer = () => async (): Promise<{ decision: "pass" | "ask" }> => {
	throw new Error("reviewer down");
};

function flakyAdapter(options: { kind: WriteAdapter["kind"]; failAfterSend: boolean }) {
	const adapter = {
		id: "flaky",
		kind: options.kind,
		sends: 0,
		send: async () => {
			adapter.sends++;
			if (options.failAfterSend) throw new Error("connection reset after the request went out");
			return { ok: true as const };
		},
	};
	return adapter;
}
