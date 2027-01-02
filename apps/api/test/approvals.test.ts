import { type ActionRecord, actionsTool, recentActions, type WriteAdapter } from "@heygofer/core/actions";
import { testServerUrl } from "@heygofer/db/testing";
import type { Approval, ApprovalSettings, SecurityEvent } from "@heygofer/protocol";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { accountWithBot, type ApiHarness, openApiHarness, socketTicket, uiSocket } from "./support/api-harness.ts";

describe.skipIf(!testServerUrl)("approvals", () => {
	let harness: ApiHarness;
	let front = "";
	let other = "";
	const sent: string[] = [];
	const mail: WriteAdapter = {
		id: "email.send",
		kind: "neither",
		send: async (action: ActionRecord) => {
			sent.push((action.intent.args as { body: string }).body);
			return { ok: true };
		},
	};

	beforeAll(async () => {
		harness = await openApiHarness();
		const adapters = new Map([["email.send", mail]]);
		front = (await harness.start({ idleMs: 30_000, adapters })).base;
		other = (await harness.start({ idleMs: 30_000, adapters })).base;
	}, 180_000);

	afterAll(async () => {
		await harness?.close();
	});

	const approvalsOf = async (client: Awaited<ReturnType<typeof accountWithBot>>["client"], botId: string) =>
		((await (await client.post("/api/approvals", { botId })).json()) as { approvals: Approval[] }).approvals;

	it("shows an approval card in the chat, answers it from another process, and sends the action once", async () => {
		const { client, bot } = await accountWithBot(front, "Mailer");
		await harness.models.script({ reset: true, forBot: { Mailer: [{ tool: "send_email", args: { to: "dana@example.com", subject: "Hi", body: "hello Dana" } }] } });
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId: bot.id, text: "Mail Dana", requestId: "r-mail" });
		await expect
			.poll(() => socket.view(bot.id)?.entries.find((entry) => entry.kind === "card" && entry.card.type === "approval"), { timeout: 20_000 })
			.toMatchObject({ card: { approval: { state: "pending", action: { tool: "email.send", target: "dana@example.com" } } } });
		expect(sent).toEqual([]);
		const [approval] = await approvalsOf(client, bot.id);
		expect(approval).toMatchObject({ state: "pending", action: { title: "Email dana@example.com: Hi" } });
		expect(approval!.action.details).toEqual([
			{ label: "To", value: "dana@example.com" },
			{ label: "Subject", value: "Hi" },
			{ label: "Body", value: "hello Dana" },
		]);
		const answer = (base: string) =>
			fetch(`${base}/api/approvals/${approval!.id}`, { method: "POST", headers: { cookie: client.cookie(), origin: base, "content-type": "application/json" }, body: JSON.stringify({ decision: "allow" }) }).then(
				async (response) => ((await response.json()) as { result: string }).result,
			);
		expect((await Promise.all([answer(other), answer(front)])).sort()).toEqual(["ok", "used"]);
		expect(sent).toEqual(["hello Dana"]);
		await expect
			.poll(() => socket.view(bot.id)?.entries.find((entry) => entry.kind === "card" && entry.card.type === "approval"), { timeout: 10_000 })
			.toMatchObject({ card: { approval: { state: "allowed" } } });
		const stranger = await accountWithBot(front, "Other");
		expect(((await (await stranger.client.post("/api/approvals", {})).json()) as { approvals: Approval[] }).approvals).toEqual([]);
		expect((await stranger.client.post(`/api/approvals/${approval!.id}`, { decision: "allow" })).status).toBe(404);
		socket.ws.close();
	}, 60_000);

	it("changes the owner's rules from chat only through a card that shows them before and after, in every mode", async () => {
		const { client, bot } = await accountWithBot(front, "Ruler");
		await client.patch(`/api/bots/${bot.id}`, { approvals: "never" });
		await client.patch("/api/settings/approvals", { rules: "Ask before paying anyone." });
		const rules = "Ask before paying anyone." + String.fromCharCode(10) + "Always ask before emailing outside Acme.";
		await harness.models.script({ reset: true, forBot: { Ruler: [{ tool: "tool_search", args: { query: "my_rules" } }, { tool: "my_rules", args: { action: "change", rules } }] } });
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId: bot.id, text: "From now on always ask before emailing outside Acme", requestId: "r-rules" });
		await expect
			.poll(() => socket.view(bot.id)?.entries.find((entry) => entry.kind === "card" && entry.card.type === "approval"), { timeout: 20_000 })
			.toMatchObject({
				card: { approval: { state: "pending", action: { tool: "approvals.rules", change: { before: "Ask before paying anyone.", after: rules } }, why: { kind: "always" } } },
			});
		const settings = async () => (await (await client.get("/api/settings/approvals")).json()) as ApprovalSettings;
		expect((await settings()).rules).toBe("Ask before paying anyone.");
		const [approval] = await approvalsOf(client, bot.id);
		expect(((await (await client.post(`/api/approvals/${approval!.id}`, { decision: "allow" })).json()) as { result: string }).result).toBe("ok");
		expect((await settings()).rules).toBe(rules);
		socket.ws.close();
	}, 60_000);

	it("replays a rule being added over the last 30 days of actions, naming those it would have changed", async () => {
		const { client, bot, accountId } = await accountWithBot(front, "Replayer");
		const act = (title: string, tool: string, target: string, ago: number) =>
			harness.database.query("INSERT INTO actions (id, account_id, bot_id, intent, state, created_at) VALUES ($1, $2, $3, $4, 'sent', $5)", [
				`act_${crypto.randomUUID()}`,
				accountId,
				bot.id,
				JSON.stringify({ tool, title, target }),
				Date.now() - ago,
			]);
		const DAY = 86_400_000;
		await act("Email dana@example.com", "send_email", "dana@example.com", DAY);
		await act("Email sam@example.com", "send_email", "sam@example.com", 2 * DAY);
		await act("Comment on acme/app#3", "comment_on_github", "acme/app", 3 * DAY);
		await act("Email old@example.com", "send_email", "old@example.com", 40 * DAY);
		const replay = async (list: string, rule: object) =>
			(await (await client.post("/api/settings/approvals/replay", { list, rule })).json()) as { checked: number; total: number; changed: { title: string; before: string; after: string }[] };
		const blocked = await replay("block", { kind: "tool", value: "send_email" });
		expect(blocked).toMatchObject({ checked: 3, total: 2 });
		expect(blocked.changed.map((item) => [item.title, item.before, item.after])).toEqual([
			["Email dana@example.com", "mode", "refused"],
			["Email sam@example.com", "mode", "refused"],
		]);
		expect((await replay("allow", { kind: "tool", value: "send_email", target: "dana@example.com" })).changed.map((item) => item.title)).toEqual(["Email dana@example.com"]);
		await client.patch("/api/settings/approvals", { block: [{ id: "b1", kind: "tool", value: "comment_on_github" }] });
		expect(await replay("block", { kind: "tool", value: "comment_on_github" })).toMatchObject({ checked: 3, total: 0 });
		expect((await replay("allow", { kind: "tool", value: "comment_on_github" })).total).toBe(0);
	}, 60_000);

	it("the owner's Block list stops an action in every mode, and the Allow list skips the card", async () => {
		sent.length = 0;
		const { client, bot } = await accountWithBot(front, "Rules");
		await client.patch(`/api/bots/${bot.id}`, { approvals: "never" });
		await client.patch("/api/settings/approvals", { block: [{ id: "rule_b", kind: "tool", value: "email.send" }] });
		await harness.models.script({ reset: true, forBot: { Rules: [{ tool: "send_email", args: { to: "dana@example.com", subject: "Hi", body: "blocked" } } , "refused", { tool: "send_email", args: { to: "dana@example.com", subject: "Hi", body: "allowed" } } , "sent"] } });
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId: bot.id, text: "Mail Dana", requestId: "r-rules-1" });
		await expect.poll(() => socket.messages(bot.id).at(-1), { timeout: 20_000 }).toBe("assistant: refused");
		expect(sent).toEqual([]);
		expect(await approvalsOf(client, bot.id)).toEqual([]);
		await client.patch("/api/settings/approvals", { block: [], allow: [{ id: "rule_a", kind: "tool", value: "email.send" }] });
		await client.patch(`/api/bots/${bot.id}`, { approvals: "ask" });
		socket.send({ type: "submit", botId: bot.id, text: "Mail Dana again", requestId: "r-rules-2" });
		await expect.poll(() => socket.messages(bot.id).at(-1), { timeout: 20_000 }).toBe("assistant: sent");
		expect(sent).toEqual(["allowed"]);
		expect(await approvalsOf(client, bot.id)).toEqual([]);
		const record = { query: (text: string, values?: unknown[]) => harness.database.query(text, values) } as never;
		expect((await recentActions(record, bot.id, 0))[0]).toMatchObject({ outcome: "done", allowedBy: "your Always allow rule" });
		const events = ((await (await client.get("/api/security-events")).json()) as { events: SecurityEvent[] }).events.map((event) => event.text);
		expect(events).toEqual(expect.arrayContaining(["Added email.send to Block", "Removed email.send from Block", "Added email.send to Always allow"]));
		const settings = (await (await client.get("/api/settings/approvals")).json()) as ApprovalSettings;
		expect(settings).toMatchObject({ mode: "ask", block: [], allow: [{ kind: "tool", value: "email.send" }] });
		socket.ws.close();
	}, 60_000);

	it("shows the answer on the card when the bot had already gone idle", async () => {
		const started = await harness.start({ idleMs: 500 });
		const quick = started.base;
		const { client, bot } = await accountWithBot(quick, "Later");
		await harness.models.script({ reset: true, forBot: { Later: [{ tool: "send_email", args: { to: "lee@example.com", subject: "Later", body: "later" } }] } });
		const socket = await uiSocket(quick, await socketTicket(client));
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId: bot.id, text: "Mail Lee", requestId: "r-later" });
		const card = () => socket.view(bot.id)?.entries.find((entry) => entry.kind === "card" && entry.card.type === "approval");
		await expect.poll(card, { timeout: 20_000 }).toMatchObject({ card: { approval: { state: "pending" } } });
		await expect.poll(() => socket.view(bot.id)?.running, { timeout: 20_000 }).toBe(false);
		await expect.poll(() => harness.processes.some(({ api }) => api.runner.running().includes(bot.id)), { timeout: 15_000 }).toBe(false);
		const [approval] = await approvalsOf(client, bot.id);
		expect(((await (await client.post(`/api/approvals/${approval!.id}`, { decision: "allow" })).json()) as { result: string }).result).toBe("ok");
		await expect.poll(card, { timeout: 10_000 }).toMatchObject({ card: { approval: { state: "allowed" } } });
		socket.ws.close();
	}, 60_000);

	it.each([
		["is just opening", "Opener", "LOCK TABLE bot_frames IN SHARE MODE", "%", "allow", "ok", "allowed"],
		["is just closing", "Closer", "SELECT 1 FROM leases WHERE key = 'bot:' || $1 FOR UPDATE", "DELETE FROM leases%", "deny", "revoked", "denied"],
	])("shows the answer on the card when it is given while the bot %s", async (_when, name, hold, held, decision, result, state) => {
		const opening = state === "allowed";
		const { api, base } = await harness.start({ idleMs: 500, adapters: new Map([["email.send", mail]]) });
		const { client, bot, accountId } = await accountWithBot(base, name);
		await harness.models.script({ reset: true, forBot: { [name]: [{ tool: "send_email", args: { to: "lee@example.com", subject: name, body: name } }] } });
		const socket = await uiSocket(base, await socketTicket(client));
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
		const holder = new pg.Client({ connectionString: harness.database.runtimeUrl });
		await holder.connect();
		const { pid } = (await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!;
		const take = async () => {
			await holder.query("BEGIN");
			await holder.query(hold, opening ? [] : [bot.id]);
		};
		const waiting = async () => {
			const { rows } = await harness.database.query<{ wanted: boolean }>("SELECT query LIKE $2 AS wanted FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [pid, held]);
			const wanted = rows.some((row) => row.wanted);
			if (rows.length > 0 && !wanted) {
				await holder.query("COMMIT");
				await take();
			}
			return wanted;
		};
		const card = () => socket.view(bot.id)?.entries.find((entry) => entry.kind === "card" && entry.card.type === "approval");
		try {
			socket.send({ type: "submit", botId: bot.id, text: "Mail Lee", requestId: `r-${name}` });
			await expect.poll(card, { timeout: 20_000 }).toMatchObject({ card: { approval: { state: "pending" } } });
			if (opening) await expect.poll(() => api.runner.running(), { timeout: 20_000 }).toEqual([]);
			await take();
			const opened = opening ? api.runner.wake(bot.id, accountId) : undefined;
			await expect.poll(waiting, { timeout: 20_000 }).toBe(true);
			const [approval] = await approvalsOf(client, bot.id);
			expect(((await (await client.post(`/api/approvals/${approval!.id}`, { decision })).json()) as { result: string }).result).toBe(result);
			await holder.query("COMMIT");
			await opened;
			await expect.poll(card, { timeout: 10_000 }).toMatchObject({ card: { approval: { state } } });
		} finally {
			await holder.end();
			socket.ws.close();
		}
	}, 60_000);

	it("shows the answer on the card when it is given at one process while the bot is just closing in another", async () => {
		const own = await openApiHarness();
		onTestFinished(() => own.close());
		const { api, base } = await own.start({ idleMs: 500, adapters: new Map([["email.send", mail]]) });
		const answering = await own.start({ idleMs: 30_000, adapters: new Map([["email.send", mail]]) });
		const { client, bot } = await accountWithBot(base, "Elsewhere");
		await own.models.script({ reset: true, forBot: { Elsewhere: [{ tool: "send_email", args: { to: "lee@example.com", subject: "Elsewhere", body: "elsewhere" } }] } });
		const socket = await uiSocket(base, await socketTicket(client));
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
		const card = () => socket.view(bot.id)?.entries.find((entry) => entry.kind === "card" && entry.card.type === "approval");
		const holder = new pg.Client({ connectionString: own.database.runtimeUrl });
		await holder.connect();
		await own.database.query(`
			CREATE FUNCTION hold_close() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(434); RETURN NULL; END $$;
			CREATE TRIGGER hold_close BEFORE DELETE ON leases FOR EACH STATEMENT EXECUTE FUNCTION hold_close();`);
		try {
			await expect.poll(() => api.runner.running(), { timeout: 20_000 }).toEqual([]);
			await holder.query("SELECT pg_advisory_lock(434)");
			socket.send({ type: "submit", botId: bot.id, text: "Mail Lee", requestId: "r-elsewhere" });
			await expect.poll(card, { timeout: 20_000 }).toMatchObject({ card: { approval: { state: "pending" } } });
			await expect.poll(async () => (await own.database.query("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND objid = 434 AND database = (SELECT oid FROM pg_database WHERE datname = current_database())")).rowCount, { timeout: 20_000 }).toBe(1);
			expect(api.runner.running()).toEqual([bot.id]);
			const closed = Promise.withResolvers<void>();
			const { wake: wakeNow } = answering.api.runner;
			let firstAt: number | undefined;
			const wake = vi.spyOn(answering.api.runner, "wake").mockImplementation(async (...asked) => {
				firstAt ??= Date.now();
				if (Date.now() - firstAt > 1_000) await closed.promise;
				return wakeNow(...asked);
			});
			const [approval] = await approvalsOf(client, bot.id);
			const response = await fetch(`${answering.base}/api/approvals/${approval!.id}`, { method: "POST", headers: { cookie: client.cookie(), origin: answering.base, "content-type": "application/json" }, body: JSON.stringify({ decision: "deny" }) });
			expect(await response.json()).toMatchObject({ result: "revoked" });
			expect(await wake.mock.results[0]!.value).toEqual({ where: "elsewhere" });
			await holder.query("SELECT pg_advisory_unlock_all()");
			await expect.poll(() => api.runner.running(), { timeout: 10_000 }).toEqual([]);
			closed.resolve();
			await expect.poll(card, { timeout: 10_000 }).toMatchObject({ card: { approval: { state: "denied" } } });
		} finally {
			await holder.end();
			socket.ws.close();
		}
	}, 60_000);

	it("answers 'what if' from the real policy: asks, runs under Always allow, refused under Block, and runs nothing", async () => {
		sent.length = 0;
		const { client, bot } = await accountWithBot(front, "WhatIf");
		const check = { tool: "my_rules", args: { action: "check", tool: "send_email", target: "dana@example.com" } };
		const answers = async () =>
			((await (await fetch(`${harness.models.url.replace(/\/v1$/, "")}/__requests`)).json()) as { requests: { tool?: string }[] }).requests
				.flatMap((request) => (request.tool?.startsWith("Email dana@example.com") ? [request.tool] : []));
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
		const ask = async (n: number) => {
			await harness.models.script({ forBot: { WhatIf: [{ tool: "tool_search", args: { query: "my_rules" } }, check, "Checked."] } });
			socket.send({ type: "submit", botId: bot.id, text: `Would you need my OK to email Dana? (${n})`, requestId: `r-whatif-${n}` });
			await expect.poll(async () => (await answers()).length, { timeout: 20_000 }).toBe(n);
			await expect.poll(() => socket.view(bot.id)?.running, { timeout: 20_000 }).toBe(false);
			return (await answers()).at(-1);
		};
		expect(await ask(1)).toBe("Email dana@example.com: asks the owner first, because your approval mode is Ask, which asks before any change.");
		await client.patch("/api/settings/approvals", { allow: [{ id: "rule_dana", kind: "tool", value: "email.send", target: "dana@example.com", botId: bot.id }] });
		expect(await ask(2)).toBe("Email dana@example.com: runs without asking, because an Always allow rule covers it.");
		await client.patch("/api/settings/approvals", { block: [{ id: "rule_no_mail", kind: "tool", value: "email.send" }] });
		expect(await ask(3)).toBe("Email dana@example.com: refused, because a Block rule covers it.");
		expect(await approvalsOf(client, bot.id)).toEqual([]);
		expect(sent).toEqual([]);
		await client.patch("/api/settings/approvals", { allow: [], block: [] });
		socket.ws.close();
	}, 90_000);

	it("refuses 'always' when the Always allow list is full: the card still waits, and Allow still works", async () => {
		sent.length = 0;
		const { client, bot } = await accountWithBot(front, "Crowded");
		const full = Array.from({ length: 200 }, (_, i) => ({ id: `rule_full_${i}`, kind: "tool", value: `app.tool_${i}` }));
		await client.patch("/api/settings/approvals", { allow: full });
		await harness.models.script({ reset: true, forBot: { Crowded: [{ tool: "send_email", args: { to: "full@example.com", subject: "F", body: "full" } }] } });
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId: bot.id, text: "Mail Full", requestId: "r-full" });
		await expect.poll(async () => (await approvalsOf(client, bot.id)).filter((approval) => approval.state === "pending").length, { timeout: 20_000 }).toBe(1);
		const [card] = (await approvalsOf(client, bot.id)).filter((approval) => approval.state === "pending");
		expect(((await (await client.post(`/api/approvals/${card!.id}`, { decision: "always" })).json()) as { result: string }).result).toBe("full");
		expect((await approvalsOf(client, bot.id)).find((approval) => approval.id === card!.id)?.state).toBe("pending");
		expect(sent).toEqual([]);
		expect(((await (await client.get("/api/settings/approvals")).json()) as ApprovalSettings).allow).toHaveLength(200);
		const inbox = ((await (await client.get("/api/inbox")).json()) as { items: { approvalId?: string }[] }).items;
		expect(inbox.some((item) => item.approvalId === card!.id)).toBe(true);
		expect(((await (await client.post(`/api/approvals/${card!.id}`, { decision: "allow" })).json()) as { result: string }).result).toBe("ok");
		expect(sent).toEqual(["full"]);
		socket.ws.close();
	}, 60_000);

	it("denies an approval: nothing is sent, and 'always' allows the tool from then on", async () => {
		sent.length = 0;
		const { client, bot } = await accountWithBot(front, "Asker");
		await harness.models.script({ reset: true, forBot: { Asker: [{ tool: "send_email", args: { to: "a@example.com", subject: "1", body: "first" } }, { tool: "send_email", args: { to: "b@example.com", subject: "2", body: "second" } }] } });
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId: bot.id, text: "Mail A", requestId: "r-deny" });
		await expect.poll(async () => (await approvalsOf(client, bot.id)).length, { timeout: 20_000 }).toBe(1);
		const [first] = await approvalsOf(client, bot.id);
		expect(((await (await client.post(`/api/approvals/${first!.id}`, { decision: "deny" })).json()) as { result: string }).result).toBe("revoked");
		expect(sent).toEqual([]);
		await expect.poll(() => socket.view(bot.id)?.running, { timeout: 20_000 }).toBe(false);
		expect(socket.messages(bot.id).at(-1)).toBe("user: Mail A");
		const { requests } = (await (await fetch(`${harness.models.url.replace(/\/v1$/, "")}/__requests`)).json()) as { requests: { user: string; tool?: string }[] };
		expect(requests.filter((request) => request.user === "Mail A")).toHaveLength(1);
		socket.send({ type: "submit", botId: bot.id, text: "Mail B", requestId: "r-always" });
		await expect.poll(async () => (await approvalsOf(client, bot.id)).filter((approval) => approval.state === "pending").length, { timeout: 20_000 }).toBe(1);
		const second = (await approvalsOf(client, bot.id)).find((approval) => approval.state === "pending")!;
		expect(((await (await client.post(`/api/approvals/${second.id}`, { decision: "always" })).json()) as { result: string }).result).toBe("ok");
		expect(sent).toEqual(["second"]);
		expect(((await (await client.get("/api/settings/approvals")).json()) as ApprovalSettings).allow).toEqual([expect.objectContaining({ kind: "tool", value: "email.send", target: "b@example.com", botId: bot.id })]);
		const sql = { query: (text: string, values?: unknown[]) => harness.database.query(text, values) } as never;
		await expect.poll(async () => (await recentActions(sql, bot.id, 0)).map((action) => action.outcome), { timeout: 10_000 }).toEqual(["done", "declined"]);
		const said = await actionsTool((since) => recentActions(sql, bot.id, since)).execute({ days: 1 } as never, undefined as never, undefined as never);
		const text = (said as { output: { text: string }[] }).output[0]!.text;
		expect(text).toMatch(/^Your actions in the last day \(newest first, UTC\):\n- \d{4}-\d{2}-\d{2} \d{2}:\d{2} · Email b@example\.com: 2 · done · allowed by the owner, on its card\n- .* · Email a@example\.com: 1 · declined by the owner$/);
		socket.ws.close();
	}, 60_000);

	it("tells the bot when an allowed action cannot be done, so it tells the owner", async () => {
		const bare = (await harness.start({ idleMs: 30_000 })).base;
		const { client, bot } = await accountWithBot(bare, "Unmailed");
		await client.post("/api/account/handle", { handle: `u${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}` });
		await harness.models.script({ reset: true, forBot: { Unmailed: [{ tool: "send_email", args: { to: "c@example.com", subject: "3", body: "third" } }, "Sorry, that email could not be sent."] } });
		const socket = await uiSocket(bare, await socketTicket(client));
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId: bot.id, text: "Mail C", requestId: "r-failed" });
		await expect.poll(async () => (await approvalsOf(client, bot.id)).length, { timeout: 20_000 }).toBe(1);
		await expect.poll(() => socket.view(bot.id)?.running, { timeout: 20_000 }).toBe(false);
		const [approval] = await approvalsOf(client, bot.id);
		expect(((await (await client.post(`/api/approvals/${approval!.id}`, { decision: "allow" })).json()) as { result: string }).result).toBe("ok");
		await expect.poll(() => socket.messages(bot.id).at(-1), { timeout: 20_000 }).toBe("assistant: Sorry, that email could not be sent.");
		const told = ((await (await fetch(`${harness.models.url.replace(/\/v1$/, "")}/__requests`)).json()) as { requests: { user: string }[] }).requests.at(-1)!.user;
		expect(told).toMatch(/was allowed but could not be done\. [\s\S]*~~~ outside tool data[\s\S]*email sending is not set up/);
		expect(socket.messages(bot.id).some((line) => line.includes("could not be done"))).toBe(false);
		socket.ws.close();
	}, 60_000);
});
