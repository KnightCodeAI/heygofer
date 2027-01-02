import { createHash } from "node:crypto";
import type { AuthInteraction } from "@knightcode/ai";
import { defaultModelPerProvider } from "@knightcode/ai/default-models";
import { scopedDatabase } from "@heygofer/db";
import { testServerUrl } from "@heygofer/db/testing";
import {
	accountCredentials,
	botVaultList,
	forgetAllTaskSecrets,
	importKek,
	keepForTask,
	openKek,
	loginFields,
	resolveAuth,
	SignIns,
	vaultDelete,
	vaultEnvironment,
	vaultList,
	vaultMaskValues,
	vaultPut,
	vaultPutForBot,
	vaultReveal,
} from "@heygofer/core/vault";
import type { ProviderConnection, SecurityEvent, VaultItem } from "@heygofer/protocol";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { accountWithBot, type ApiHarness, browser, openApiHarness } from "./support/api-harness.ts";

const KEK = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

describe.skipIf(!testServerUrl)("the vault", () => {
	let harness: ApiHarness;
	let base = "";
	let kek: CryptoKey;

	beforeAll(async () => {
		harness = await openApiHarness();
		base = (await harness.start()).base;
		kek = await importKek(KEK);
	}, 180_000);

	afterAll(async () => {
		await harness?.close();
	});

	const database = () => scopedDatabase(harness.processes[0]!.composition.database.pool);
	const signedIn = async () => {
		const client = browser(base);
		const { accountId } = (await (await client.post("/__dev/session", {})).json()) as { accountId: string };
		return { client, accountId };
	};
	const events = async (client: ReturnType<typeof browser>) =>
		((await (await client.get("/api/security-events")).json()) as { events: SecurityEvent[] }).events.map((event) => `${event.kind}: ${event.text}`);

	it("moves every account to a new encryption key as a service starts, or nothing when the previous key is wrong", async () => {
		const NEXT = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=";
		const own = await openApiHarness();
		const said: string[] = [];
		const spies = (["info", "error"] as const).map((level) => vi.spyOn(console, level).mockImplementation((line: unknown) => void (String(line).startsWith("Encryption key") && said.push(String(line)))));
		try {
			const started = await own.start();
			const db = scopedDatabase(started.composition.database.pool);
			const add = async (value: string, key: CryptoKey) => {
				const client = browser(started.base);
				const { accountId } = (await (await client.post("/__dev/session", {})).json()) as { accountId: string };
				const item = await db.account(accountId, (sql) => vaultPut(sql, key, accountId, { kind: "api", name: "x", origin: "https://api.example", value }));
				return { accountId, id: item.id, value };
			};
			const held = [await add("first", kek), await add("second", kek)];
			const start = async (current: string, previous?: string) => {
				said.length = 0;
				const opened = await openKek({ ENCRYPTION_KEY: current, PREVIOUS_ENCRYPTION_KEY: previous }, db);
				return Promise.all(held.map(({ accountId, id }) => db.account(accountId, (sql) => vaultReveal(sql, opened, accountId, id, "inject")).catch(() => "unreadable")));
			};

			await expect(start(NEXT, btoa("w".repeat(32)))).rejects.toThrow(/Nothing was changed/);
			await expect(start(NEXT, "not a key")).rejects.toThrow("PREVIOUS_ENCRYPTION_KEY must be 32 bytes, base64");
			const [next, before] = [NEXT, KEK].map((key) => createHash("sha256").update(Buffer.from(key, "base64")).digest("hex").slice(0, 8));
			await expect(start(NEXT)).rejects.toThrow(new RegExp(`\\(${next}\\) is not the key .*If you are not, set ENCRYPTION_KEY back`));
			for (const same of [NEXT, NEXT.replace("=", "")])
				await expect(start(NEXT, same)).rejects.toThrow("PREVIOUS_ENCRYPTION_KEY is the same as ENCRYPTION_KEY");
			await expect(start("short")).rejects.toThrow("ENCRYPTION_KEY must be 32 bytes, base64");
			expect(await start(KEK)).toEqual(["first", "second"]);
			expect(said).toEqual([]);

			expect(await Promise.all([start(NEXT, KEK), start(NEXT, KEK)])).toEqual(Array(2).fill(["first", "second"]));
			const line = (moved: number, already: number) => `Encryption key ${next}, before it ${before}: moved ${moved} account keys to ${next}, ${already} already used it.`;
			expect(said.sort()).toEqual([line(0, 2), line(2, 0)]);
			await expect(start(KEK)).rejects.toThrow(/opens none of the newest accounts' keys/);
			expect(await start(NEXT)).toEqual(["first", "second"]);

			held.push(await add("made by an old process meanwhile", kek));
			expect(await start(NEXT)).toEqual(["first", "second", "unreadable"]);
			expect(said).toEqual([expect.stringMatching(`does not open the keys of these accounts.*: ${held[2]!.accountId}\\. `)]);
			held.push(await add("damaged", kek));
			await own.database.query("UPDATE account_keys SET wrapped = '!' WHERE account_id = $1", [held[3]!.accountId]);
			expect(await start(NEXT, KEK)).toEqual(["first", "second", "made by an old process meanwhile", "unreadable"]);
			expect(said).toEqual([line(1, 2), expect.stringMatching(`1 accounts open with neither key .* Accounts: ${held[3]!.accountId}$`)]);
			await start(NEXT, KEK);
			expect(said[0]).toBe(line(0, 3));
			await own.database.query("DELETE FROM account_keys");
			expect(await openKek({ ENCRYPTION_KEY: NEXT }, db)).toBeInstanceOf(CryptoKey);
		} finally {
			for (const spy of spies) spy.mockRestore();
			await own.close();
		}
	}, 180_000);

	it("never returns a vault value through the API, and another account sees none of it", async () => {
		const { client } = await signedIn();
		const created = await client.post("/api/vault", { kind: "api", name: "x", origin: "https://api.example", value: "s3cret" });
		expect(created.status).toBe(200);
		const createdBody = await created.text();
		expect(createdBody).not.toContain("s3cret");
		expect(JSON.parse(createdBody)).toMatchObject({ kind: "api", name: "x", origin: "https://api.example" });
		const listed = await client.get("/api/vault");
		expect(listed.status).toBe(200);
		const body = await listed.text();
		expect((JSON.parse(body) as { items: { name: string }[] }).items.map((item) => item.name)).toContain("x");
		expect(body).not.toContain("s3cret");
		const { rows } = await database().system("test: read sealed values", (sql) => sql.query<{ sealed: string }>("SELECT sealed FROM vault_items"));
		expect(rows.length).toBeGreaterThan(0);
		for (const row of rows) expect(row.sealed).not.toContain("s3cret");
		const stranger = await signedIn();
		expect(((await (await stranger.client.get("/api/vault")).json()) as { items: VaultItem[] }).items).toEqual([]);
		expect((await client.post("/api/vault", { kind: "api", name: "y", origin: "http://api.example", value: "v" })).status).toBe(400);
		const blocked = await client.post("/api/vault", { kind: "env", name: "PATH", value: "x" });
		expect(blocked.status).toBe(400);
		expect(((await blocked.json()) as { message: string }).message).toMatch(/changes how commands run/);
		expect((await client.delete(`/api/vault/${(JSON.parse(createdBody) as VaultItem).id}`)).status).toBe(200);
		expect(((await (await client.get("/api/vault")).json()) as { items: VaultItem[] }).items).toEqual([]);
	});

	it("lists a login's field names without opening it, and refuses what does not belong in a vault", async () => {
		const { accountId } = await signedIn();
		await database().account(accountId, async (sql) => {
			const item = await vaultPut(sql, kek, accountId, { kind: "login", name: "Clinic", origin: "https://clinic.example", value: JSON.stringify({ "member id": "M-42", phone: "555", password: "pw" }) });
			expect(item.fields).toEqual(["member id", "phone", "password"]);
			expect(JSON.stringify(await vaultList(sql))).not.toContain("M-42");
			const many = Object.fromEntries(Array.from({ length: 9 }, (_, index) => [`f${index}`, "x"]));
			await expect(vaultPut(sql, kek, accountId, { kind: "login", name: "Too many", origin: "https://a.example", value: JSON.stringify(many) })).rejects.toThrow(/1 to 8 fields/);
			await expect(vaultPut(sql, kek, accountId, { kind: "login", name: "Old", origin: "https://a.example", value: "ada:hunter2" })).rejects.toThrow(/JSON object of 1 to 8 fields/);
			await expect(vaultPut(sql, kek, accountId, { kind: "api", name: "Big", origin: "https://a.example", value: "x".repeat(16_001) })).rejects.toThrow(/too long/);
			for (const name of ["PATH", "LD_PRELOAD", "NODE_OPTIONS", "ssh_auth_sock", "2FAST", "has space"])
				await expect(vaultPut(sql, kek, accountId, { kind: "env", name, value: "x" })).rejects.toThrow();
			expect((await vaultPut(sql, kek, accountId, { kind: "env", name: "STRIPE_KEY", value: "x" })).name).toBe("STRIPE_KEY");
		});
		const login = JSON.stringify({ "Member ID": "M-42", phone: "+1 555 0100", password: "hunter2" });
		expect(loginFields(login)).toEqual(["Member ID", "phone", "password"]);
		expect([loginFields("ada:hun:ter2"), loginFields("hunter2")]).toEqual([[], []]);
	});

	it("hands the bot's shell its command variables, and nothing of the other kinds", async () => {
		const { accountId } = await signedIn();
		await database().account(accountId, async (sql) => {
			await vaultPut(sql, kek, accountId, { kind: "env", name: "T_GREETING", value: "hello-env" });
			await vaultPut(sql, kek, accountId, { kind: "api", name: "Billing", origin: "https://api.example.com", injection: "bearer", value: "sk_never_exported" });
			expect(await vaultEnvironment(sql, kek, accountId, "a-bot")).toEqual({ T_GREETING: "hello-env" });
		});
	});

	it("gives the values to mask: credentials and variables whole, a login's password but not its username, nothing short", async () => {
		const { accountId } = await signedIn();
		await database().account(accountId, async (sql) => {
			await vaultPut(sql, kek, accountId, { kind: "env", name: "T_TOKEN", value: "env-token-123" });
			await vaultPut(sql, kek, accountId, { kind: "env", name: "T_SHORT", value: "abc" });
			await vaultPut(sql, kek, accountId, { kind: "api", name: "Billing", origin: "https://api.example.com", injection: "bearer", value: "sk_billing_456" });
			await vaultPut(sql, kek, accountId, { kind: "login", name: "Shop", origin: "https://shop.example.com", value: JSON.stringify({ username: "dana@example.com", password: "hunter2-long" }) });
			await vaultPut(sql, kek, accountId, { kind: "login", name: "Forum", origin: "https://forum.example.com", value: JSON.stringify({ username: "dana-forum", password: "pass:word99" }) });
			const before = (await sql.query<{ n: string }>("SELECT count(*) AS n FROM vault_reveals")).rows[0]!.n;
			expect((await vaultMaskValues(sql, kek, accountId)).sort()).toEqual(["env-token-123", "hunter2-long", "pass:word99", "sk_billing_456"]);
			expect((await sql.query<{ n: string }>("SELECT count(*) AS n FROM vault_reveals")).rows[0]!.n).toBe(before);
		});
	});

	it("gives a one-task value to its own bot only, beside the saved one, which the owner can still replace", async () => {
		const { client, accountId, bot } = await accountWithBot(base, "Courier");
		const other = (await (await client.post("/api/bots", { name: "Porter" })).json()) as { id: string };
		await database().account(accountId, async (sql) => {
			const variable = (value: string) => ({ kind: "env" as const, name: "T_TOKEN", value });
			const shell = (botId: string) => vaultEnvironment(sql, kek, accountId, botId);
			const once = async (botId: string, value: string) => keepForTask(sql, accountId, botId, (await vaultPutForBot(sql, kek, accountId, botId, variable(value), true)).id);
			await vaultPut(sql, kek, accountId, variable("saved"));
			await once(bot.id, "first-once");
			await once(bot.id, "second-once");
			await once(other.id, "other-once");
			expect([await shell(bot.id), await shell(other.id), await shell("third")]).toEqual([{ T_TOKEN: "second-once" }, { T_TOKEN: "other-once" }, { T_TOKEN: "saved" }]);
			expect([await vaultList(sql), await botVaultList(sql, bot.id)].map((items) => items.length)).toEqual([3, 1]);
			await vaultPut(sql, kek, accountId, variable("saved-again"));
			expect([await shell(bot.id), await shell("third")]).toEqual([{ T_TOKEN: "second-once" }, { T_TOKEN: "saved-again" }]);
			await vaultPutForBot(sql, kek, accountId, bot.id, variable("saved-on-a-card"), false);
			expect([await shell(bot.id), await shell(other.id)]).toEqual([{ T_TOKEN: "saved-on-a-card" }, { T_TOKEN: "other-once" }]);
			await forgetAllTaskSecrets(sql, accountId, other.id);
			expect([await shell(other.id), (await vaultList(sql)).length]).toEqual([{ T_TOKEN: "saved-on-a-card" }, 1]);
		});
	});

	it("replaces an item saved again under the same name and kind, so there is never a second one to guess between", async () => {
		const { client, accountId } = await signedIn();
		const put = (body: object) => client.post("/api/vault", body);
		expect((await put({ kind: "env", name: "T_TOKEN", value: "first" })).status).toBe(200);
		expect((await put({ kind: "env", name: "t_token", value: "second" })).status).toBe(200);
		expect((await put({ kind: "api", name: "T_TOKEN", origin: "https://api.example.com", value: "key" })).status).toBe(200);
		const items = ((await (await client.get("/api/vault")).json()) as { items: VaultItem[] }).items;
		expect(items.filter((item) => item.name.toLowerCase() === "t_token").map((item) => item.kind).sort()).toEqual(["api", "env"]);
		await database().account(accountId, async (sql) => expect(await vaultEnvironment(sql, kek, accountId, "a-bot")).toEqual({ t_token: "second" }));
		const events = ((await (await client.get("/api/security-events")).json()) as { events: { text: string }[] }).events.map((event) => event.text);
		expect(events).toContain("Replaced the variable t_token");
	});

	it("records credentials in words, without values; only the signed-in owner reads the log", async () => {
		const { client, accountId } = await signedIn();
		await database().account(accountId, async (sql) => {
			const item = await vaultPut(sql, kek, accountId, { kind: "api", name: "Billing API", origin: "https://api.example.com", injection: "bearer", value: "sk_live_never_logged" });
			expect(await vaultReveal(sql, kek, accountId, item.id, "inject")).toBe("sk_live_never_logged");
			await vaultDelete(sql, accountId, item.id);
		});
		expect(await events(client)).toEqual([
			"vault: Removed the API credential Billing API",
			"vault: A bot used the API credential Billing API",
			"vault: Added the API credential Billing API for https://api.example.com",
		]);
		expect(JSON.stringify(await (await client.get("/api/security-events")).json())).not.toContain("sk_live_never_logged");
		expect((await fetch(`${base}/api/security-events`)).status).toBe(401);
	});

	it("records a provider key being removed as well as added, and nothing when there was none", async () => {
		const { client } = await signedIn();
		expect((await client.post("/api/providers/cerebras", { apiKey: "csk-never-logged" })).status).toBe(200);
		await client.delete("/api/providers/cerebras");
		await client.delete("/api/providers/cerebras");
		expect(await events(client)).toEqual(["provider: Disconnected cerebras", "provider: Connected cerebras with an API key"]);
		expect(JSON.stringify(await (await client.get("/api/security-events")).json())).not.toContain("csk-never-logged");
	});

	it("takes an API key from every provider that accepts one, and offers each sign-in", async () => {
		const { client } = await signedIn();
		const row = async (id: string) => ((await (await client.get("/api/providers")).json()) as { providers: ProviderConnection[] }).providers.find((provider) => provider.provider === id);
		expect(await row("openrouter")).toMatchObject({ kind: "api_key", status: "available", signIn: true });
		expect(await row("openai-codex")).toMatchObject({ kind: "oauth", status: "available", signIn: true, webSignIn: true });
		await client.post("/api/providers/openrouter", { apiKey: "test-key" });
		expect(await row("openrouter")).toMatchObject({ status: "connected" });
		await client.delete("/api/providers/openrouter");
		expect(await row("openrouter")).toMatchObject({ status: "available" });
		expect((await client.post("/api/providers/openai-codex", {})).status).toBe(400);
	});

	it("refuses a key for a provider that does not exist or connects only with a sign-in, and stores nothing", async () => {
		const { client } = await signedIn();
		const unknown = await client.post("/api/providers/not-a-provider", { apiKey: "test-key" });
		expect(unknown.status).toBe(404);
		expect(((await unknown.json()) as { error: string }).error).toBe("unknown_provider");
		const signInOnly = await client.post("/api/providers/openai-codex", { apiKey: "test-key" });
		expect(signInOnly.status).toBe(400);
		expect(((await signInOnly.json()) as { error: string }).error).toBe("sign_in_only");
		const listed = ((await (await client.get("/api/providers")).json()) as { providers: ProviderConnection[] }).providers;
		expect(listed.filter((provider) => provider.status === "connected")).toEqual([]);
		const events = ((await (await client.get("/api/security-events")).json()) as { events: { text: string }[] }).events;
		expect(events.some((event) => event.text.includes("not-a-provider") || event.text.includes("openai-codex"))).toBe(false);
	});

	it("keeps what a provider needs beside its key, and refuses anything else", async () => {
		const { client } = await signedIn();
		const provider = "cloudflare-workers-ai";
		const models = async () =>
			((await (await client.get("/api/models")).json()) as { models: { provider: string }[] }).models.filter((model) => model.provider === provider).length;
		const refused = async (body: unknown, pattern: RegExp) => {
			const response = await client.post(`/api/providers/${provider}`, body);
			expect(response.status).toBe(400);
			expect(JSON.stringify(await response.json())).toMatch(pattern);
		};
		await refused({ apiKey: "test-key" }, /Account ID is required/);
		await refused({ apiKey: "test-key", env: { CLOUDFLARE_ACCOUNT_ID: "a/../b" } }, /not valid/);
		await refused({ apiKey: "test-key", env: { CLOUDFLARE_ACCOUNT_ID: "abc", PATH: "x" } }, /no setting/);
		const azure = await client.post("/api/providers/azure", { apiKey: "test-key", env: { AZURE_OPENAI_BASE_URL: "http://internal" } });
		expect(JSON.stringify(await azure.json())).toMatch(/not valid/);
		expect((await client.post(`/api/providers/${provider}`, { apiKey: "test-key", env: { CLOUDFLARE_ACCOUNT_ID: "abc" } })).status).toBe(200);
		expect(await models()).toBeGreaterThan(0);
		await client.delete(`/api/providers/${provider}`);
	});

	it("gives a fresh account the connected provider's default model, and never guesses without one", async () => {
		const { client } = await signedIn();
		const refused = await client.post("/api/bots", { name: "Scout" });
		expect(refused.status).toBe(400);
		expect(JSON.stringify(await refused.json())).toMatch(/model_required|choose a model/);
		await client.post("/api/providers/openrouter", { apiKey: "test-key" });
		const openrouter = { provider: "openrouter", modelId: defaultModelPerProvider.openrouter! };
		expect(((await (await client.get("/api/models")).json()) as { models: unknown[] }).models).toContainEqual(expect.objectContaining(openrouter));
		expect(((await (await client.get("/api/account")).json()) as { defaultModel: unknown }).defaultModel).toEqual(openrouter);
		await client.post("/api/providers/deepseek", { apiKey: "test-key" });
		expect(((await (await client.get("/api/account")).json()) as { defaultModel: unknown }).defaultModel).toEqual(openrouter);
		expect(((await (await client.post("/api/bots", { name: "Scout" })).json()) as { model: unknown }).model).toEqual(openrouter);
	});

	it("gives a new bot a connected provider's default when the account has none, newest provider first", async () => {
		const { client, accountId } = await signedIn();
		const store = accountCredentials(database(), kek, accountId);
		const put = async (provider: string) => {
			await store.modify(provider, async () => ({ type: "api_key", key: "test-key" }));
			await new Promise((resolve) => setTimeout(resolve, 5));
		};
		await put("not-a-listed-provider");
		expect((await client.post("/api/bots", { name: "Scout" })).status).toBe(400);
		await put("deepseek");
		await put("openrouter");
		const openrouter = { provider: "openrouter", modelId: defaultModelPerProvider.openrouter! };
		expect(((await (await client.post("/api/bots", { name: "Scout" })).json()) as { model: unknown }).model).toEqual(openrouter);
		expect(((await (await client.get("/api/account")).json()) as { defaultModel: unknown }).defaultModel).toEqual(openrouter);
	});

	it("can use a stored sign-in from the desktop app, once per enrollment token, and marks its models", async () => {
		const { client, accountId } = await signedIn();
		const { token } = (await (await client.post("/api/providers/anthropic/enrollment", {})).json()) as { token: string };
		const credential = { type: "oauth", access: "access", refresh: "refresh", expires: 4_102_444_800_000 };
		expect((await client.post(`/api/providers/anthropic/enrollment/${token}`, { credential })).status).toBe(200);
		expect((await client.post(`/api/providers/anthropic/enrollment/${token}`, { credential })).status).toBe(410);
		const store = accountCredentials(database(), kek, accountId);
		expect(await resolveAuth({}, store, "anthropic")).toBe(true);
		const models = ((await (await client.get("/api/models")).json()) as { models: { provider: string; signIn?: boolean }[] }).models.filter((model) => model.provider === "anthropic");
		expect(models.length).toBeGreaterThan(0);
		for (const model of models) expect(model.signIn).toBe(true);
		expect(await events(client)).toContain("provider: Signed in to anthropic from the desktop app");
		const other = (await (await client.post("/api/providers/xai/enrollment", {})).json()) as { token: string };
		expect((await client.post(`/api/providers/anthropic/enrollment/${other.token}`, { credential })).status).toBe(410);
		await client.delete("/api/providers/anthropic");
	});

	it("refreshes a shared OAuth credential once for two concurrent callers, in two processes", async () => {
		const { accountId } = await signedIn();
		const second = await harness.start();
		const stores = [harness.processes[0]!, harness.processes.at(-1)!].map(({ composition }) => accountCredentials(scopedDatabase(composition.database.pool), kek, accountId));
		await stores[0]!.modify("anthropic", async () => ({ type: "oauth", access: "expired-access", refresh: "refresh-1", expires: Date.now() - 60_000 }));
		const entered = new Set<number>();
		let release = () => {};
		const bothEntered = new Promise<void>((resolve) => (release = resolve));
		const entering = stores.map((store, index): typeof store => ({
			...store,
			modify: (...args) => {
				entered.add(index);
				if (entered.size === stores.length) release();
				return store.modify(...args);
			},
		}));
		const realFetch = globalThis.fetch;
		let calls = 0;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = input instanceof Request ? input.url : String(input);
			if (new URL(url).pathname.endsWith("/oauth/token")) {
				calls++;
				await bothEntered;
				return Response.json({ access_token: "fresh-access", refresh_token: "refresh-2", expires_in: 3600 });
			}
			return realFetch(input, init);
		}) as typeof fetch;
		try {
			expect(await Promise.all([resolveAuth({}, entering[0]!, "anthropic"), resolveAuth({}, entering[1]!, "anthropic"), resolveAuth({}, entering[0]!, "anthropic")])).toEqual([true, true, true]);
		} finally {
			globalThis.fetch = realFetch;
		}
		expect(calls).toBe(1);
		expect(await stores[1]!.read("anthropic")).toMatchObject({ access: "fresh-access", refresh: "refresh-2" });
		expect(second.base).not.toBe(base);
	});
});

