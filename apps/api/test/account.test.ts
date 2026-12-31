import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { accountConnectors, deleteAccount, finishDeletion, sweepDeletions } from "@heygofer/adapters";
import { applyBilling } from "@heygofer/core/billing";
import { mintFeed } from "@heygofer/core/routines";
import { FakeComputerProvider } from "@heygofer/adapters/testing";
import { ACCOUNT_TABLES } from "@heygofer/core/account";
import { scopedDatabase } from "@heygofer/db";
import { testServerUrl } from "@heygofer/db/testing";
import type { Bot, SearchHit } from "@heygofer/protocol";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { accountWithBot, type ApiHarness, type Browser, browser, openApiHarness } from "./support/api-harness.ts";
import { testPasskey } from "./support/passkey.ts";

describe.skipIf(!testServerUrl)("account", () => {
	let harness: ApiHarness;
	let front = "";
	const machines = new Map<string, FakeComputerProvider>();

	beforeAll(async () => {
		harness = await openApiHarness();
		front = (
			await harness.start({
				idleMs: 30_000,
				computerProvider: (computer) => machines.get(computer) ?? machines.set(computer, new FakeComputerProvider()).get(computer)!,
			})
		).base;
	}, 180_000);

	afterAll(async () => {
		await harness?.close();
	});

	const json = async <T>(response: Response) => {
		if (!response.ok) throw new Error(`${response.status} ${await response.text()}`);
		return (await response.json()) as T;
	};

	it("registers a passkey, signs in with it once per challenge, and removes it", async () => {
		const { client, accountId } = await accountWithBot(front, "Keyholder");
		const passkey = await testPasskey();
		const { options } = await json<{ options: { challenge: string } }>(await client.post("/api/account/passkeys/options", {}));
		const added = await json<{ id: string; name: string }>(
			await client.post("/api/account/passkeys", { name: "Laptop", response: await passkey.register(options.challenge, harness.origin) }),
		);
		expect(added).toMatchObject({ id: passkey.id, name: "Laptop" });
		const methods = await json<{ passkeys: { id: string; name: string }[] }>(await client.get("/api/account/sign-in"));
		expect(methods.passkeys).toEqual([expect.objectContaining({ id: passkey.id, name: "Laptop" })]);
		expect((await client.post("/api/account/passkeys", { name: "Again", response: await passkey.register(options.challenge, harness.origin) })).status).toBe(400);

		const stranger = browser(front);
		const signIn = await json<{ challenge: string }>(await stranger.post("/auth/passkey/options", {}));
		const assertion = await passkey.assert(signIn.challenge, harness.origin);
		expect((await stranger.post("/auth/passkey", assertion)).status).toBe(200);
		expect((await json<{ id: string }>(await stranger.get("/api/account"))).id).toBe(accountId);
		expect((await browser(front).post("/auth/passkey", assertion)).status).toBe(401);

		await json(await client.delete(`/api/account/passkeys/${passkey.id}`));
		expect((await json<{ passkeys: unknown[] }>(await client.get("/api/account/sign-in"))).passkeys).toEqual([]);
	}, 60_000);

	it("keeps the owner's list of apps bots stay out of, each name as Windows names its process", async () => {
		const { client } = await accountWithBot(front, "Keeper");
		expect((await json<{ keptOutApps?: string[] }>(await client.get("/api/account"))).keptOutApps).toBeUndefined();
		const saved = await json<{ keptOutApps?: string[] }>(
			await client.patch("/api/account", { keptOutApps: ["Slack.exe", "slack", " Code ", "C:\\bad\\path.exe"] }),
		);
		expect(saved.keptOutApps).toEqual(["slack", "code"]);
		expect((await json<{ keptOutApps?: string[] }>(await client.get("/api/account"))).keptOutApps).toEqual(["slack", "code"]);
		await json(await client.patch("/api/account", { name: "Keeper" }));
		expect((await json<{ keptOutApps?: string[] }>(await client.get("/api/account"))).keptOutApps).toEqual(["slack", "code"]);
		await json(await client.patch("/api/account", { keptOutApps: [] }));
		expect((await json<{ keptOutApps?: string[] }>(await client.get("/api/account"))).keptOutApps).toBeUndefined();
	}, 60_000);

	it("finds bots, pages and skills by what they say", async () => {
		const { client, bot } = await accountWithBot(front, "Searchable Owl");
		await json(await client.post("/api/skills", { name: "Owl care", description: "Feeding owls", content: "Mice." }));
		const hits = (await json<{ hits: SearchHit[] }>(await client.post("/api/search", { q: "owl" }))).hits;
		expect(hits).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "bot", id: bot.id }), expect.objectContaining({ kind: "skill", title: "Owl care" })]));
		expect((await json<{ hits: SearchHit[] }>(await client.post("/api/search", { q: "nothing-matches-this" }))).hits).toEqual([]);
	}, 60_000);

	it("deletes every table that holds an account's rows, by name or through its foreign key", async () => {
		const { rows } = await harness.database.query<{ name: string }>(`
			SELECT c.relname AS name FROM pg_class c
			JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'account_id' AND NOT a.attisdropped
			WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND c.relname <> 'deleted_accounts'
				AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid = c.oid AND k.contype = 'f' AND k.confdeltype = 'c')`);
		expect(rows.map((row) => row.name)).toContain("desktop_requests");
		expect(rows.map((row) => row.name).filter((name) => !(ACCOUNT_TABLES as readonly string[]).includes(name) && name !== "durable_storages")).toEqual([]);
	}, 60_000);

	it("takes the time zone of the device a new account is made on, and never changes one that was chosen", async () => {
		const { client } = await accountWithBot(front, "Zoned");
		const zone = async () => (await json<{ timeZone: string }>(await client.get("/api/account"))).timeZone;
		const handle = `zoned${crypto.randomUUID().slice(0, 8)}`;
		const claim = async (timeZone: string) => json<{ result: string }>(await client.post("/api/account/handle", { handle, timeZone }));
		expect(await zone()).toBe("UTC");
		expect(await claim("Mars/Olympus")).toEqual({ result: "ok" });
		await claim("+05:30");
		expect(await zone()).toBe("UTC");
		await claim("Asia/Kolkata");
		expect(await zone()).toBe("Asia/Kolkata");
		await claim("Europe/Paris");
		expect(await zone()).toBe("Asia/Kolkata");
	}, 60_000);

	it("makes a bot once when its answer was lost and the owner tries again", async () => {
		const { client } = await accountWithBot(front, "First");
		const requestId = crypto.randomUUID();
		const make = async (fields: object) => client.post("/api/bots", { name: "Lost", ...fields });
		const made = await json<{ id: string }>(await make({ requestId }));
		const again = await json<{ id: string; purpose: string }>(await make({ requestId, purpose: "Finds things" }));
		expect(again).toMatchObject({ id: made.id, purpose: "Finds things" });
		expect(await json(await make({ requestId, name: "Found" }))).toMatchObject({ id: made.id, name: "Found" });
		expect(await json(await make({ requestId }))).toMatchObject({ id: made.id, name: "Lost" });
		expect((await make({})).status).toBe(409);
		expect((await make({ requestId: crypto.randomUUID() })).status).toBe(409);
		const { bots } = await json<{ bots: { name: string }[] }>(await client.post("/api/bots/query", {}));
		expect(bots.map((bot) => bot.name).toSorted()).toEqual(["First", "Lost"]);
	}, 60_000);

	const lost = async (client: Browser, requestId: string, fields: object) => {
		const response = await client.post("/api/bots", { name: "Lost", requestId, ...fields });
		return { status: response.status, bot: await json<Bot>(response) };
	};
	const botNames = async (client: Browser) => (await json<{ bots: Bot[] }>(await client.post("/api/bots/query", {}))).bots.map((bot) => bot.name);

	it("takes away on a second try what the first one had and this one does not, a template too, and keeps what changed elsewhere", async () => {
		const { client } = await accountWithBot(front, "First");
		const requestId = crypto.randomUUID();
		const { bot } = await lost(client, requestId, { templateId: "issue-triager", purpose: "Mine", approvals: "ask" });
		expect(bot).toMatchObject({ purpose: "Mine", approvals: "ask", instructions: expect.stringContaining("Look at new issues") });
		await client.patch(`/api/bots/${bot.id}`, { name: "Ranger" });
		const blank = await lost(client, requestId, {});
		expect(blank.bot).toMatchObject({ id: bot.id, name: "Ranger", purpose: "", instructions: "", approvals: "default" });
		expect(blank.bot.starters ?? []).toEqual([]);
		expect(await botNames(client)).toEqual(["First", "Ranger"]);
		expect((await lost(client, requestId, { name: "Scouty" })).bot).toMatchObject({ id: bot.id, name: "Scouty" });
	}, 60_000);

	it("swaps a template's own routines on a second try", async () => {
		const { client } = await accountWithBot(front, "First");
		const requestId = crypto.randomUUID();
		const { bot } = await lost(client, requestId, { templateId: "issue-triager" });
		const routines = async () => (await json<{ routines: { name: string }[] }>(await client.post("/api/routines/query", { botId: bot.id }))).routines.map((routine) => routine.name);
		const first = await routines();
		expect(first.length).toBeGreaterThan(0);
		await lost(client, requestId, { templateId: "issue-triager" });
		expect(await routines()).toEqual(first);
		await lost(client, requestId, {});
		expect(await routines()).toEqual([]);
	}, 60_000);

	it("shows a bot again when it was archived between the two tries", async () => {
		const { client } = await accountWithBot(front, "First");
		const requestId = crypto.randomUUID();
		const { bot } = await lost(client, requestId, {});
		expect((await client.post(`/api/bots/${bot.id}/archive`, {})).status).toBe(200);
		expect((await lost(client, requestId, {})).bot).toMatchObject({ id: bot.id, archived: false });
		expect(await botNames(client)).toEqual(["First", "Lost"]);
	}, 60_000);

	it("makes one bot of two requests with the same id at once, and lets another account use that id", async () => {
		const { client } = await accountWithBot(front, "First");
		const other = await accountWithBot(front, "Second");
		for (let i = 0; i < 4; i++) {
			const requestId = crypto.randomUUID();
			const both = await Promise.all([1, 2].map(() => lost(client, requestId, { name: `Twin ${i}` })));
			expect(both.map(({ status }) => status)).toEqual([200, 200]);
			expect(both[0]!.bot.id).toBe(both[1]!.bot.id);
			expect((await lost(other.client, requestId, { name: `Twin ${i}` })).status).toBe(200);
		}
	}, 60_000);

	it("queues the first preparation on a second try when the first one stopped before it", async () => {
		const { client } = await accountWithBot(front, "First");
		const requestId = crypto.randomUUID();
		const { bot } = await lost(client, requestId, {});
		const job = (sql: string) => harness.database.query(`${sql} FROM graphile_worker._private_jobs WHERE key LIKE '%nudges%' AND key LIKE $1`, [`%${bot.id}%`]);
		expect((await job("DELETE")).rowCount).toBe(1);
		await lost(client, requestId, {});
		expect((await job("SELECT 1")).rowCount).toBe(1);
	}, 60_000);

	it("deletes the account from its route once the owner types their handle, computers and all", async () => {
		const { client, accountId } = await accountWithBot(front, "Doomed");
		const handle = `doomed${crypto.randomUUID().slice(0, 8)}`;
		expect((await json<{ result: string }>(await client.post("/api/account/handle", { handle }))).result).toBe("ok");
		await harness.database.query("INSERT INTO computer_meta (account_id, computer, key, value) VALUES ($1, $1, 'state', 'stopped')", [accountId]);
		expect((await client.post("/api/account/delete", { confirm: "wrong" })).status).toBe(400);
		const deleted = await client.post("/api/account/delete", { confirm: handle });
		expect(deleted.status).toBe(200);
		expect(machines.get(accountId)?.calls).toContain(`destroy:${accountId}`);
		expect((await harness.database.query("SELECT 1 FROM accounts WHERE id = $1", [accountId])).rows).toEqual([]);
		expect((await client.get("/api/account")).status).toBe(401);
		expect(await queued(accountId)).toBe(0);
	}, 60_000);

	const queued = async (accountId: string) =>
		(await harness.database.query("SELECT 1 FROM graphile_worker._private_jobs WHERE key = $1", [`account-delete:${accountId}`])).rows.length;

	it("finishes a deletion that stopped partway by itself, and lets nobody sign in to the account meanwhile", async () => {
		const { client, accountId } = await accountWithBot(front, "Halfway");
		const handle = `half${crypto.randomUUID().slice(0, 8)}`;
		expect((await json<{ result: string }>(await client.post("/api/account/handle", { handle }))).result).toBe("ok");
		const passkey = await testPasskey();
		const { options } = await json<{ options: { challenge: string } }>(await client.post("/api/account/passkeys/options", {}));
		await json(await client.post("/api/account/passkeys", { name: "Laptop", response: await passkey.register(options.challenge, harness.origin) }));
		await harness.database.query("INSERT INTO computer_meta (account_id, computer, key, value) VALUES ($1, $1, 'state', 'stopped')", [accountId]);
		const inAccount = scopedDatabase(harness.processes[0]!.composition.database.pool);
		await inAccount.account(accountId, (sql) => applyBilling(sql, accountId, ["cus_first", "cus_half", "cus_first", "cus_half"].map((id) => ({ type: "customer" as const, id }))));
		await harness.database.query("INSERT INTO integration_accounts (account_id, app_id, connected_account_id, approved) VALUES ($1, 'gmail', $2, true)", [accountId, `ca_${accountId}`]);
		const feed = (await inAccount.account(accountId, (sql) => mintFeed(sql, accountId, front))).url;
		expect((await fetch(feed)).status).toBe(200);
		await harness.database.query("INSERT INTO push_subscriptions (account_id, endpoint, p256dh, auth, created_at) VALUES ($1, 'https://push.example/phone', 'p', 'a', 0)", [accountId]);
		const removed: string[] = [];
		const stripe = createServer((request, response) => {
			removed.push(`${request.method} ${request.url}`);
			response.writeHead(200, { "content-type": "application/json" }).end("{}");
		});
		await new Promise<void>((resolve) => stripe.listen(0, "127.0.0.1", resolve));
		const machine = machines.set(accountId, new FakeComputerProvider()).get(accountId)!;
		const destroy = machine.destroy.bind(machine);
		machine.destroy = () => Promise.reject(new Error("the computer service did not answer"));
		const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const exists = async () => (await harness.database.query("SELECT 1 FROM accounts WHERE id = $1", [accountId])).rows.length;
		try {
			expect((await client.post("/api/account/delete", { confirm: handle })).status).toBe(200);
			expect((await client.get("/api/account")).status).toBe(401);
			expect([await exists(), await queued(accountId)]).toEqual([1, 1]);
			expect((await fetch(feed)).status).toBe(404);
			expect((await harness.database.query("SELECT 1 FROM push_subscriptions WHERE account_id = $1", [accountId])).rowCount).toBe(0);
			const again = browser(front);
			const { challenge } = await json<{ challenge: string }>(await again.post("/auth/passkey/options", {}));
			const refused = await again.post("/auth/passkey", await passkey.assert(challenge, harness.origin));
			expect([refused.status, await refused.json()]).toEqual([409, { error: "closing" }]);

			const { api, composition } = harness.processes[0]!;
			const deletion = {
				pool: composition.database.pool,
				database: scopedDatabase(composition.database.pool),
				storage: composition.storage,
				jobs: composition.jobs,
				runner: () => api.runner,
				computer: (computer: string) => machines.get(computer)!,
				connectors: (id: string) => accountConnectors({ ...composition.connectors, database: scopedDatabase(composition.database.pool), storage: composition.storage, appOrigin: harness.origin }, composition.kek, id),
				stripe: { secretKey: "sk_test_deletion", apiUrl: `http://127.0.0.1:${(stripe.address() as AddressInfo).port}` },
			};
			await expect(finishDeletion(deletion, accountId)).rejects.toThrow("cannot be revoked without its key; the computer service did not answer");
			expect(removed).toEqual(["DELETE /v1/customers/cus_half", "DELETE /v1/customers/cus_first"]);
			expect([await exists(), await queued(accountId)]).toEqual([1, 1]);
			machine.destroy = destroy;
			await harness.database.query("INSERT INTO integration_accounts (account_id, app_id, connected_account_id, approved) VALUES ($1, 'slack', $2, true)", [accountId, `ca_refused_${accountId}`]);
			const asked: string[] = [];
			const refusing = { triggerInstances: async () => [{ id: "ti_1", connectedAccountId: `ca_${accountId}` }], deleteTrigger: async () => false, deleteConnection: async (id: string) => asked.push(id) < 0 } as unknown as NonNullable<Parameters<typeof finishDeletion>[0]["integration"]>;
			await expect(finishDeletion({ ...deletion, integration: refusing }, accountId)).rejects.toThrow(`did not remove the event ti_1; Composio did not revoke ca_refused_${accountId}`);
			expect(asked).toEqual([`ca_refused_${accountId}`]);
			const silent = { triggerInstances: () => new Promise(() => undefined) } as unknown as typeof refusing;
			expect(await deleteAccount({ ...deletion, integration: silent, answerWithinMs: 100 }, accountId)).toBeUndefined();
			expect([await exists(), await queued(accountId)]).toEqual([1, 1]);
			const closedDaysAgo = (days: number) => harness.database.query("UPDATE deleted_accounts SET deleted_at = $2 WHERE account_id = $1", [accountId, Date.now() - days * 24 * 60 * 60_000]);
			await closedDaysAgo(2);
			asked.length = 0;
			const refusingAll = { ...refusing, deleteConnection: async (id: string) => asked.push(id) < 0 };
			await expect(finishDeletion({ ...deletion, integration: refusingAll }, accountId)).rejects.toThrow("Composio did not revoke");
			expect(asked.sort()).toEqual([`ca_${accountId}`, `ca_refused_${accountId}`]);
			const unlisted = { ...refusing, triggerInstances: () => Promise.reject(new Error("Composio answered 500")) };
			await closedDaysAgo(0);
			asked.length = 0;
			await expect(finishDeletion({ ...deletion, integration: unlisted }, accountId)).rejects.toThrow("Composio answered 500");
			expect(asked).toEqual([]);
			const events = ["ti_1"];
			expect(machine.calls).toContain(`destroy:${accountId}`);
			const integration = { triggerInstances: async () => events.map((id) => ({ id, connectedAccountId: `ca_${accountId}` })), deleteTrigger: async () => events.pop() !== undefined, deleteConnection: async () => true } as unknown as NonNullable<Parameters<typeof finishDeletion>[0]["integration"]>;
			await finishDeletion({ ...deletion, integration }, accountId);
			expect(events).toEqual([]);
			expect(await exists()).toBe(0);

			for (const [name, integration] of Object.entries({ refusing, unlisted })) {
				const { accountId: stuck } = await accountWithBot(front, `Stuck ${name}`);
				await harness.database.query("INSERT INTO integration_accounts (account_id, app_id, connected_account_id, approved) VALUES ($1, 'gmail', $2, true)", [stuck, `ca_${stuck}`]);
				await harness.database.query("INSERT INTO deleted_accounts (account_id, deleted_at) VALUES ($1, $2)", [stuck, Date.now() - 2 * 24 * 60 * 60_000]);
				asked.length = 0;
				await finishDeletion({ ...deletion, integration: { ...integration, deleteConnection: async (id: string) => asked.push(id) > 0 } as typeof refusing }, stuck);
				expect(asked).toEqual([`ca_${stuck}`]);
				expect(logged).toHaveBeenCalledWith(expect.stringContaining(name === "refusing" ? "Composio did not remove 1 of its events" : "Composio did not list its events"), expect.any(Error));
				expect((await harness.database.query("SELECT 1 FROM accounts WHERE id = $1", [stuck])).rows).toHaveLength(0);
			}

			const old = await accountWithBot(front, "Abandoned");
			await harness.database.query("INSERT INTO deleted_accounts (account_id, deleted_at) VALUES ($1, 1)", [old.accountId]);
			expect((await old.client.get("/api/account")).status).toBe(401);
			expect(await queued(old.accountId)).toBe(0);
			await harness.database.query("UPDATE deleted_accounts SET deleted_at = $2 WHERE account_id = $1", [old.accountId, Date.now()]);
			expect(await sweepDeletions(deletion)).toBe(0);
			await harness.database.query("UPDATE deleted_accounts SET deleted_at = 1 WHERE account_id = $1", [old.accountId]);
			expect(await sweepDeletions(deletion)).toBe(1);
			expect(await queued(old.accountId)).toBe(1);
			const waits = async (set = "") =>
				(await harness.database.query(`${set ? `UPDATE graphile_worker._private_jobs SET ${set}` : "SELECT attempts, last_error, run_at > now() + interval '1 hour' AS later FROM graphile_worker._private_jobs"} WHERE key = $1${set ? " RETURNING 1" : ""}`, [`account-delete:${old.accountId}`])).rows;
			await waits("attempts = 9, last_error = 'Stripe did not answer', run_at = now() + interval '2 hours'");
			expect(await sweepDeletions(deletion)).toBe(1);
			expect(await waits()).toEqual([{ attempts: 9, last_error: "Stripe did not answer", later: true }]);
			await finishDeletion(deletion, old.accountId);
			expect(await sweepDeletions(deletion)).toBe(0);
			const { accountId: kept } = await accountWithBot(front, "Kept");
			await finishDeletion(deletion, kept);
			expect((await harness.database.query("SELECT 1 FROM accounts WHERE id = $1", [kept])).rows).toHaveLength(1);
		} finally {
			logged.mockRestore();
			await new Promise((resolve) => stripe.close(resolve));
		}
	}, 60_000);
});
