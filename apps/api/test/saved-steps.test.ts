import { FakeComputerProvider } from "@heygofer/adapters/testing";
import { grantCredits } from "@heygofer/core/billing";
import { scopedDatabase } from "@heygofer/db";
import { testServerUrl } from "@heygofer/db/testing";
import type { SavedSteps, VaultItem } from "@heygofer/protocol";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accountWithBot, type ApiHarness, type Browser, openApiHarness, socketTicket, uiSocket } from "./support/api-harness.ts";
import type { FakeScript, Reply } from "./support/fake-model-server.ts";

describe.skipIf(!testServerUrl)("saved steps", () => {
	let harness: ApiHarness;
	let front = "";
	let pool: pg.Pool;
	const fakes = new Map<string, FakeComputerProvider>();
	const fakeOf = (computer: string) => {
		const fake = fakes.get(computer) ?? new FakeComputerProvider();
		fakes.set(computer, fake);
		return fake;
	};

	beforeAll(async () => {
		harness = await openApiHarness();
		front = (await harness.start({ idleMs: 30_000, vision: true, computerProvider: fakeOf })).base;
		pool = new pg.Pool({ connectionString: harness.database.runtimeUrl, max: 2 });
	}, 180_000);

	afterAll(async () => {
		await pool?.end();
		await harness?.close();
	});

	const models = () => harness.models.url.replace(/\/v1$/, "");
	const script = (body: FakeScript) => harness.models.script(body);
	const results = async (bot: string) =>
		((await (await fetch(`${models()}/__requests`)).json()) as { requests: { bot?: string; tool?: string }[] }).requests
			.filter((request) => request.bot === bot && request.tool)
			.map((request) => request.tool!);
	const open = async (client: Browser, botId: string) => {
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId });
		await expect.poll(() => socket.view(botId), { timeout: 10_000 }).toBeDefined();
		return socket;
	};

	it("saves a browser task's steps and replays them in a later run, finding each element again", async () => {
		const { client, accountId, bot } = await accountWithBot(front, "Clerk");
		await scopedDatabase(pool).account(accountId, (sql) => grantCredits(sql, accountId, 1_000, `grant-${crypto.randomUUID()}`));
		await script({
			forBot: {
				Clerk: [
					{ tool: "browser_navigate", args: { url: "https://steps.example/" } },
					{ tool: "browser_act", args: { ref: "101", do: "type", text: "march" } },
					{ tool: "browser_act", args: { ref: "105", do: "type", text: "hunter2" } },
					{ tool: "browser_act", args: { ref: "104", do: "click" } },
					{ tool: "tool_search", args: { query: "saved_steps" } },
					{ tool: "saved_steps", args: { action: "save", label: "Download statement", description: "This month's statement", inputs: { march: "month" } } },
					"Downloaded, and saved the steps for next time.",
				],
			},
		});
		const socket = await open(client, bot.id);
		socket.send({ type: "submit", botId: bot.id, text: "download my march statement from steps.example", requestId: "r-first" });
		await expect.poll(() => socket.messages(bot.id).at(-1), { timeout: 40_000 }).toBe("assistant: Downloaded, and saved the steps for next time.");
		const saved = (await results("Clerk")).find((text) => text.includes('Saved "Download statement"'));
		expect(saved).toContain("filled at replay: month.");
		expect(saved).toContain('4. click button "Download statement"');
		await expect.poll(() => (socket.view(bot.id)?.entries ?? []).flatMap((entry) => (entry.kind === "event" ? [entry.text] : []))).toContain(
			"Saved the steps for “Download statement” (4 steps): see Computer, Saved steps.",
		);
		const list = async () => ((await (await client.get(`/api/bots/${bot.id}/saved-steps`)).json()) as { savedSteps: SavedSteps[] }).savedSteps;
		const [entry] = await list();
		expect(entry).toMatchObject({
			label: "Download statement",
			description: "This month's statement",
			site: "steps.example",
			steps: ["open https://steps.example/", 'type textbox "Search" "{{month}}"', 'type textbox "Password" (a secret, filled from the vault)', 'click button "Download statement"'],
			placeholders: ["month"],
			replays: 0,
		});
		expect(JSON.stringify(await list())).not.toContain("hunter2");

		const fake = [...fakes.values()].find((machine) => machine.stepsActs.length > 0)!;
		fake.stepsActs.length = 0;
		await script({
			forBot: {
				Clerk: [
					{ tool: "tool_search", args: { query: "saved_steps" } },
					{ tool: "saved_steps", args: { action: "replay", label: "download statement", values: { month: "april" } } },
					{ tool: "saved_steps", args: { action: "replay", label: "download statement", values: { month: "april" }, from: 4 } },
					"Done: April's statement is downloaded.",
				],
			},
		});
		socket.send({ type: "submit", botId: bot.id, text: "now april's statement", requestId: "r-second" });
		await expect.poll(() => socket.messages(bot.id).at(-1), { timeout: 40_000 }).toBe("assistant: Done: April's statement is downloaded.");
		expect(fake.stepsActs).toEqual([
			{ do: "type", name: "Search", text: "april" },
			{ do: "click", name: "Download statement" },
		]);
		expect((await results("Clerk")).some((text) => /Step 3 types a secret, which saved steps never keep: fill ref \d+ yourself/.test(text))).toBe(true);
		expect((await results("Clerk")).some((text) => text.includes('Replayed "Download statement" from step 4: 1 step ran.'))).toBe(true);
		expect((await list())[0]).toMatchObject({ replays: 1, lastOutcome: { ok: true } });

		await script({ forBot: { Clerk: [{ tool: "tool_search", args: { query: "saved_steps" } }, { tool: "saved_steps", args: { action: "replay", label: "Download statement" } }, "It needs the month."] } });
		socket.send({ type: "submit", botId: bot.id, text: "and the next one", requestId: "r-third" });
		await expect.poll(() => socket.messages(bot.id).at(-1), { timeout: 40_000 }).toBe("assistant: It needs the month.");
		expect((await results("Clerk")).some((text) => text.includes("These saved steps need values for: month."))).toBe(true);
		expect((await client.delete(`/api/bots/${bot.id}/saved-steps/${entry!.id}`)).status).toBe(200);
		expect(await list()).toEqual([]);
		expect((await client.delete(`/api/bots/${bot.id}/saved-steps/${entry!.id}`)).status).toBe(404);
		socket.ws.close();
	}, 120_000);

	it("names the saved steps in the bot's prompt", async () => {
		const { client, accountId, bot } = await accountWithBot(front, "Namer");
		await scopedDatabase(pool).account(accountId, (sql) => grantCredits(sql, accountId, 1_000, `grant-${crypto.randomUUID()}`));
		await script({
			forBot: {
				Namer: [
					{ tool: "browser_navigate", args: { url: "https://steps.example/" } },
					{ tool: "browser_act", args: { ref: "103", do: "click" } },
					{ tool: "tool_search", args: { query: "saved_steps" } },
					{ tool: "saved_steps", args: { action: "save", label: "Open statements" } },
					"Saved.",
					"Hello again.",
				],
			},
		});
		const socket = await open(client, bot.id);
		socket.send({ type: "submit", botId: bot.id, text: "open the statements page", requestId: "r-a" });
		await expect.poll(() => socket.messages(bot.id).at(-1), { timeout: 40_000 }).toBe("assistant: Saved.");
		socket.send({ type: "submit", botId: bot.id, text: "hi", requestId: "r-b" });
		await expect.poll(() => socket.messages(bot.id).at(-1), { timeout: 40_000 }).toBe("assistant: Hello again.");
		const { requests } = (await (await fetch(`${models()}/__requests`)).json()) as { requests: { bot?: string; system: string }[] };
		expect(requests.filter((request) => request.bot === "Namer").at(-1)!.system).toContain(
			"Browser tasks you saved as steps (replay one with saved_steps, found with tool_search, instead of doing it again by hand):\n- Open statements (steps.example)",
		);
		socket.ws.close();
	}, 120_000);

	it("keeps the steps and the computer model of a turn when its owner writes while it waits for a busy model", async () => {
		const { client, accountId, bot } = await accountWithBot(front, "Patient");
		await scopedDatabase(pool).account(accountId, (sql) => grantCredits(sql, accountId, 1_000, `grant-${crypto.randomUUID()}`));
		expect((await client.put("/api/settings/computer-model", { model: { provider: "fake", modelId: "fake-fast" } })).status).toBe(200);
		await script({
			forBot: {
				Patient: [
					{ tool: "browser_navigate", args: { url: "https://steps.example/" } },
					{ tool: "browser_act", args: { ref: "101", do: "type", text: "march" } },
					{ error: "Overloaded", status: 529 },
					{ error: "Overloaded", status: 529 },
					{ tool: "browser_act", args: { ref: "104", do: "click" } },
					{ tool: "tool_search", args: { query: "saved_steps" } },
					{ tool: "saved_steps", args: { action: "save", label: "Download statement", description: "This month's statement", inputs: { march: "month" } } },
					"Downloaded.",
				],
			},
		});
		const asked = async () =>
			((await (await fetch(`${models()}/__requests`)).json()) as { requests: { bot?: string; model: string }[] }).requests.filter((request) => request.bot === "Patient").map((request) => request.model);
		const socket = await open(client, bot.id);
		socket.send({ type: "submit", botId: bot.id, text: "download my march statement from steps.example", requestId: "r-patient" });
		await expect.poll(async () => (await asked()).length, { timeout: 40_000 }).toBe(4);
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		socket.send({ type: "submit", botId: bot.id, text: "the newest one, please", requestId: "r-patient-2" });
		await expect.poll(() => socket.messages(bot.id).at(-1), { timeout: 40_000 }).toBe("assistant: Downloaded.");
		const { savedSteps } = (await (await client.get(`/api/bots/${bot.id}/saved-steps`)).json()) as { savedSteps: SavedSteps[] };
		expect({ models: (await asked()).slice(0, 6), steps: savedSteps[0]?.steps }).toEqual({
			models: ["fake-model", ...Array.from({ length: 5 }, () => "fake-fast")],
			steps: ["open https://steps.example/", 'type textbox "Search" "{{month}}"', 'click button "Download statement"'],
		});
		socket.ws.close();
	}, 120_000);

	it("carries on from the bot's own model when the computer model fails for good", async () => {
		const { client, accountId, bot } = await accountWithBot(front, "Carrier");
		await scopedDatabase(pool).account(accountId, (sql) => grantCredits(sql, accountId, 1_000, `grant-${crypto.randomUUID()}`));
		expect((await client.put("/api/settings/computer-model", { model: { provider: "fake", modelId: "fake-fast" } })).status).toBe(200);
		expect((await client.put("/api/settings/backup-models", { models: [{ provider: "fake", modelId: "fake-fast" }] })).status).toBe(200);
		await script({ forBot: { Carrier: [{ tool: "browser_navigate", args: { url: "https://steps.example/" } }, { error: "401 Unauthorized: invalid api key" }, "The page is open."] } });
		const socket = await open(client, bot.id);
		socket.send({ type: "submit", botId: bot.id, text: "open steps.example", requestId: "r-carrier" });
		await expect.poll(() => socket.messages(bot.id).at(-1), { timeout: 40_000 }).toBe("assistant: The page is open.");
		expect((await harness.database.query("SELECT value FROM bot_meta WHERE bot_id = $1 AND key = 'computer_return'", [bot.id])).rows).toEqual([{ value: "" }]);
		socket.ws.close();
	}, 120_000);

	it("keeps a one-task login, the screen model and the steps of one turn that waits for a busy model while its owner writes", async () => {
		const { client, accountId, bot } = await accountWithBot(front, "Combined");
		await scopedDatabase(pool).account(accountId, (sql) => grantCredits(sql, accountId, 1_000, `grant-${crypto.randomUUID()}`));
		expect((await client.put("/api/settings/computer-model", { model: { provider: "fake", modelId: "fake-fast" } })).status).toBe(200);
		const origin = "https://steps.example";
		expect((await client.post("/api/vault", { kind: "login", name: "Steps login", origin, value: JSON.stringify({ username: "saved", password: "pw-saved" }) })).status).toBe(200);
		const vault = async () => ((await (await client.get("/api/vault")).json()) as { items: VaultItem[] }).items;
		const saved = await vault();
		const forBot = (replies: Reply[]) => script({ forBot: { Combined: replies } });
		await forBot([
			{ tool: "tool_search", args: { query: "request_secret ask the owner to add a credential, saved_steps" } },
			{ tool: "request_secret", args: { name: "Steps login", origin, kind: "login" } },
			{ tool: "browser_navigate", args: { url: `${origin}/` } },
			{ error: "Overloaded", status: 529 },
			{ error: "Overloaded", status: 529 },
		]);
		const asked = async () =>
			((await (await fetch(`${models()}/__requests`)).json()) as { requests: { bot?: string; model: string }[] }).requests.filter((request) => request.bot === "Combined").map((request) => request.model);
		const socket = await open(client, bot.id);
		const card = () => socket.view(bot.id)?.entries.find((entry) => entry.kind === "card" && entry.card.type === "secret-request");
		socket.send({ type: "submit", botId: bot.id, text: "sign in to steps.example", requestId: "r-combined" });
		await expect.poll(card, { timeout: 30_000 }).toBeDefined();
		await expect.poll(() => socket.view(bot.id)?.running, { timeout: 30_000 }).toBe(false);
		expect((await client.post(`/api/bots/${bot.id}/entries/${card()!.id}/secret`, { username: "ada", value: "pw-once", once: true })).status).toBe(200);
		const given = (await vault()).find((item) => item.id !== saved[0]!.id)!;
		await expect.poll(async () => (await asked()).length, { timeout: 40_000 }).toBe(5);
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		expect(await vault()).toEqual([given, ...saved]);
		await forBot([
			{ tool: "browser_act", args: { ref: "105", do: "type", vaultItem: given.id, field: "password" } },
			{ tool: "saved_steps", args: { action: "save", label: "Sign in", description: "Signs in" } },
			"Signed in.",
		]);
		socket.send({ type: "submit", botId: bot.id, text: "take the work account", requestId: "r-combined-2" });
		await expect.poll(() => socket.messages(bot.id).at(-1), { timeout: 40_000 }).toBe("assistant: Signed in.");
		const seen = (await (await fetch(`${models()}/__seen?text=${encodeURIComponent("Filled the password from the vault item")}`)).json()) as { count: number };
		expect(seen.count).toBeGreaterThan(0);
		expect((await asked()).slice(2)).toEqual(["fake-model", "fake-fast", "fake-fast", "fake-fast", "fake-fast", "fake-model"]);
		const { savedSteps } = (await (await client.get(`/api/bots/${bot.id}/saved-steps`)).json()) as { savedSteps: SavedSteps[] };
		expect(savedSteps[0]?.steps).toEqual(["open https://steps.example/", 'type textbox "Password" (password from the vault)']);
		await expect.poll(vault, { timeout: 15_000 }).toEqual(saved);
		socket.ws.close();
	}, 120_000);
});