describe("website sign-ins in one process", () => {
	it("runs a website sign-in to the end, with a code pasted back", async () => {
		const signIns = new SignIns();
		const login = async (interaction: AuthInteraction) => {
			const method = await interaction.prompt({ type: "select", message: "How?", options: [{ id: "browser", label: "Browser login" }, { id: "copy", label: "Copy code login" }] });
			expect(method).toBe("copy");
			interaction.notify({ type: "auth_url", url: "https://example.com/authorize" });
			expect(await interaction.prompt({ type: "manual_code", message: "Paste it" })).toBe("the-code");
		};
		expect(await signIns.begin("anthropic", login)).toMatchObject({ status: "waiting", url: "https://example.com/authorize" });
		await vi.waitFor(() => expect(signIns.read("anthropic").needsCode).toBe(true));
		signIns.answer("anthropic", "the-code");
		await vi.waitFor(() => expect(signIns.read("anthropic").status).toBe("connected"));
		const device = (interaction: AuthInteraction) =>
			new Promise((_, reject) => {
				interaction.notify({ type: "device_code", userCode: "AB-CD", verificationUri: "http://not-https.example" });
				interaction.notify({ type: "device_code", userCode: "AB-CD", verificationUri: "https://example.com/device" });
				interaction.signal?.addEventListener("abort", () => reject(interaction.signal?.reason));
			});
		expect(await signIns.begin("xai", device)).toMatchObject({ url: "https://example.com/device", code: "AB-CD" });
		signIns.cancel("xai");
		expect(signIns.read("xai")).toEqual({ status: "idle" });
	});
});
