import { finishDeletion } from "@heygofer/adapters";
import { FakeComputerProvider } from "@heygofer/adapters/testing";
import { ACCOUNT_TABLES } from "@heygofer/core/account";
import { scopedDatabase } from "@heygofer/db";
import { testServerUrl } from "@heygofer/db/testing";
import type { SearchHit } from "@heygofer/protocol";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { accountWithBot, type ApiHarness, browser, openApiHarness } from "./support/api-harness.ts";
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
		const machine = machines.set(accountId, new FakeComputerProvider()).get(accountId)!;
		const destroy = machine.destroy.bind(machine);
		machine.destroy = () => Promise.reject(new Error("the computer service did not answer"));
		const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const exists = async () => (await harness.database.query("SELECT 1 FROM accounts WHERE id = $1", [accountId])).rows.length;
		try {
			expect((await client.post("/api/account/delete", { confirm: handle })).status).toBe(200);
			expect((await client.get("/api/account")).status).toBe(401);
			expect([await exists(), await queued(accountId)]).toEqual([1, 1]);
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
				stripe: composition.stripe,
			};
			await finishDeletion(deletion, accountId);
			expect([await exists(), await queued(accountId)]).toEqual([1, 1]);
			machine.destroy = destroy;
			await finishDeletion(deletion, accountId);
			expect(await exists()).toBe(0);
			const { accountId: kept } = await accountWithBot(front, "Kept");
			await finishDeletion(deletion, kept);
			expect((await harness.database.query("SELECT 1 FROM accounts WHERE id = $1", [kept])).rows).toHaveLength(1);
		} finally {
			logged.mockRestore();
		}
	}, 60_000);
});
