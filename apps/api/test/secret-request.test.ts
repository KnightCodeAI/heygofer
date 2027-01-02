import { createServer, type Server } from "node:http";
import { fireDue, fireRoutine } from "@heygofer/adapters";
import { scopedDatabase } from "@heygofer/db";
import { testServerUrl } from "@heygofer/db/testing";
import type { Approval, InboxItem, Routine, Run, VaultItem } from "@heygofer/protocol";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accountWithBot, type ApiHarness, type Browser, openApiHarness, socketTicket, uiSocket } from "./support/api-harness.ts";
import type { Reply } from "./support/fake-model-server.ts";

describe.skipIf(!testServerUrl)("secret requests and credentialed calls", () => {
	let harness: ApiHarness;
	let front = "";
	let started: Awaited<ReturnType<ApiHarness["start"]>>;
	let service: Server;
	let serviceOrigin = "";
	const received: { method: string; path: string; auth: string }[] = [];

	beforeAll(async () => {
		harness = await openApiHarness();
		service = createServer((request, response) => {
			const auth = request.headers.authorization ?? "";
			received.push({ method: request.method ?? "", path: request.url ?? "", auth });
			response.setHeader("content-type", "application/json");
			if (request.url?.startsWith("/status/")) response.statusCode = Number(request.url.slice(8));
			response.end(JSON.stringify({ created: true, echoed: auth }));
		});
		await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
		serviceOrigin = `http://127.0.0.1:${(service.address() as { port: number }).port}`;
		started = await harness.start({ idleMs: 30_000, devVaultOrigins: [serviceOrigin] });
		front = started.base;
	}, 180_000);

	afterAll(async () => {
		await new Promise((resolve) => service?.close(resolve));
		await harness?.close();
	});

	const script = (bot: string, replies: Reply[]) =>
		harness.models.script({ forBot: { [bot]: replies } });
	const requests = async (bot: string) =>
		((await (await fetch(`${harness.models.url.replace(/\/v1$/, "")}/__requests`)).json()) as { requests: { bot?: string; recent: string }[] }).requests.filter(
			(request) => request.bot === bot,
		);
	const vault = async (client: Browser) => ((await (await client.get("/api/vault")).json()) as { items: VaultItem[] }).items;
	const open = async (client: Browser, botId: string, text: string) => {
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId });
		await expect.poll(() => socket.view(botId), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId, text, requestId: `r-${crypto.randomUUID()}` });
		return socket;
	};

	it("shows a credential request as a card, resumes the bot on the answer, and forgets a one-task value when the task ends", async () => {
		const { client, bot } = await accountWithBot(front, "Keeper");
		await script("Keeper", [
			{ tool: "tool_search", args: { query: "request_secret ask the owner to add a credential" } },
			{ tool: "request_secret", args: { name: "Billing API", origin: "https://api.example.com", kind: "api" } },
			"Thanks, using it now.",
		]);
		const socket = await open(client, bot.id, "check the invoices");
		const card = () => socket.view(bot.id)?.entries.find((entry) => entry.kind === "card" && entry.card.type === "secret-request");
		await expect.poll(card, { timeout: 30_000 }).toMatchObject({ card: { name: "Billing API", origin: "https://api.example.com", kind: "api", state: "open" } });
		const inbox = async () => ((await (await client.get("/api/inbox")).json()) as { items: InboxItem[] }).items.filter((item) => !item.done);
		expect((await inbox()).some((item) => item.entryId === card()!.id)).toBe(true);
		await expect.poll(() => socket.view(bot.id)?.running, { timeout: 30_000 }).toBe(false);
		expect(socket.messages(bot.id).filter((message) => message.startsWith("assistant:"))).toEqual([]);

		expect((await client.post(`/api/bots/${bot.id}/entries/${card()!.id}/secret`, { value: "sk_live_one_task_only", once: true })).status).toBe(200);
		await expect.poll(() => socket.messages(bot.id), { timeout: 30_000 }).toContain("assistant: Thanks, using it now.");
		expect((await harness.database.query("SELECT status FROM durable_submissions WHERE request_id = $1", [JSON.stringify(`secret:${card()!.id}`)])).rows).toEqual([{ status: "done" }]);
		expect(card()).toMatchObject({ card: { state: "once" } });
		expect((await inbox()).some((item) => item.entryId === card()!.id)).toBe(false);
		expect(JSON.stringify(socket.view(bot.id)!.entries)).not.toMatch(/card-answer|sk_live_one_task_only/);
		await expect.poll(async () => (await vault(client)).some((item) => item.name === "Billing API"), { timeout: 15_000 }).toBe(false);
		await client.post(`/api/bots/${bot.id}/entries/${card()!.id}/secret`, { value: "again" });
		expect((await vault(client)).some((item) => item.name === "Billing API")).toBe(false);
		socket.ws.close();
	}, 90_000);

	const handedOver = async (name: string, text: string, value: string, replies: Reply[], prepare?: (client: Browser) => Promise<unknown>) => {
		const { client, bot, accountId } = await accountWithBot(front, name);
		await prepare?.(client);
		await script(name, [
			{ tool: "tool_search", args: { query: "request_secret ask the owner to add a credential, call_with_secret call an API with a vault credential" } },
			{ tool: "request_secret", args: { name: "Billing API", origin: serviceOrigin, kind: "api" } },
			...replies,
		]);
		const socket = await open(client, bot.id, text);
		const card = () => socket.view(bot.id)?.entries.find((entry) => entry.kind === "card" && entry.card.type === "secret-request");
		await expect.poll(card, { timeout: 30_000 }).toBeDefined();
		await expect.poll(() => socket.view(bot.id)?.running, { timeout: 30_000 }).toBe(false);
		const before = (await requests(name)).length;
		expect((await client.post(`/api/bots/${bot.id}/entries/${card()!.id}/secret`, { value, once: true })).status).toBe(200);
		const kept = async () => (await vault(client)).some((item) => item.name === "Billing API");
		return { client, bot, accountId, socket, kept, asked: async () => (await requests(name)).length - before };
	};
	const look = { tool: "set_status", args: { status: "Looking" } };

	it.each([
		["the model was busy for a moment", "Waiter", [look, { error: "Overloaded", status: 529 }]],
		["a backup model carries the turn on", "Relay", [look, { error: "401 Unauthorized: invalid api key" }]],
		["the finish check sent the bot on", "Halfway", ["I have the key. Next I'll read the invoices."]],
	] as [string, string, Reply[]][])("keeps a one-task value when %s, and forgets it when the task ends", async (_when, name, first) => {
		const text = `check the three invoices of ${name} and tell me which are open`;
		if (name !== "Relay") await harness.models.script({ finishFor: { [text]: '{"verdict": "continue", "missing": "The invoices are not read yet."}' } });
		const { bot, socket, kept } = await handedOver(name, text, `sk_live_${name}_only`, [...first, { tool: "call_with_secret", args: { name: "Billing API", url: `${serviceOrigin}/${name}` } }, ...(name === "Waiter" ? ["One invoice may be open."] : []), "One invoice is open."], (client) => (name === "Relay" ? client.put("/api/settings/backup-models", { models: [{ provider: "fake", modelId: "fake-fast" }] }) : Promise.resolve()));
		await expect.poll(() => socket.messages(bot.id), { timeout: 40_000 }).toContain("assistant: One invoice is open.");
		expect(received.splice(0)).toEqual([{ method: "GET", path: `/${name}`, auth: `Bearer sk_live_${name}_only` }]);
		await expect.poll(kept, { timeout: 15_000 }).toBe(false);
		const { rows } = await harness.database.query("SELECT value FROM bot_meta WHERE bot_id = $1 AND key = 'once_secrets'", [bot.id]);
		expect(rows).toEqual([{ value: "[]" }]);
		if (name === "Waiter") {
			const [stored] = (await harness.database.query("SELECT value FROM bot_meta WHERE bot_id = $1 AND key = 'finish_check'", [bot.id])).rows as { value: string }[];
			const { steps } = JSON.parse(stored!.value) as { steps: string[] };
			expect(steps.map((step) => step.split(" ")[1])).toEqual(["set_status", "call_with_secret"]);
			const used = await harness.database.query("SELECT SUM(input)::int AS input, SUM(output)::int AS output FROM usage WHERE bot_id = $1 AND NOT helper", [bot.id]);
			expect(used.rows).toEqual([{ input: 60, output: 30 }]);
		}
		socket.ws.close();
	}, 90_000);

	it("forgets a one-task value when the owner stops the turn while it waits for a busy model", async () => {
		const { bot, socket, kept, asked } = await handedOver("Halter", "read the invoices", "sk_live_halted", [look, ...Array.from({ length: 4 }, () => ({ error: "Overloaded", status: 529 }))]);
		await expect.poll(asked, { timeout: 30_000 }).toBe(3);
		await new Promise((resolve) => setTimeout(resolve, 2_000));
		expect([await asked(), await kept()]).toEqual([3, true]);
		socket.send({ type: "stop", botId: bot.id });
		await expect.poll(kept, { timeout: 15_000 }).toBe(false);
		expect(await asked()).toBe(3);
		socket.ws.close();
	}, 60_000);

	it.each([
		["is cleared while it waits for a busy model", "Cleaner", [look, ...Array.from({ length: 4 }, () => ({ error: "Overloaded", status: 529 }))]],
		["fails for good", "Failer", [look, { error: "401 Unauthorized: invalid api key" }]],
	] as [string, string, Reply[]][])("forgets a one-task value when the turn %s", async (_when, name, replies) => {
		const { client, bot, socket, kept, asked } = await handedOver(name, "read the invoices", "sk_live_ended", replies);
		await expect.poll(asked, { timeout: 30_000 }).toBe(name === "Failer" ? 2 : 3);
		if (name === "Cleaner") {
			await new Promise((resolve) => setTimeout(resolve, 2_000));
			expect([await asked(), await kept()]).toEqual([3, true]);
			expect((await client.post(`/api/bots/${bot.id}/clear`, {})).status).toBe(200);
		}
		await expect.poll(kept, { timeout: 15_000 }).toBe(false);
		socket.ws.close();
	}, 60_000);

	it.each(["Allowed", "Refused", "Lapsed", "Wiped"])("keeps a one-task value for the approval card that needs it, and forgets it when the card is done: %s", async (name) => {
		const value = `sk_live_${name}_card`;
		const post = { tool: "call_with_secret", args: { name: "Billing API", url: `${serviceOrigin}/${name}`, method: "POST", body: "{}" } };
		const { client, bot, accountId, socket, kept } = await handedOver(name, "pay the open invoice", value, [post, "It is paid."]);
		const pending = async () =>
			((await (await client.post("/api/approvals", { botId: bot.id })).json()) as { approvals: Approval[] }).approvals.filter((approval) => approval.state === "pending");
		await expect.poll(async () => (await pending()).length, { timeout: 30_000 }).toBe(1);
		await expect.poll(() => socket.view(bot.id)?.running, { timeout: 30_000 }).toBe(false);
		await new Promise((resolve) => setTimeout(resolve, 2_000));
		expect(await kept()).toBe(true);
		const [approval] = await pending();
		expect(JSON.stringify([approval, socket.view(bot.id)!.entries])).not.toContain(value);
		if (name === "Allowed") {
			expect((await client.post(`/api/approvals/${approval!.id}`, { decision: "allow" })).status).toBe(200);
			await expect.poll(() => socket.messages(bot.id), { timeout: 30_000 }).toContain("assistant: It is paid.");
		} else if (name === "Refused") expect((await client.post(`/api/approvals/${approval!.id}`, { decision: "deny" })).status).toBe(200);
		else if (name === "Wiped") expect((await client.post(`/api/bots/${bot.id}/clear`, {})).status).toBe(200);
		else {
			const { pool } = started.composition.database;
			const { rows } = await harness.database.query<{ at: string }>("SELECT extract(epoch FROM run_at) * 1000 AS at FROM graphile_worker._private_jobs WHERE key = $1", [`bot-alarm:${bot.id}`]);
			expect(Math.abs(Number(rows[0]?.at) - approval!.expiresAt)).toBeLessThan(1_000);
			await harness.database.query("UPDATE approvals SET expires_at = $2 WHERE id = $1", [approval!.id, Date.now() - 1]);
			await fireDue({ pool, database: scopedDatabase(pool), runner: () => started.api.runner, jobs: started.composition.jobs }, accountId, bot.id);
		}
		await expect.poll(kept, { timeout: 15_000 }).toBe(false);
		expect(received.splice(0)).toEqual(name === "Allowed" ? [{ method: "POST", path: `/${name}`, auth: `Bearer ${value}` }] : []);
		socket.ws.close();
	}, 90_000);

	it("uses a one-task value instead of the saved one with the same name, and leaves the saved one as it was", async () => {
		const call = (path: string, method = "GET") => ({ tool: "call_with_secret", args: { name: "Billing API", url: `${serviceOrigin}/${path}`, method, ...(method === "POST" ? { body: "{}" } : {}) } });
		let saved: VaultItem[] = [];
		const { client, bot, socket } = await handedOver("Twin", "pay the open invoice", "sk_live_this_task", [call("twin-read"), call("twin-pay", "POST"), "It is paid."], async (owner) => {
			expect((await owner.post("/api/vault", { kind: "api", name: "Billing API", origin: serviceOrigin, injection: "bearer", value: "sk_live_saved" })).status).toBe(200);
			saved = await vault(owner);
		});
		const pending = async () =>
			((await (await client.post("/api/approvals", { botId: bot.id })).json()) as { approvals: Approval[] }).approvals.filter((approval) => approval.state === "pending");
		await expect.poll(async () => (await pending()).length, { timeout: 30_000 }).toBe(1);
		await expect.poll(() => socket.view(bot.id)?.running, { timeout: 30_000 }).toBe(false);
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		expect((await vault(client)).filter((item) => item.id === saved[0]!.id)).toEqual(saved);
		expect((await client.post(`/api/approvals/${(await pending())[0]!.id}`, { decision: "allow" })).status).toBe(200);
		await expect.poll(() => socket.messages(bot.id), { timeout: 30_000 }).toContain("assistant: It is paid.");
		await expect.poll(() => vault(client), { timeout: 15_000 }).toEqual(saved);

		await script("Twin", [call("twin-again"), "Nothing is open."]);
		socket.send({ type: "submit", botId: bot.id, text: "look again", requestId: `r-${crypto.randomUUID()}` });
		await expect.poll(() => socket.messages(bot.id), { timeout: 30_000 }).toContain("assistant: Nothing is open.");
		expect(received.splice(0).map(({ path, auth }) => [path, auth])).toEqual([
			["/twin-read", "Bearer sk_live_this_task"],
			["/twin-pay", "Bearer sk_live_this_task"],
			["/twin-again", "Bearer sk_live_saved"],
		]);
		socket.ws.close();
	}, 90_000);

	it("asks for a sign-in as a form: the saved logins for the site are offered, and a username and password make one login", async () => {
		const { client, bot } = await accountWithBot(front, "Signer");
		expect((await client.post("/api/vault", { kind: "login", name: "Shop (work)", origin: "https://shop.example", value: JSON.stringify({ username: "w", password: "p" }) })).status).toBe(200);
		expect((await client.post("/api/vault", { kind: "login", name: "Other site", origin: "https://other.example", value: JSON.stringify({ username: "x", password: "y" }) })).status).toBe(200);
		const ask = { tool: "request_secret", args: { name: "Shop login", origin: "https://shop.example", kind: "login" } };
		await script("Signer", [{ tool: "tool_search", args: { query: "request_secret" } }, ask, "Signing in with it.", ask, "Using the work login.", ask, "Waiting for you."]);
		const socket = await open(client, bot.id, "sign in to the shop");
		const cards = () => (socket.view(bot.id)?.entries ?? []).filter((entry) => entry.kind === "card" && entry.card.type === "secret-request");
		const latest = () => cards().at(-1) as { id: string; card: { state: string; saved?: { id: string; name: string }[]; chose?: string } } | undefined;
		await expect.poll(() => latest()?.card.state, { timeout: 30_000 }).toBe("open");
		expect(latest()!.card.saved?.map((login) => login.name)).toEqual(["Shop (work)"]);

		await client.post(`/api/bots/${bot.id}/entries/${latest()!.id}/secret`, { value: "pw-123", username: "ada@shop.example" });
		await expect.poll(() => socket.messages(bot.id), { timeout: 30_000 }).toContain("assistant: Signing in with it.");
		const made = (await vault(client)).find((item) => item.name === "Shop login");
		expect(made).toMatchObject({ kind: "login", origin: "https://shop.example", fields: ["username", "password"] });
		let told = (await requests("Signer")).at(-1)!.recent;
		expect(told).toContain(`vault item ${made!.id}, fields username and password`);
		expect(told).not.toContain("pw-123");

		socket.send({ type: "submit", botId: bot.id, text: "use my work login this time", requestId: `r-${crypto.randomUUID()}` });
		await expect.poll(() => cards().length, { timeout: 30_000 }).toBe(2);
		const work = latest()!.card.saved!.find((login) => login.name === "Shop (work)")!;
		await client.post(`/api/bots/${bot.id}/entries/${latest()!.id}/secret`, { savedId: work.id });
		await expect.poll(() => socket.messages(bot.id), { timeout: 30_000 }).toContain("assistant: Using the work login.");
		expect(latest()!.card).toMatchObject({ state: "chosen", chose: "Shop (work)" });
		told = (await requests("Signer")).at(-1)!.recent;
		expect(told).toContain(`saved login "Shop (work)" for https://shop.example: vault item ${work.id}`);
		const other = (await vault(client)).find((item) => item.name === "Other site")!;
		socket.send({ type: "submit", botId: bot.id, text: "sign in again", requestId: `r-${crypto.randomUUID()}` });
		await expect.poll(() => cards().length, { timeout: 30_000 }).toBe(3);
		expect((await client.post(`/api/bots/${bot.id}/entries/${latest()!.id}/secret`, { savedId: other.id })).status).toBe(400);

		await client.post(`/api/bots/${bot.id}/entries/${latest()!.id}/secret`, { myself: true });
		await expect.poll(() => socket.messages(bot.id), { timeout: 30_000 }).toContain("assistant: Waiting for you.");
		expect(latest()!.card.state).toBe("myself");
		expect((await requests("Signer")).at(-1)!.recent).toContain("request_takeover");
		socket.ws.close();
	}, 120_000);

	it("stores a login once when the owner sends it again before the first answer is saved", async () => {
		const { client, bot } = await accountWithBot(front, "Twice");
		await script("Twice", [
			{ tool: "tool_search", args: { query: "request_secret" } },
			{ tool: "request_secret", args: { name: "Bank login", origin: "https://bank.example", kind: "login" } },
			"Signing in.",
		]);
		const socket = await open(client, bot.id, "check the balance");
		const card = () => socket.view(bot.id)?.entries.find((entry) => entry.kind === "card" && entry.card.type === "secret-request");
		await expect.poll(card, { timeout: 30_000 }).toBeDefined();
		const owner = new pg.Client({ connectionString: harness.database.ownerUrl });
		await owner.connect();
		try {
			await owner.query("BEGIN");
			await owner.query("SELECT 1 FROM host_entries WHERE id = $1 FOR UPDATE", [card()!.id]);
			const answers = [1, 2].map(() => client.post(`/api/bots/${bot.id}/entries/${card()!.id}/secret`, { value: "pw-123", username: "ada" }));
			await expect
				.poll(
					async () =>
						(
							await harness.database.query(
								"SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
							)
						).rowCount,
					{ timeout: 10_000 },
				)
				.toBe(2);
			await owner.query("COMMIT");
			expect((await Promise.all(answers)).map((answer) => answer.status).sort()).toEqual([200, 409]);
		} finally {
			await owner.end();
		}
		expect((await vault(client)).filter((item) => item.name === "Bank login")).toHaveLength(1);
		socket.ws.close();
	}, 60_000);

	it("takes a one-time code for this task only, as a login field the bot fills without seeing", async () => {
		const { client, bot } = await accountWithBot(front, "Coder");
		await script("Coder", [
			{ tool: "tool_search", args: { query: "request_secret" } },
			{ tool: "request_secret", args: { name: "Shop sign-in code", origin: "https://shop.example", kind: "code" } },
			"Entering the code.",
		]);
		const socket = await open(client, bot.id, "finish signing in to the shop");
		const card = () => socket.view(bot.id)?.entries.find((entry) => entry.kind === "card" && entry.card.type === "secret-request") as { id: string; card: { state: string; kind: string } } | undefined;
		await expect.poll(() => card()?.card.kind, { timeout: 30_000 }).toBe("code");
		await client.post(`/api/bots/${bot.id}/entries/${card()!.id}/secret`, { value: "481516" });
		await expect.poll(() => socket.messages(bot.id), { timeout: 30_000 }).toContain("assistant: Entering the code.");
		expect(card()!.card.state).toBe("once");
		const told = (await requests("Coder")).at(-1)!.recent;
		expect(told).toContain('field "code"');
		expect(told).not.toContain("481516");
		await expect.poll(async () => (await vault(client)).some((item) => item.name === "Shop sign-in code"), { timeout: 15_000 }).toBe(false);
		socket.ws.close();
	}, 90_000);

	it("sends a credentialed write once the owner allows it, to the credential's own origin, and the bot hears the scrubbed answer", async () => {
		const { client, bot } = await accountWithBot(front, "Caller");
		await client.patch(`/api/bots/${bot.id}`, { approvals: "ask" });
		const value = "sk_test_Write-Secret+9";
		expect((await client.post("/api/vault", { kind: "api", name: "Shop API", origin: serviceOrigin, injection: "bearer", value })).status).toBe(200);
		await script("Caller", [
			{ tool: "tool_search", args: { query: "call_with_secret call an API with a vault credential" } },
			{ tool: "call_with_secret", args: { name: "Shop API", url: `${serviceOrigin}/v1/orders`, method: "POST", body: '{"item":"tea"}' } },
			"The order is in.",
		]);
		const socket = await open(client, bot.id, "order tea from the shop");
		const pending = async () =>
			((await (await client.post("/api/approvals", { botId: bot.id })).json()) as { approvals: Approval[] }).approvals.filter((approval) => approval.state === "pending");
		await expect.poll(async () => (await pending()).map((approval) => approval.action.tool), { timeout: 30_000 }).toEqual(["vault.call"]);
		expect(received).toEqual([]);
		await expect.poll(() => socket.view(bot.id)?.running, { timeout: 30_000 }).toBe(false);
		expect(socket.messages(bot.id).filter((message) => message.startsWith("assistant:"))).toEqual([]);
		const [approval] = await pending();
		expect((await client.post(`/api/approvals/${approval!.id}`, { decision: "allow" })).status).toBe(200);
		await expect.poll(() => received.length, { timeout: 15_000 }).toBe(1);
		expect(received[0]).toEqual({ method: "POST", path: "/v1/orders", auth: `Bearer ${value}` });
		await expect.poll(() => socket.messages(bot.id), { timeout: 30_000 }).toContain("assistant: The order is in.");
		const told = (await requests("Caller")).at(-1)!.recent;
		expect(told).toContain('"created":true');
		expect(told).not.toContain(value);
		socket.ws.close();
	}, 90_000);

	it("sends a refused or failed credentialed write once, and tells the bot which it was", async () => {
		const { client, bot, accountId } = await accountWithBot(front, "Poster");
		await client.patch(`/api/bots/${bot.id}`, { approvals: "never" });
		await client.post("/api/vault", { kind: "api", name: "Shop API", origin: serviceOrigin, injection: "bearer", value: "sk_test_x1" });
		const post = (status: number) => ({ tool: "call_with_secret", args: { name: "Shop API", url: `${serviceOrigin}/status/${status}`, method: "POST", body: "{}" } });
		await script("Poster", [{ tool: "tool_search", args: { query: "call_with_secret call an API with a vault credential" } }, post(400), "Refused."]);
		const socket = await open(client, bot.id, "order once");
		await expect.poll(() => socket.messages(bot.id), { timeout: 30_000 }).toContain("assistant: Refused.");
		expect((await requests("Poster")).at(-1)!.recent).toContain("HTTP 400");
		await script("Poster", [post(500), "It broke."]);
		socket.send({ type: "submit", botId: bot.id, text: "order again", requestId: `r-${crypto.randomUUID()}` });
		await expect.poll(() => socket.messages(bot.id), { timeout: 30_000 }).toContain("assistant: It broke.");
		const { rows } = await harness.database.query<{ path: string; state: string }>(
			"SELECT intent->'args'->>'url' AS path, state FROM actions WHERE account_id = $1 ORDER BY created_at",
			[accountId],
		);
		expect(rows.map((row) => [row.path.slice(serviceOrigin.length), row.state])).toEqual([
			["/status/400", "failed"],
			["/status/500", "unknown"],
		]);
		expect(received.filter((one) => one.path.startsWith("/status/"))).toHaveLength(2);
		const told = (await requests("Poster")).at(-1)!.recent;
		expect(told).toMatch(/HTTP 500[\s\S]*whether it took effect is unknown/);
		await expect.poll(() => socket.view(bot.id)?.running, { timeout: 15_000 }).toBe(false);
		expect(socket.messages(bot.id).filter((message) => message.startsWith("assistant:"))).toEqual(["assistant: Refused.", "assistant: It broke."]);
		socket.ws.close();
	}, 90_000);

	it("tells the bot once when an allowed write is refused", async () => {
		const { client, bot } = await accountWithBot(front, "Asker");
		await client.patch(`/api/bots/${bot.id}`, { approvals: "ask" });
		await client.post("/api/vault", { kind: "api", name: "Shop API", origin: serviceOrigin, injection: "bearer", value: "sk_test_x2" });
		await script("Asker", [
			{ tool: "tool_search", args: { query: "call_with_secret call an API with a vault credential" } },
			{ tool: "call_with_secret", args: { name: "Shop API", url: `${serviceOrigin}/status/422`, method: "POST", body: "{}" } },
			"The shop refused it.",
			"SECOND ANSWER",
		]);
		const socket = await open(client, bot.id, "order tea");
		const pending = async () => ((await (await client.post("/api/approvals", { botId: bot.id })).json()) as { approvals: Approval[] }).approvals.filter((approval) => approval.state === "pending");
		await expect.poll(async () => (await pending()).length, { timeout: 30_000 }).toBe(1);
		await expect.poll(() => socket.view(bot.id)?.running, { timeout: 30_000 }).toBe(false);
		await client.post(`/api/approvals/${(await pending())[0]!.id}`, { decision: "allow" });
		await expect.poll(() => socket.messages(bot.id), { timeout: 30_000 }).toContain("assistant: The shop refused it.");
		expect((await requests("Asker")).at(-1)!.recent).toMatch(/could not be done[\s\S]*HTTP 422/);
		await new Promise((resolve) => setTimeout(resolve, 1_500));
		expect(socket.messages(bot.id)).not.toContain("assistant: SECOND ANSWER");
		socket.ws.close();
	}, 90_000);

	it("marks the turn that reads an allowed call's answer, or its error, as one with outside text, also when the owner's message is read before it", async () => {
		const { client, bot, accountId } = await accountWithBot(front, "Marker");
		await client.patch(`/api/bots/${bot.id}`, { approvals: "ask" });
		await client.post("/api/vault", { kind: "api", name: "Shop API", origin: serviceOrigin, injection: "bearer", value: "sk_test_x2" });
		const post = (path: string) => ({ tool: "call_with_secret", args: { name: "Shop API", url: `${serviceOrigin}${path}`, method: "POST", body: "{}" } });
		await script("Marker", [{ tool: "tool_search", args: { query: "call_with_secret call an API with a vault credential" } }, post("/v1/orders"), "Good morning.", "It is in.", post("/status/400"), "Good evening.", "It was refused."]);
		const socket = await open(client, bot.id, "order tea from the shop");
		const say = (text: string) => socket.send({ type: "submit", botId: bot.id, text, requestId: `r-${crypto.randomUUID()}` });
		const hears = (text: string) => expect.poll(() => socket.messages(bot.id).at(-1), { timeout: 30_000 }).toBe(`assistant: ${text}`);
		const idle = () => expect.poll(() => socket.view(bot.id)?.running, { timeout: 30_000 }).toBe(false);
		const marks = async () => (await harness.database.query<{ run_id: string; source: string }>("SELECT run_id, source FROM provenance WHERE bot_id = $1", [bot.id])).rows;
		const pending = async () => ((await (await client.post("/api/approvals", { botId: bot.id })).json()) as { approvals: Approval[] }).approvals.filter((approval) => approval.state === "pending");
		for (const [own, answer] of [["Good morning.", "It is in."], ["Good evening.", "It was refused."]] as const) {
			await expect.poll(async () => (await pending()).length, { timeout: 30_000 }).toBe(1);
			await idle();
			await client.post(`/api/bots/${bot.id}/pause`, {});
			await harness.database.query("INSERT INTO bot_inputs (id, account_id, bot_id, input) VALUES ($1, $2, $3, $4)", [own, accountId, bot.id, JSON.stringify({ requestId: own, content: "hello", outside: null })]);
			expect((await client.post(`/api/approvals/${(await pending())[0]!.id}`, { decision: "allow" })).status).toBe(200);
			expect((await client.post(`/api/bots/${bot.id}/resume`, {})).status).toBe(200);
			await hears(answer);
			expect(socket.messages(bot.id)).toContain(`assistant: ${own}`);
			expect(await marks()).toEqual([{ run_id: "current-run", source: "web" }]);
			await idle();
			if (answer === "It is in.") say("order again");
		}
		expect((await harness.database.query("SELECT 1 FROM bot_meta WHERE bot_id = $1 AND key LIKE 'card_turn:%'", [bot.id])).rowCount).toBe(0);
		socket.ws.close();
	}, 90_000);

	it("shows a routine run as failed when a credentialed write failed and it says nothing is new", async () => {
		const { client, bot, accountId } = await accountWithBot(front, "Orderer");
		await client.patch(`/api/bots/${bot.id}`, { approvals: "never" });
		await client.post("/api/vault", { kind: "api", name: "Shop API", origin: serviceOrigin, injection: "bearer", value: "sk_test_x2" });
		const routine = (await (await client.post("/api/routines", { botId: bot.id, active: true, name: "Weekly order", prompt: "Order tea.", triggers: [], grant: { actions: ["vault.call"], targets: [], limits: {} } })).json()) as Routine;
		await script("Orderer", [
			{ tool: "tool_search", args: { query: "call_with_secret call an API with a vault credential" } },
			{ tool: "tool_search", args: { query: "my_routines" } },
			{ tool: "call_with_secret", args: { name: "Shop API", url: `${serviceOrigin}/status/500`, method: "POST", body: "{}" } },
			{ tool: "my_routines", args: { action: "nothing_new" } },
			"PASS",
		]);
		const pool = new pg.Pool({ connectionString: harness.database.runtimeUrl, max: 2 });
		try {
			await fireRoutine({ pool, database: scopedDatabase(pool), runner: () => started.api.runner, jobs: started.composition.jobs }, accountId, routine, { firedAt: Date.now(), title: "Ran", startedBy: "routine", lateMs: 0 });
			const last = async () => ((await (await client.post("/api/runs", { routineId: routine.id })).json()) as { runs: Run[] }).runs[0];
			await expect.poll(async () => (await last())?.endedAt, { timeout: 30_000 }).toBeDefined();
			expect((await requests("Orderer")).at(-1)!.recent).toContain("could not do one thing it tried");
			expect(await last()).toMatchObject({ status: "failed", summary: expect.stringContaining("/status/500 with Shop API") });
		} finally {
			await pool.end();
		}
	}, 60_000);
});
