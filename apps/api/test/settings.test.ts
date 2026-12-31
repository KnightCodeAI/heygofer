import { testServerUrl } from "@heygofer/db/testing";
import type { Bot, HomeRouting, Tailscale } from "@heygofer/protocol";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { accountWithBot, type ApiHarness, openApiHarness, socketTicket, uiSocket } from "./support/api-harness.ts";

describe.skipIf(!testServerUrl)("settings", () => {
	let harness: ApiHarness;
	let front = "";

	beforeAll(async () => {
		harness = await openApiHarness();
		front = (await harness.start({ idleMs: 30_000 })).base;
	}, 180_000);

	afterAll(async () => {
		await harness?.close();
	});

	const json = async <T>(response: Response) => {
		if (!response.ok) throw new Error(`${response.status} ${await response.text()}`);
		return (await response.json()) as T;
	};
	const model = (path: string, body?: unknown) =>
		fetch(`${harness.models.url.replace(/\/v1$/, "")}${path}`, body === undefined ? {} : { method: "POST", body: JSON.stringify(body) });
	const requests = async (bot: string) =>
		((await (await model("/__requests")).json()) as { requests: { bot?: string; model: string; system: string }[] }).requests.filter((request) => request.bot === bot);
	const run = async (client: Parameters<typeof socketTicket>[0], botId: string, text: string, last: string) => {
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId });
		await expect.poll(() => socket.view(botId), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId, text, requestId: `r-${crypto.randomUUID()}` });
		const said = () =>
			(socket.view(botId)?.entries ?? []).flatMap((entry) =>
				(entry.kind === "message" && !entry.streaming) || entry.kind === "event" ? [entry] : [],
			);
		const rows = () => said().map((entry) => `${entry.kind}:${entry.text}`);
		await expect.poll(() => rows().some((row) => row.includes(last)), { timeout: 30_000 }).toBe(true);
		socket.ws.close();
		return rows();
	};

	it("keeps only the account's own models as backups, each once, with a thinking level only where the model has one", async () => {
		const { client } = await accountWithBot(front, "Keeper");
		const kept = await json<{ models: unknown[] }>(
			await client.put("/api/settings/backup-models", {
				models: [
					{ provider: "fake", modelId: "fake-fast", thinking: "low" },
					{ provider: "fake", modelId: "fake-fast" },
					{ provider: "elsewhere", modelId: "not-mine" },
				],
			}),
		);
		expect(kept.models).toEqual([{ provider: "fake", modelId: "fake-fast" }]);
		expect((await json<{ models: unknown[] }>(await client.get("/api/settings/backup-models"))).models).toEqual(kept.models);
	});

	it("refuses a model for using the computer that cannot read images, or that the account does not have", async () => {
		const { client } = await accountWithBot(front, "Viewer");
		const text = await client.put("/api/settings/computer-model", { model: { provider: "fake", modelId: "fake-fast" } });
		expect(text.status).toBe(400);
		expect(await text.text()).toMatch(/cannot read images/);
		const missing = await client.put("/api/settings/computer-model", { model: { provider: "elsewhere", modelId: "not-mine" } });
		expect(missing.status).toBe(400);
		expect(await json<{ model?: unknown }>(await client.get("/api/settings/computer-model"))).toEqual({});
		expect(await json<{ model?: unknown }>(await client.put("/api/settings/computer-model", {}))).toEqual({});
	});

	it("says what failed when there is no backup, and carries on with the backup when there is one", async () => {
		const { client, bot, accountId } = await accountWithBot(front, "Faller");
		await harness.models.script({ forBot: { Faller: [{ error: "401 Unauthorized: invalid api key" }] } });
		const alone = await run(client, bot.id, "hello", "did not answer");
		expect(alone.at(-1)).toMatch(/^event:.* did not answer \(401 Unauthorized: invalid api key\)\. Add backup models in Settings/);

		await client.put("/api/settings/backup-models", { models: [{ provider: "fake", modelId: "fake-fast" }] });
		await harness.models.script({ forBot: { Faller: [{ error: "401 Unauthorized: invalid api key" }, "From the backup."] } });
		const rows = await run(client, bot.id, "hello again", "From the backup.");
		expect(rows.some((row) => /^event:.* did not answer\. Carrying on with /.test(row))).toBe(true);
		expect((await requests("Faller")).at(-1)!.model).toBe("fake-fast");
		expect((await json<{ model?: { modelId: string } }>(await client.get(`/api/bots/${bot.id}`))).model?.modelId).toBe("fake-model");
		const rests = async () =>
			(await harness.database.query<{ value: Record<string, { until: number; failures: number }> }>("SELECT value FROM account_docs WHERE account_id = $1 AND key = 'model-rest'", [accountId])).rows[0]?.value ?? {};
		const rested = (await rests())["fake/fake-model"]!;
		expect(rested.failures).toBe(2);
		expect(rested.until - Date.now()).toBeGreaterThan(5 * 60_000);
		await harness.models.script({ forBot: { Faller: ["Still the backup."] } });
		await run(client, bot.id, "and again", "Still the backup.");
		expect((await requests("Faller")).at(-1)!.model).toBe("fake-fast");
		await harness.database.query("UPDATE account_docs SET value = jsonb_set(value, '{fake/fake-model,until}', '0') WHERE account_id = $1 AND key = 'model-rest'", [accountId]);
		await harness.models.script({ forBot: { Faller: ["Home again."] } });
		await run(client, bot.id, "and once more", "Home again.");
		expect((await requests("Faller")).at(-1)!.model).toBe("fake-model");
		await expect.poll(async () => (await rests())["fake/fake-model"], { timeout: 10_000 }).toBeUndefined();
	}, 120_000);

	it("sends quick updates in the bot's name while it works, and none once the owner turns them off", async () => {
		const { client, bot } = await accountWithBot(front, "Updater");
		await harness.models.script({
			forBot: { Updater: [{ tool: "set_status", args: { status: "Comparing the plans" }, delayMs: 2_000 }, { text: "Northwind is cheapest.", delayMs: 17_000 }] },
			beatsFor: { Updater: ["GENERAL", "A short table of price and classes"] },
		});
		const rows = await run(client, bot.id, "Compare the three gym plans", "Northwind is cheapest.");
		expect(rows).toEqual([
			"message:Compare the three gym plans",
			"message:One sec",
			"message:A short table of price and classes",
			"message:Northwind is cheapest.",
		]);
		const prompts = ((await (await model("/__beats")).json()) as { prompts: { bot: string; prompt: string }[] }).prompts.filter((item) => item.bot === "Updater");
		expect(prompts[1]!.prompt).toContain("Comparing the plans");
		expect((await requests("Updater")).at(-1)!.system).toContain("the app sends a short ack in your name");

		expect((await client.patch("/api/account", { quickUpdates: false, talkingStyle: "casual" })).status).toBe(200);
		await harness.models.script({
			forBot: { Updater: [{ tool: "set_status", args: { status: "Comparing again" }, delayMs: 2_000 }, { text: "Still Northwind.", delayMs: 6_000 }] },
			beatsFor: { Updater: ["I'll compare them again"] },
		});
		const quiet = await run(client, bot.id, "Compare them again", "Still Northwind.");
		expect(quiet.slice(-2)).toEqual(["message:Compare them again", "message:Still Northwind."]);
		const system = (await requests("Updater")).at(-1)!.system;
		expect(system).not.toContain("the app sends a short ack in your name");
		expect(system).toContain("relaxed, quick, a little playful");
	}, 90_000);

	it("moves to the backup when the model sends nothing for 20 seconds", async () => {
		const { client, bot } = await accountWithBot(front, "Silent");
		await client.put("/api/settings/backup-models", { models: [{ provider: "fake", modelId: "fake-fast" }] });
		await harness.models.script({ forBot: { Silent: [{ text: "Too late.", delayMs: 40_000 }, "From the backup."] } });
		const rows = await run(client, bot.id, "hello", "From the backup.");
		expect(rows).toEqual(["message:hello", "event:fake-model did not answer. Carrying on with fake-fast.", "message:From the backup."]);
		expect((await requests("Silent")).at(-1)!.model).toBe("fake-fast");
	}, 90_000);

	it("moves to the backup when the database fails once while the run is handed over", async () => {
		const { client, bot } = await accountWithBot(front, "Handed");
		await client.put("/api/settings/backup-models", { models: [{ provider: "fake", modelId: "fake-fast" }] });
		await harness.database.query(`
			CREATE SEQUENCE hiccups;
			CREATE FUNCTION hiccup() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN
				IF nextval('hiccups') = 1 THEN RAISE EXCEPTION 'a passing error'; END IF;
				RETURN NEW;
			END $$;
			CREATE TRIGGER hiccup BEFORE INSERT ON run_inputs FOR EACH ROW WHEN (NEW.request_id LIKE 'backup:${bot.id}:%') EXECUTE FUNCTION hiccup();`);
		const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
		try {
			await harness.models.script({ forBot: { Handed: [{ error: "401 Unauthorized: invalid api key" }, "From the backup."] } });
			const rows = await run(client, bot.id, "hello", "From the backup.");
			expect(rows).toEqual(["message:hello", "event:fake-model did not answer. Carrying on with fake-fast.", "message:From the backup."]);
			expect((await harness.database.query<{ tries: string }>("SELECT last_value AS tries FROM hiccups")).rows).toEqual([{ tries: "2" }]);
			expect(logged.mock.calls.filter(([text]) => String(text).includes("trying once more"))).toHaveLength(1);
		} finally {
			logged.mockRestore();
			await harness.database.query("DROP TRIGGER hiccup ON run_inputs; DROP FUNCTION hiccup; DROP SEQUENCE hiccups");
		}
	}, 60_000);

	it("offers Try again on the note that ends a failed run, and runs it again once", async () => {
		const { client, bot } = await accountWithBot(front, "Retrier");
		await harness.models.script({ forBot: { Retrier: [{ error: "401 Unauthorized: invalid api key" }, "Answered on the second try."] } });
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId: bot.id, text: "hello", requestId: `r-${crypto.randomUUID()}` });
		const note = () => socket.view(bot.id)?.entries.findLast((entry) => entry.kind === "event");
		await expect.poll(() => note(), { timeout: 30_000 }).toMatchObject({ kind: "event", retry: true });
		const id = note()!.id;
		socket.send({ type: "retry", botId: bot.id, entryId: id });
		await expect
			.poll(() => socket.view(bot.id)?.entries.some((entry) => entry.kind === "message" && entry.text === "Answered on the second try."), { timeout: 30_000 })
			.toBe(true);
		expect(socket.view(bot.id)?.entries.find((entry) => entry.id === id)).not.toHaveProperty("retry");
		const asked = (await requests("Retrier")).length;
		socket.send({ type: "retry", botId: bot.id, entryId: id });
		await new Promise((resolve) => setTimeout(resolve, 1_500));
		expect((await requests("Retrier")).length).toBe(asked);
		socket.ws.close();
	}, 60_000);

	it("says on the status line that the model is asked again while a failed call waits", async () => {
		const { client, bot } = await accountWithBot(front, "Waiter");
		await harness.models.script({ forBot: { Waiter: [{ error: "503 Service Unavailable: overloaded" }, "Back now."] } });
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId: bot.id, text: "are you there", requestId: `r-${crypto.randomUUID()}` });
		const seen: (string | undefined)[] = [];
		await expect
			.poll(() => (seen.push(socket.view(bot.id)?.activity), socket.messages(bot.id)), { timeout: 60_000, interval: 100 })
			.toContain("assistant: Back now.");
		expect(seen).toContain("The model didn't answer. Trying again…");
		socket.ws.close();
	}, 90_000);

	it("masks the owner's saved secret values in the bot's reply", async () => {
		const { client, bot } = await accountWithBot(front, "Quoter");
		expect((await client.post("/api/vault", { kind: "env", name: "T_DEPLOY", value: "deploy-key-98765" })).status).toBe(200);
		await harness.models.script({ forBot: { Quoter: ["The variable holds deploy-key-98765."] } });
		await run(client, bot.id, "what is in T_DEPLOY?", "The variable holds [secret removed].");
	}, 60_000);

	it("offers no Try again when the provider's content filter refused the reply", async () => {
		const { client, bot } = await accountWithBot(front, "Filtered");
		await harness.models.script({ forBot: { Filtered: [{ error: "400 content_filter: the response was blocked" }] } });
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId: bot.id, text: "hello", requestId: `r-${crypto.randomUUID()}` });
		const note = () => socket.view(bot.id)?.entries.findLast((entry) => entry.kind === "event");
		await expect.poll(() => note()?.text, { timeout: 30_000 }).toContain("content filter");
		expect(note()).not.toHaveProperty("retry");
		socket.ws.close();
	}, 60_000);

	it("keeps the owner's notification choices: every kind on at first, previews off", async () => {
		const { client } = await accountWithBot(front, "Notifier");
		expect(await json(await client.get("/api/settings/notifications"))).toEqual({ needsYou: true, replies: true, routines: true, prepared: true, problems: true, previews: false });
		expect(await json(await client.patch("/api/settings/notifications", { routines: false, previews: true }))).toEqual({ needsYou: true, replies: true, routines: false, prepared: true, problems: true, previews: true });
		expect(await json(await client.get("/api/settings/notifications"))).toMatchObject({ routines: false, previews: true });
	}, 60_000);

	it("stores home routing and Tailscale, and serves no 1Password route", async () => {
		const { client } = await accountWithBot(front, "Router");
		expect(await json<HomeRouting>(await client.get("/api/settings/home-routing"))).toEqual({ enabled: false, route: "desktop", failClosed: true, allowedPrivateHosts: [] });
		expect(await json<HomeRouting>(await client.patch("/api/settings/home-routing", { enabled: true, allowedPrivateHosts: ["192.168.1.5:8080"] }))).toMatchObject({
			enabled: true,
			route: "desktop",
			allowedPrivateHosts: ["192.168.1.5:8080"],
		});
		expect(await json<Tailscale>(await client.post("/api/settings/tailscale", { authKey: "tskey-auth-test", exitNode: "home" }))).toEqual({ joined: true, hasKey: true, exitNode: "home" });
		expect(await json<Tailscale>(await client.get("/api/settings/tailscale"))).toEqual({ joined: true, hasKey: true, exitNode: "home" });
		expect(await json<Tailscale>(await client.delete("/api/settings/tailscale"))).toEqual({ joined: false, hasKey: false });
		expect((await client.get("/api/settings/1password")).status).toBe(404);
	}, 60_000);

	it("stores a bot's name trimmed and refuses one that is only spaces, on create and on rename", async () => {
		const { client, bot } = await accountWithBot(front, "Namer");
		const blank = await client.post("/api/bots", { name: "   " });
		expect(blank.status).toBe(400);
		expect(((await blank.json()) as { error: string }).error).toBe("name_required");
		const padded = await json<{ id: string; name: string }>(await client.post("/api/bots", { name: "  Padded  " }));
		expect(padded.name).toBe("Padded");
		const rename = await client.patch(`/api/bots/${bot.id}`, { name: " " });
		expect(rename.status).toBe(400);
		expect(((await json<{ name: string }>(await client.get(`/api/bots/${bot.id}`))).name)).toBe("Namer");
	});

	it("gives a bot made from a template its example tasks, and keeps the owner's own trimmed, once each, three at most", async () => {
		const { client, bot } = await accountWithBot(front, "Starter");
		expect((await json<Bot>(await client.get(`/api/bots/${bot.id}`))).starters).toBeUndefined();
		const reviewer = await json<Bot>(await client.post("/api/bots", { name: "Reviewer", templateId: "pr-reviewer" }));
		expect(reviewer.starters).toHaveLength(3);
		expect(reviewer.starters?.[0]).toBe("Review my latest open pull request");
		const edited = await json<Bot>(
			await client.patch(`/api/bots/${bot.id}`, { starters: ["  Plan   my week ", "", "Plan my week"] }),
		);
		expect(edited.starters).toEqual(["Plan my week"]);
		const tooMany = await client.patch(`/api/bots/${bot.id}`, { starters: ["a", "b", "c", "d"] });
		expect(tooMany.status).toBe(400);
		expect((await json<Bot>(await client.patch(`/api/bots/${bot.id}`, { starters: [] }))).starters).toBeUndefined();
	});

	it("starts a new bot's history at its first instructions, and adds a version only when they change", async () => {
		const { client } = await accountWithBot(front, "Scout");
		const bot = await json<Bot>(await client.post("/api/bots", { name: "Planner", instructions: "Be brief." }));
		const versions = async () =>
			(await json<{ versions: { version: number; text: string }[] }>(await client.get(`/api/bots/${bot.id}/instructions`))).versions.map((v) => [v.version, v.text]);
		expect(await versions()).toEqual([[1, "Be brief."]]);
		await json(await client.patch(`/api/bots/${bot.id}`, { purpose: "Plans trips" }));
		expect(await versions()).toEqual([[1, "Be brief."]]);
		await json(await client.patch(`/api/bots/${bot.id}`, { instructions: "Be very brief." }));
		expect(await versions()).toEqual([[1, "Be brief."], [2, "Be very brief."]]);
		const settings = await harness.database.query<{ version: number; value: { instructions: string } }>("SELECT version, value FROM bot_settings_history WHERE bot_id = $1 ORDER BY version", [bot.id]);
		expect(settings.rows.map((row) => row.value.instructions)).toEqual(["Be brief.", "Be brief."]);
	});
});
