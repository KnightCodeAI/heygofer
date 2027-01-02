import { type BotMessagesConfig, otherBots, receiveBotMessage, sendBotMessage } from "@heygofer/adapters";
import { type BotMessage, groupMessage, GroupTurns, messageBotTool, type TurnAnswer } from "@heygofer/core/groups";
import { hostEntries } from "@heygofer/core/threads";
import { assertLeaseHeld, scopedDatabase, withLease } from "@heygofer/db";
import { testServerUrl } from "@heygofer/db/testing";
import type { Database, SqlValue } from "@heygofer/ports";
import type { Entry, Group } from "@heygofer/protocol";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accountWithBot, type ApiHarness, type Browser, openApiHarness, socketTicket, uiSocket } from "./support/api-harness.ts";
import type { FakeScript } from "./support/fake-model-server.ts";

describe.skipIf(!testServerUrl)("groups", () => {
	let harness: ApiHarness;
	let front = "";
	let pool: pg.Pool;
	let messages: BotMessagesConfig;

	beforeAll(async () => {
		harness = await openApiHarness();
		const started = await harness.start({ idleMs: 30_000 });
		front = started.base;
		pool = new pg.Pool({ connectionString: harness.database.runtimeUrl, max: 4 });
		messages = {
			pool,
			database: scopedDatabase(pool),
			runner: () => started.api.runner,
			files: { database: scopedDatabase(pool), storage: started.composition.storage, kek: started.composition.kek },
		};
	}, 180_000);

	afterAll(async () => {
		await pool?.end();
		await harness?.close();
	});

	const models = () => harness.models.url.replace(/\/v1$/, "");
	const script = (body: FakeScript) => harness.models.script(body);
	const team = async (names: string[]) => {
		await script({ byBot: Object.fromEntries(names.map((name) => [name, "ok"])) });
		const made = await accountWithBot(front, names[0]!);
		const bots = [made.bot];
		for (const name of names.slice(1)) bots.push((await (await made.client.post("/api/bots", { name })).json()) as { id: string; name: string });
		return { ...made, bots };
	};
	const groupOf = async (client: Browser, name: string, memberIds: string[]) =>
		(await (await client.post("/api/groups", { name, memberIds, leadId: memberIds[0] })).json()) as Group;

	it("makes a group once when its answer was lost and the owner tries again with other members", async () => {
		const { client, bots } = await team(["Lin", "Mia", "Noa"]);
		const [lin, mia, noa] = bots.map((bot) => bot.id) as [string, string, string];
		const requestId = crypto.randomUUID();
		const make = async (name: string, memberIds: string[], request?: string) =>
			(await (await client.post("/api/groups", { name, memberIds, leadId: memberIds[0], ...(request ? { requestId: request } : {}) })).json()) as Group;
		const made = await make("Lin and Mia", [lin, mia], requestId);
		expect(await make("Noa and Lin", [noa, lin], requestId)).toMatchObject({ id: made.id, name: "Noa and Lin", memberIds: [noa, lin], leadId: noa });
		await client.patch(`/api/groups/${made.id}`, { name: "Plans" });
		expect(await make("Noa and Lin", [noa, lin], requestId)).toMatchObject({ id: made.id, name: "Plans" });
		expect(await make("Noa and Lin", [noa, lin, mia], requestId)).toMatchObject({ id: made.id, name: "Plans", memberIds: [noa, lin, mia] });
		expect((await make("Lin and Mia", [lin, mia])).id).not.toBe(made.id);
		const moved = crypto.randomUUID();
		const trio = await make("Trio", [lin, mia], moved);
		await client.patch(`/api/groups/${trio.id}`, { memberIds: [lin, noa] });
		const asked = await client.post("/api/groups", { name: "Trio", memberIds: [lin, mia], leadId: mia, requestId: moved });
		expect(await asked.json()).toMatchObject({ id: trio.id, memberIds: [lin, noa], leadId: lin });
		const twin = crypto.randomUUID();
		const twins = await Promise.all([make("Twins", [lin, mia], twin), make("Twins", [lin, mia], twin)]);
		expect(twins[0].id).toBe(twins[1].id);
		const { groups } = (await (await client.post("/api/bots/query", {})).json()) as { groups: Group[] };
		expect(groups.map((group) => group.name)).toEqual(["Plans", "Lin and Mia", "Trio", "Twins"]);
	}, 60_000);

	const entries = async (accountId: string, botId: string) => scopedDatabase(pool).account(accountId, (sql) => hostEntries(sql, botId));

	it("in a group of three, a bot that passes posts nothing and a cancelled turn's late result is rejected", async () => {
		const { client, accountId, bots } = await team(["Ada", "Bea", "Cyd"]);
		const group = await groupOf(client, "Plan", bots.map((bot) => bot.id));
		const turns = new GroupTurns(scopedDatabase(pool), accountId);
		const [ada, bea, cyd] = bots.map((bot) => bot.id);
		await turns.post(group.id, "user", "@everyone what's the plan?");
		const peers = [ada!, bea!, cyd!];
		const deadline = Date.now() + 2_000;
		const answers: Record<string, () => Promise<TurnAnswer>> = { [ada!]: async () => ({ reply: "Ship on Friday." }), [bea!]: async () => ({ pass: true }) };
		expect((await turns.requestTurn(group.id, ada!, { since: 0, peers, deadline, windingDown: false }, (m) => answers[m]!())).outcome).toBe("sent");
		expect((await turns.requestTurn(group.id, bea!, { since: 0, peers, deadline, windingDown: false }, (m) => answers[m]!())).outcome).toBe("pass");
		const late = turns.requestTurn(group.id, cyd!, { since: 0, peers, deadline, windingDown: false }, async (_member, _request, turnId) => {
			await turns.cancel(turnId);
			return { reply: "Late thoughts." };
		});
		expect((await late).outcome).toBe("cancelled");
		expect((await turns.messages(group.id)).map((m) => `${m.author}: ${m.text}`)).toEqual(["user: @everyone what's the plan?", `${ada}: Ship on Friday.`]);
		expect((await turns.requestTurn(group.id, ada!, { since: 2, peers, deadline, windingDown: false }, (m) => answers[m]!())).outcome).toBe("skipped");
		expect((await turns.requestTurn(group.id, bea!, { since: 0, peers, deadline: Date.now() + 50, windingDown: false }, () => new Promise<TurnAnswer>(() => undefined))).outcome).toBe("timeout");
		const history = (await (await client.post(`/api/groups/${group.id}/history`, {})).json()) as { entries: Entry[] };
		expect(history.entries.flatMap((entry) => (entry.kind === "turn" ? [`${entry.botId}:${entry.outcome}`] : []))).toEqual([`${bea}:pass`, `${bea}:timeout`]);
	}, 60_000);

	it("gives a member only what came after its own last message, never an old question again", async () => {
		const { client, accountId, bots } = await team(["Ida", "Jo"]);
		const group = await groupOf(client, "Pair", bots.map((bot) => bot.id));
		const turns = new GroupTurns(scopedDatabase(pool), accountId);
		const member = bots[0]!.id;
		const peers = bots.map((bot) => bot.id);
		const deadline = Date.now() + 2_000;
		const seen: string[][] = [];
		const ask = async (_member: string, request: { since: { text: string }[] }) => (seen.push(request.since.map((m) => m.text)), { reply: "ok" });
		await turns.post(group.id, "user", "first question");
		await turns.requestTurn(group.id, member, { since: 0, peers, deadline, windingDown: false }, ask);
		await turns.post(group.id, "user", "second question");
		await turns.requestTurn(group.id, member, { since: 0, peers, deadline, windingDown: false }, ask);
		expect(seen).toEqual([["first question"], ["second question"]]);
	}, 60_000);

	it("gives a member the question that came before its own routine's report", async () => {
		const { client, accountId, bots } = await team(["Kai", "Lou"]);
		const group = await groupOf(client, "Report", bots.map((bot) => bot.id));
		const turns = new GroupTurns(scopedDatabase(pool), accountId);
		const member = bots[0]!.id;
		await turns.post(group.id, "user", "how far are we?");
		await turns.post(group.id, member, "Daily report: all green.");
		const turn = { since: 0, peers: [], deadline: Date.now() + 2_000, windingDown: false };
		const seen: string[] = [];
		const asked = await turns.requestTurn(group.id, member, turn, async (_member, request) => (seen.push(...request.since.map((m) => m.text)), { reply: "Halfway." }));
		expect(asked.outcome).toBe("sent");
		expect(seen).toEqual(["how far are we?"]);
	}, 60_000);

	it("gives a member at most the newest 100 messages, and ends its model call when its time is up", async () => {
		const { client, accountId, bots } = await team(["Moe", "Ned"]);
		const group = await groupOf(client, "Long", bots.map((bot) => bot.id));
		const turns = new GroupTurns(scopedDatabase(pool), accountId);
		for (let index = 1; index <= 105; index++) await turns.post(group.id, "user", `message ${index}`);
		let given: string[] = [];
		let left = 0;
		let ended = false;
		const asked = await turns.requestTurn(group.id, bots[0]!.id, { since: 0, peers: [], deadline: Date.now() + 100, windingDown: false }, (_member, request) => {
			given = request.since.map((message) => message.text);
			left = request.left;
			request.signal!.addEventListener("abort", () => (ended = true));
			return new Promise<TurnAnswer>(() => undefined);
		});
		expect(asked.outcome).toBe("timeout");
		expect([given.length, given[0], given.at(-1), left]).toEqual([100, "message 6", "message 105", 5]);
		expect(ended).toBe(true);
	}, 60_000);

	it("lists a group with no messages without a preview", async () => {
		const { client, bots } = await team(["Quill", "Rook"]);
		const group = await groupOf(client, "Quiet", bots.map((bot) => bot.id));
		const listed = ((await (await client.post("/api/bots/query", {})).json()) as { groups: Group[] }).groups.find((candidate) => candidate.id === group.id);
		expect(listed).toBeDefined();
		expect(listed).not.toHaveProperty("preview");
	}, 60_000);

	it("runs a group chat over the socket: those addressed answer, a pass is a row, and a handoff gives the next turn", async () => {
		const { client, bots } = await team(["Nova", "Finley"]);
		const [nova, finley] = bots;
		const group = await groupOf(client, "Launch", [nova!.id, finley!.id]);
		await script({ forBot: { Nova: ["Draft is ready.\nHANDOFF: Finley"], Finley: ["The dates and price match the brief. PASS"] } });
		const socket = await uiSocket(front, await socketTicket(client));
		const latest = () => socket.groupView(group.id);
		socket.send({ type: "subscribe", groupId: group.id });
		await expect.poll(latest, { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", groupId: group.id, text: "Draft the launch post", requestId: "r-group" });
		const said = () => (latest()?.entries ?? []).flatMap((entry) => (entry.kind === "message" ? [`${entry.botId ?? "user"}: ${entry.text}`] : entry.kind === "event" ? [`event: ${entry.text}`] : []));
		await expect
			.poll(said, { timeout: 30_000 })
			.toEqual(["user: Draft the launch post", `${nova!.id}: Draft is ready.`, "event: Nova handed the next step to Finley", `${finley!.id}: The dates and price match the brief. PASS`]);
		expect(latest()?.entries[0]).toMatchObject({ role: "user", sentAs: "r-group" });
		await expect.poll(() => latest()?.running, { timeout: 10_000 }).toBe(false);
		expect(((await (await client.post("/api/bots/query", {})).json()) as { groups: Group[] }).groups).toEqual([expect.objectContaining({ id: group.id, preview: "The dates and price match the brief. PASS" })]);
		const { rows: used } = (await (await client.post("/api/usage", {})).json()) as { rows: { botId: string; runs: number; inputTokens: number }[] };
		for (const bot of [nova!, finley!]) expect(used).toContainEqual(expect.objectContaining({ botId: bot.id, runs: 1, inputTokens: expect.any(Number) }));
		await script({ passInGroups: ["Nova"] });
		socket.send({ type: "submit", groupId: group.id, text: "anything else?", requestId: "r-group-2" });
		await expect.poll(() => (latest()?.entries ?? []).some((entry) => entry.kind === "turn" && entry.botId === nova!.id && entry.outcome === "pass"), { timeout: 30_000 }).toBe(true);
		const stranger = await accountWithBot(front, "Stranger");
		const theirs = await uiSocket(front, await socketTicket(stranger.client));
		theirs.send({ type: "subscribe", groupId: group.id });
		await expect.poll(() => theirs.errors, { timeout: 10_000 }).toContain("not_found");
		expect((await stranger.client.get(`/api/groups/${group.id}`)).status).toBe(404);
		theirs.ws.close();
		socket.ws.close();
		expect((await client.delete(`/api/groups/${group.id}`)).status).toBe(200);
		expect((await harness.database.query("SELECT 1 FROM group_messages WHERE group_id = $1", [group.id])).rowCount).toBe(0);
	}, 90_000);

	const openGroup = async (names: string[], name: string) => {
		const made = await team(names);
		const group = await groupOf(made.client, name, made.bots.map((bot) => bot.id));
		const socket = await uiSocket(front, await socketTicket(made.client));
		socket.send({ type: "subscribe", groupId: group.id });
		const latest = () => socket.groupView(group.id);
		await expect.poll(latest, { timeout: 10_000 }).toBeDefined();
		const said = () =>
			(latest()?.entries ?? []).flatMap((entry) =>
				entry.kind === "message" ? [`${made.bots.find((bot) => bot.id === entry.botId)?.name ?? "user"}: ${entry.text}`] : entry.kind === "event" ? [`event: ${entry.text}`] : [],
			);
		const submit = (text: string, requestId: string) => socket.send({ type: "submit", groupId: group.id, text, requestId });
		const asked = async (bot: string) =>
			((await (await fetch(`${models()}/__requests`)).json()) as { requests: { bot?: string; user: string; recent: string }[] }).requests.filter((request) => request.bot === bot);
		return { client: made.client, group, socket, latest, said, submit, asked };
	};

	it("answers a message sent while the group is answering, and keeps one sent twice once", async () => {
		const { socket, latest, said, submit, asked } = await openGroup(["Mia", "Noor"], "Busy");
		await script({ forBot: { Mia: [{ text: "First answer.", delayMs: 2_000 }, "Second answer."] } });
		submit("first question", "r-busy-1");
		await expect.poll(async () => (await asked("Mia")).length, { timeout: 20_000 }).toBe(1);
		submit("second question", "r-busy-2");
		submit("second question", "r-busy-2");
		await expect.poll(said, { timeout: 30_000 }).toEqual(["user: first question", "user: second question", "Mia: First answer.", "Mia: Second answer."]);
		await expect.poll(() => latest()?.running, { timeout: 10_000 }).toBe(false);
		const last = (await asked("Mia")).at(-1)!;
		expect(`${last.user}${last.recent}`).toContain("second question");
		expect(`${last.user}${last.recent}`).not.toContain("first question");
		socket.ws.close();
	}, 90_000);

	it("stops at once when the owner presses Stop: no answer comes, the next bot is not asked, and a new message starts again", async () => {
		const { group, socket, latest, said, submit, asked } = await openGroup(["Pip", "Rue"], "Halt");
		await script({ forBot: { Pip: [{ text: "Too late.", delayMs: 6_000 }, "Back again."] } });
		submit("@everyone go", "r-stop-1");
		await expect.poll(async () => (await asked("Pip")).length, { timeout: 20_000 }).toBe(1);
		await expect.poll(() => latest()?.running, { timeout: 10_000 }).toBe(true);
		socket.send({ type: "stop", groupId: group.id });
		await expect.poll(() => latest()?.running, { timeout: 3_000 }).toBe(false);
		await new Promise((resolve) => setTimeout(resolve, 7_000));
		expect(said()).toEqual(["user: @everyone go", "event: You stopped the group."]);
		expect(await asked("Rue")).toEqual([]);
		submit("and now?", "r-stop-2");
		await expect.poll(said, { timeout: 30_000 }).toEqual(["user: @everyone go", "event: You stopped the group.", "user: and now?", "Pip: Back again."]);
		socket.ws.close();
	}, 90_000);

	it("says nothing more after a Stop that comes while the group is choosing who answers", async () => {
		const { client, group, socket, latest, said, submit, asked } = await openGroup(["Una", "Vik"], "Choosing");
		expect((await client.patch(`/api/groups/${group.id}`, { autoAnswer: true })).ok).toBe(true);
		await script({ forBot: { "the router": [{ text: "Vik", delayMs: 3_000 }] } });
		submit("who takes this?", "r-choose-1");
		await expect.poll(() => latest()?.running, { timeout: 10_000 }).toBe(true);
		socket.send({ type: "stop", groupId: group.id });
		await expect.poll(() => latest()?.running, { timeout: 3_000 }).toBe(false);
		await new Promise((resolve) => setTimeout(resolve, 4_000));
		expect(said()).toEqual(["user: who takes this?", "event: You stopped the group."]);
		expect([...(await asked("Una")), ...(await asked("Vik"))]).toEqual([]);
		socket.ws.close();
	}, 60_000);

	it("with Auto answer, gives a message sent while the router thinks to one bot, once", async () => {
		const { client, group, latest, said, submit, socket } = await openGroup(["Wes", "Xan"], "Routed");
		expect((await client.patch(`/api/groups/${group.id}`, { autoAnswer: true })).ok).toBe(true);
		await script({ forBot: { "the router": [{ text: "Xan", delayMs: 2_000 }, "Wes"], Xan: ["Answer one."], Wes: ["Answer two."] } });
		submit("question one", "r-routed-1");
		await expect.poll(() => latest()?.running, { timeout: 10_000 }).toBe(true);
		submit("question two", "r-routed-2");
		await expect.poll(() => said().filter((line) => line.includes("Answer")), { timeout: 30_000 }).toEqual(["Xan: Answer one.", "Wes: Answer two."]);
		await expect.poll(() => latest()?.running, { timeout: 10_000 }).toBe(false);
		const requests = ((await (await fetch(`${models()}/__requests`)).json()) as { requests: { bot?: string; user: string; recent: string }[] }).requests;
		const told = (bot: string) => requests.filter((request) => request.bot === bot).map((request) => `${request.user}${request.recent}`);
		expect(told("Xan")).toEqual([expect.not.stringContaining("question two")]);
		expect(told("Wes")).toEqual([expect.stringContaining("question two")]);
		socket.ws.close();
	}, 60_000);

	it("lets a run that lost the group write nothing more, and leaves the next run's turns alone", async () => {
		const { accountId, client, bots } = await team(["Yan", "Zoe"]);
		const group = await groupOf(client, "Fenced", bots.map((bot) => bot.id));
		const database = scopedDatabase(pool);
		const key = `group:${group.id}`;
		const member = bots[0]!.id;
		const ask = { since: 0, peers: [], deadline: Date.now() + 20_000, windingDown: false };
		let answerNew = (_: TurnAnswer) => undefined as void;
		const held = (work: (turns: GroupTurns) => Promise<unknown>) =>
			withLease(pool, key, { ttlMs: 20_000 }, (lease) => work(new GroupTurns(database, accountId, Date.now, (sql) => assertLeaseHeld(sql, lease))));
		const owner = new GroupTurns(database, accountId);
		await owner.ask(group.id, "first", "f-1");
		let next: Promise<unknown> = Promise.resolve();
		await held(async (old) => {
			await old.take(group.id);
			await owner.stop(group.id, key, "You stopped the group.");
			await owner.ask(group.id, "second", "f-2");
			const started = new Promise<void>((resolve) => {
				next = held(async (turns) => {
					await turns.take(group.id);
					const turn = turns.requestTurn(group.id, member, ask, () => {
						resolve();
						return new Promise<TurnAnswer>((answer) => (answerNew = answer));
					});
					return (await turn).outcome;
				});
			});
			await started;
			await expect(old.requestTurn(group.id, member, ask, async () => ({ reply: "from the stopped run" }))).rejects.toThrow("Lost the lease");
			await expect(old.post(group.id, "event", "from the stopped run")).rejects.toThrow("Lost the lease");
			await expect(old.take(group.id)).rejects.toThrow("Lost the lease");
		});
		answerNew({ reply: "from the new run" });
		expect(await next).toBe("sent");
		expect((await owner.messages(group.id)).map((message) => message.text)).toEqual(["first", "You stopped the group.", "second", "from the new run"]);
	}, 60_000);

	const during = (query: string, work: () => Promise<unknown>): Database => {
		const database = scopedDatabase(pool);
		return {
			...database,
			account: (accountId, use) =>
				database.account(accountId, (sql) =>
					use({
						...sql,
						query: async <Row extends object>(text: string, values?: readonly SqlValue[]) => {
							const result = await sql.query<Row>(text, values);
							if (text.startsWith(query)) await work();
							return result;
						},
					}),
				),
		};
	};

	it("stops while another tab sends the same waiting message again", async () => {
		const { accountId, client, bots } = await team(["Abe", "Bo"]);
		const group = await groupOf(client, "Resent", bots.map((bot) => bot.id));
		const owner = new GroupTurns(scopedDatabase(pool), accountId);
		await owner.ask(group.id, "go", "again-1");
		let resent: Promise<void> = Promise.resolve();
		const stopping = during("UPDATE group_messages SET waiting = false", async () => {
			resent = owner.ask(group.id, "go", "again-1");
			resent.catch(() => undefined);
			await new Promise((resolve) => setTimeout(resolve, 300));
		});
		await new GroupTurns(stopping, accountId).stop(group.id, `group:${group.id}`, "You stopped the group.");
		await resent;
		expect((await owner.messages(group.id)).map((message) => message.text)).toEqual(["go", "You stopped the group."]);
		expect(await owner.waiting(group.id)).toBe(false);
	}, 60_000);

	it("leaves a run alone that starts while a Stop finds nothing to stop", async () => {
		const { accountId, client, bots } = await team(["Cal", "Dee"]);
		const group = await groupOf(client, "Idle", bots.map((bot) => bot.id));
		const key = `group:${group.id}`;
		const owner = new GroupTurns(scopedDatabase(pool), accountId);
		const ask = { since: 0, peers: [], deadline: Date.now() + 20_000, windingDown: false };
		let answer = (_: TurnAnswer) => undefined as void;
		let run: Promise<unknown> = Promise.resolve();
		const stopping = during("DELETE FROM leases", async () => {
			await owner.ask(group.id, "new question", "idle-1");
			await new Promise<void>((asked, failed) => {
				run = withLease(pool, key, { ttlMs: 20_000 }, async (lease) => {
					const turns = new GroupTurns(scopedDatabase(pool), accountId, Date.now, (sql) => assertLeaseHeld(sql, lease));
					await turns.take(group.id);
					return (await turns.requestTurn(group.id, bots[0]!.id, ask, () => (asked(), new Promise<TurnAnswer>((resolve) => (answer = resolve))))).outcome;
				});
				run.then(() => asked(), failed);
			});
		});
		await new GroupTurns(stopping, accountId).stop(group.id, key, "You stopped the group.");
		answer({ reply: "here" });
		expect(await run).toBe("sent");
		expect((await owner.messages(group.id)).map((message) => message.text)).toEqual(["new question", "here"]);
	}, 60_000);

	it("says which bot could not answer, and goes on with the next", async () => {
		const { socket, said, submit } = await openGroup(["Sol", "Tess"], "Broken");
		await script({ forBot: { Sol: [{ error: "bad key", status: 401 }], Tess: ["I can."] } });
		submit("@everyone who can?", "r-broken-1");
		await expect
			.poll(said, { timeout: 60_000 })
			.toEqual(["user: @everyone who can?", "event: Sol could not answer. Try again, or choose another model in its settings.", "Tess: I can."]);
		socket.ws.close();
	}, 90_000);

	it("keeps the files the owner attaches in a group: shown on their message, read by the members, left out of the preview", async () => {
		const { client, bots } = await team(["Iris", "Juno"]);
		const [iris, juno] = bots;
		const group = await groupOf(client, "Files", [iris!.id, juno!.id]);
		const base64 = (text: string) => Buffer.from(text).toString("base64");
		const note = (await (await client.post("/api/files", { name: "brief.txt", mime: "text/plain", kind: "attachment", data: base64("The launch is on the 14th.") })).json()) as { id: string };
		await script({ forBot: { Iris: ["Read it."] } });
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", groupId: group.id });
		await expect.poll(() => socket.groupView(group.id), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", groupId: group.id, text: "@Iris read the brief", requestId: "r-group-file", attachments: [note.id] });
		await expect.poll(() => socket.groupView(group.id)?.entries.some((entry) => entry.kind === "message" && entry.botId === iris!.id), { timeout: 30_000 }).toBe(true);
		const mine = socket.groupView(group.id)!.entries.find((entry) => entry.kind === "message" && entry.role === "user");
		expect(mine).toMatchObject({ text: "@Iris read the brief", attachments: [{ id: note.id, name: "brief.txt" }] });
		const requests = ((await (await fetch(`${models()}/__requests`)).json()) as { requests: { bot?: string; user: string; recent: string }[] }).requests;
		expect(requests.some((request) => request.bot === "Iris" && `${request.user}${request.recent}`.includes("The launch is on the 14th."))).toBe(true);
		await script({ passInGroups: ["Iris", "Juno"] });
		socket.send({ type: "submit", groupId: group.id, text: "thanks", requestId: "r-group-file-2", attachments: [note.id] });
		await expect.poll(async () => ((await (await client.post("/api/bots/query", {})).json()) as { groups: Group[] }).groups[0]?.preview, { timeout: 30_000 }).toBe("thanks");
		socket.ws.close();
	}, 90_000);

	it("tells the bots what the owner replies to and quotes in a group, and shows it on the message", async () => {
		const { client, bots } = await team(["Wren", "Yara"]);
		const [wren, yara] = bots;
		const group = await groupOf(client, "Trip", [wren!.id, yara!.id]);
		await script({ forBot: { Wren: ["Either the @Yara plan by train, or by car."] } });
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", groupId: group.id });
		await expect.poll(() => socket.groupView(group.id), { timeout: 10_000 }).toBeDefined();
		const messages = () => (socket.groupView(group.id)?.entries ?? []).filter((entry) => entry.kind === "message");
		socket.send({ type: "submit", groupId: group.id, text: "@Wren how do we go?", requestId: "r-group-ask" });
		await expect.poll(() => messages().length, { timeout: 30_000 }).toBe(2);
		await script({ forBot: { Wren: ["By train then."] } });
		const answer = messages()[1]!;
		socket.send({ type: "submit", groupId: group.id, text: "this one", requestId: "r-group-reply", replyTo: answer.id, quote: "by train" });
		await expect.poll(() => messages().length, { timeout: 30_000 }).toBe(4);
		expect(messages()[2]).toMatchObject({ role: "user", text: "this one", replyTo: answer.id, quote: "by train" });
		expect(messages()[3]).toMatchObject({ botId: wren!.id, text: "By train then." });
		const requests = ((await (await fetch(`${models()}/__requests`)).json()) as { requests: { bot?: string; user: string; recent: string }[] }).requests;
		const heard = requests.filter((request) => request.bot === "Wren").at(-1)!;
		expect(`${heard.user}${heard.recent}`).toContain(
			'(The owner replies to what Wren wrote: "Either the @Yara plan by train, or by car.")\n(The owner quotes what Wren wrote: "by train")\nOwner: this one',
		);
		expect(`${heard.user}${heard.recent}`).not.toMatch(/Owner: [^\n]*by train/);
		expect(requests.some((request) => request.bot === "Yara")).toBe(false);
		expect(((await (await client.post("/api/bots/query", {})).json()) as { groups: Group[] }).groups[0]?.preview).toBe("By train then.");
		socket.ws.close();
	}, 90_000);

	it("names no author for a quote whose words two bots wrote, unless the owner replies to one of them", async () => {
		const { accountId, client, bots } = await team(["Ana", "Ben"]);
		const [ana, ben] = bots;
		const group = await groupOf(client, "Deploys", [ana!.id, ben!.id]);
		const turns = new GroupTurns(scopedDatabase(pool), accountId);
		await turns.post(group.id, ana!.id, "The deploy failed at 9:00. The disk was full.");
		await turns.post(group.id, ben!.id, "I saw it too: The deploy failed at 9:00.");
		const heard = (written: { quote: string; replyTo?: string }) =>
			scopedDatabase(pool).account(accountId, (sql) => groupMessage(sql, group.id, { text: "why?", ...written }));
		expect(await heard({ quote: "The deploy failed at 9:00." })).not.toMatch(/Ana|Ben/);
		expect(await heard({ quote: "The disk was full." })).toContain('<quote from="Ana ');
		expect(await heard({ quote: "The deploy failed at 9:00.", replyTo: `${group.id}-1` })).toContain('<quote from="Ana ');
	}, 60_000);

	it("with Auto answer, a message naming no one goes to the member the router picks, and to the lead when it picks none", async () => {
		const { client, bots } = await team(["Quill", "Rover"]);
		const [quill, rover] = bots;
		const group = await groupOf(client, "Desk", [quill!.id, rover!.id]);
		const auto = (await (await client.patch(`/api/groups/${group.id}`, { autoAnswer: true })).json()) as Group;
		expect(auto.autoAnswer).toBe(true);
		await script({ forBot: { "the router": ["Rover", "LEAD"], Rover: ["Two trains at 9 and 11."], Quill: ["Noted."] } });
		const socket = await uiSocket(front, await socketTicket(client));
		const latest = () => socket.groupView(group.id);
		socket.send({ type: "subscribe", groupId: group.id });
		await expect.poll(latest, { timeout: 10_000 }).toBeDefined();
		const said = () =>
			(latest()?.entries ?? []).flatMap((entry) =>
				entry.kind === "message" ? [`${entry.botId ?? "user"}: ${entry.text}`] : entry.kind === "event" ? [`event: ${entry.text}`] : [],
			);
		socket.send({ type: "submit", groupId: group.id, text: "Find me a train to Leeds", requestId: "r-auto-1" });
		await expect
			.poll(said, { timeout: 30_000 })
			.toEqual(["user: Find me a train to Leeds", "event: Auto answer picked Rover", `${rover!.id}: Two trains at 9 and 11.`]);
		await expect.poll(() => latest()?.running, { timeout: 10_000 }).toBe(false);
		socket.send({ type: "submit", groupId: group.id, text: "thanks", requestId: "r-auto-2" });
		await expect.poll(() => said().slice(3), { timeout: 30_000 }).toEqual(["user: thanks", `${quill!.id}: Noted.`]);
		await expect.poll(() => latest()?.running, { timeout: 10_000 }).toBe(false);
		expect(((await (await client.patch(`/api/groups/${group.id}`, { autoAnswer: false })).json()) as Group).autoAnswer).toBeUndefined();
		socket.ws.close();
	}, 90_000);

	const message = (from: string, fromName: string, to: string, hop: number, id = `msg_${crypto.randomUUID()}`): BotMessage => ({
		id,
		fromBot: from,
		fromName,
		toBot: to,
		text: "Can you check the build?",
		intent: "request",
		hop,
	});
	const messageBot = (accountId: string, botId: string) => {
		const db = scopedDatabase(pool);
		const tool = messageBotTool({
			directory: {
				bots: async () =>
					(await db.account(accountId, (sql) => sql.query<{ id: string; name: string }>("SELECT b.id, s.value->>'name' AS name FROM bots b JOIN bot_settings s ON s.bot_id = b.id WHERE b.id <> $1", [botId]))).rows.map(
						(row) => ({ id: row.id, name: row.name, purpose: "" }),
					),
			},
			hop: async () => Number((await db.account(accountId, (sql) => sql.query<{ value: string }>("SELECT value FROM bot_meta WHERE bot_id = $1 AND key = 'chain_hop'", [botId]))).rows[0]?.value || 0),
			send: (sent) => sendBotMessage(messages, accountId, botId, sent),
		});
		return async (args: Record<string, unknown>) => {
			const result = (await tool.execute(args as never, undefined as never, undefined as never)) as { output: { text: string }[]; isError?: boolean };
			return { text: result.output.map((block) => block.text).join(""), isError: result.isError ?? false };
		};
	};

	it("refuses a seventh hop and has the bot report to the owner; a message from the owner starts a new chain", async () => {
		const { client, accountId, bots } = await team(["HopA", "HopB"]);
		const [a, b] = bots;
		expect(await receiveBotMessage(messages, accountId, message(b!.id, "HopB", a!.id, 6))).toBe(true);
		await expect.poll(async () => (await harness.database.query<{ value: string }>("SELECT value FROM bot_meta WHERE bot_id = $1 AND key = 'chain_hop'", [a!.id])).rows[0]?.value, { timeout: 20_000 }).toBe("6");
		const sent = await messageBot(accountId, a!.id)({ to: "HopB", text: "and you?", intent: "question" });
		expect(sent.isError).toBe(true);
		expect(sent.text).toMatch(/6 hops.*tell the owner/s);
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId: a!.id });
		await expect.poll(() => socket.view(a!.id), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId: a!.id, text: "ask HopB about the build", requestId: "r-new-chain" });
		await expect.poll(async () => (await messageBot(accountId, a!.id)({ to: "HopB", text: "build status?", intent: "question" })).isError, { timeout: 20_000 }).toBe(false);
		socket.ws.close();
	}, 60_000);

	it("counts on from another bot's request after its card is answered, also when another answer came in between", async () => {
		const { client, accountId, bots } = await team(["HopC", "HopD"]);
		const [c, d] = bots;
		await script({ forBot: { HopC: [{ tool: "ask_owner", args: { question: "Which tea?", choices: ["Rooibos", "Sencha"] } }, "Hello.", "Rooibos it is."] } });
		const hop = async () => (await harness.database.query<{ value: string }>("SELECT value FROM bot_meta WHERE bot_id = $1 AND key = 'chain_hop'", [c!.id])).rows[0]?.value;
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId: c!.id });
		await expect.poll(() => socket.view(c!.id), { timeout: 10_000 }).toBeDefined();
		expect(await receiveBotMessage(messages, accountId, message(d!.id, "HopD", c!.id, 4))).toBe(true);
		const card = async () => (await entries(accountId, c!.id)).find((entry) => entry.kind === "card" && entry.card.type === "question");
		await expect.poll(card, { timeout: 30_000 }).toBeDefined();
		await expect.poll(() => socket.view(c!.id)?.running, { timeout: 30_000 }).toBe(false);
		expect(await hop()).toBe("4");
		await receiveBotMessage(messages, accountId, { ...message(d!.id, "HopD", c!.id, 2), intent: "result" });
		await expect.poll(() => socket.messages(c!.id), { timeout: 30_000 }).toContain("assistant: Hello.");
		expect(await hop()).toBe("2");
		await expect.poll(() => socket.view(c!.id)?.running, { timeout: 30_000 }).toBe(false);
		socket.send({ type: "answer", botId: c!.id, entryId: (await card())!.id, requestId: "a-hop", value: "Rooibos" });
		await expect.poll(() => socket.messages(c!.id), { timeout: 30_000 }).toContain("assistant: Rooibos it is.");
		expect(await hop()).toBe("4");
		socket.ws.close();
	}, 90_000);

	it("pauses a bot: its chat, other bots and its group turns are refused until it is resumed", async () => {
		const { client, accountId, bots } = await team(["Sleeper", "Waker", "Third"]);
		const [sleeper, waker, third] = bots;
		const paused = (await (await client.post(`/api/bots/${sleeper!.id}/pause`, {})).json()) as { paused?: boolean };
		expect(paused.paused).toBe(true);
		const asked = async () => ((await (await fetch(`${models()}/__requests`)).json()) as { requests: { bot?: string }[] }).requests.filter((request) => request.bot === "Sleeper").length;
		const before = await asked();
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId: sleeper!.id });
		await expect.poll(() => socket.view(sleeper!.id), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId: sleeper!.id, text: "Are you there?", requestId: `r-${crypto.randomUUID()}` });
		await expect
			.poll(() => socket.view(sleeper!.id)?.entries.some((entry) => entry.kind === "event" && entry.text === "Sleeper is paused. Resume it to give it work."), { timeout: 10_000 })
			.toBe(true);
		socket.ws.close();
		const sent = await sendBotMessage(messages, accountId, waker!.id, { toBot: sleeper!.id, text: "Can you help?", intent: "request" });
		expect(sent).toMatchObject({ ok: false, reason: expect.stringMatching(/^Sleeper is paused by the owner/) });
		const group = await groupOf(client, "Trio", [sleeper!.id, waker!.id, third!.id]);
		const groupSocket = await uiSocket(front, await socketTicket(client));
		groupSocket.send({ type: "subscribe", groupId: group.id });
		await expect.poll(() => groupSocket.groupView(group.id), { timeout: 10_000 }).toBeDefined();
		groupSocket.send({ type: "submit", groupId: group.id, text: "@everyone hello", requestId: `g-${crypto.randomUUID()}` });
		await expect.poll(async () => ((await (await fetch(`${models()}/__requests`)).json()) as { requests: { bot?: string }[] }).requests.some((request) => request.bot === "Third"), { timeout: 30_000 }).toBe(true);
		groupSocket.ws.close();
		expect(await asked()).toBe(before);
		expect(((await (await client.post(`/api/bots/${sleeper!.id}/resume`, {})).json()) as { paused?: boolean }).paused).toBeUndefined();
		const again = await uiSocket(front, await socketTicket(client));
		again.send({ type: "subscribe", botId: sleeper!.id });
		await expect.poll(() => again.view(sleeper!.id), { timeout: 10_000 }).toBeDefined();
		again.send({ type: "submit", botId: sleeper!.id, text: "Back now?", requestId: `r-${crypto.randomUUID()}` });
		await expect.poll(asked, { timeout: 30_000 }).toBeGreaterThan(before);
		again.ws.close();
	}, 90_000);

	it("keeps an archived bot out of the other bots' team list and refuses messages to it", async () => {
		const { client, accountId, bots } = await team(["Shelved", "Asker"]);
		const [shelved, asker] = bots;
		expect((await otherBots(messages.database, accountId, asker!.id)).map((bot) => bot.name)).toContain("Shelved");
		expect((await client.post(`/api/bots/${shelved!.id}/archive`, {})).ok).toBe(true);
		expect((await otherBots(messages.database, accountId, asker!.id)).map((bot) => bot.name)).not.toContain("Shelved");
		const sent = await sendBotMessage(messages, accountId, asker!.id, { toBot: shelved!.id, text: "Still there?", intent: "request" });
		expect(sent).toMatchObject({ ok: false, reason: expect.stringMatching(/archived/) });
		const requests = async () => ((await (await fetch(`${models()}/__requests`)).json()) as { requests: { bot?: string }[] }).requests;
		const group = await groupOf(client, "Pair", [shelved!.id, asker!.id]);
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", groupId: group.id });
		await expect.poll(() => socket.groupView(group.id), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", groupId: group.id, text: "@everyone hello", requestId: `g-${crypto.randomUUID()}` });
		await expect.poll(async () => (await requests()).some((request) => request.bot === "Asker"), { timeout: 30_000 }).toBe(true);
		await expect.poll(() => socket.groupView(group.id)?.running, { timeout: 30_000 }).toBe(false);
		const asked = async () => (await requests()).filter((request) => request.bot === "Asker").length;
		const before = await asked();
		socket.send({ type: "submit", groupId: group.id, text: "hello team", requestId: `g-${crypto.randomUUID()}` });
		await expect.poll(asked, { timeout: 30_000 }).toBeGreaterThan(before);
		await expect.poll(() => socket.groupView(group.id)?.running, { timeout: 30_000 }).toBe(false);
		expect((await client.post(`/api/bots/${asker!.id}/archive`, {})).ok).toBe(true);
		socket.send({ type: "submit", groupId: group.id, text: "anyone left?", requestId: `g-${crypto.randomUUID()}` });
		await expect
			.poll(() => socket.groupView(group.id)?.entries.some((entry) => entry.kind === "event" && entry.text.startsWith("Nobody here can answer now")), { timeout: 30_000 })
			.toBe(true);
		expect((await requests()).filter((request) => request.bot === "Shelved")).toEqual([]);
		socket.ws.close();
	}, 60_000);

	it("holds messages from other bots at a usage cap, and the owner's own only when their caps stop everything", async () => {
		const { client, accountId, bots } = await team(["Spender", "Sender"]);
		const [spender, sender] = bots;
		await harness.database.query("INSERT INTO usage (account_id, bot_id, model, input, output, cost, at) VALUES ($1, $2, 'fake/fake-model', 4000, 1000, 0, $3)", [accountId, spender!.id, Date.now()]);
		await client.patch("/api/account", { usageCaps: { account: { dailyTokens: 1000 } } });
		const sent = await sendBotMessage(messages, accountId, sender!.id, { toBot: spender!.id, text: "Can you help?", intent: "request" });
		expect(sent).toMatchObject({ ok: false, reason: expect.stringMatching(/^Nothing was sent to Spender: your bots' daily cap \(1,000 tokens\) is reached.*Do not retry/) });
		const asked = async () => ((await (await fetch(`${models()}/__requests`)).json()) as { requests: { bot?: string }[] }).requests.filter((request) => request.bot === "Spender").length;
		const before = await asked();
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId: spender!.id });
		await expect.poll(() => socket.view(spender!.id), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId: spender!.id, text: "Still there?", requestId: `r-${crypto.randomUUID()}` });
		await expect.poll(asked, { timeout: 30_000 }).toBeGreaterThan(before);
		await expect.poll(() => socket.view(spender!.id)?.running, { timeout: 30_000 }).toBe(false);
		const account = (await (await client.patch("/api/account", { usageCaps: { account: { dailyTokens: 1000 }, stops: "everything" } })).json()) as { usageCaps?: object };
		expect(account.usageCaps).toEqual({ account: { dailyTokens: 1000 }, stops: "everything" });
		const held = await asked();
		socket.send({ type: "submit", botId: spender!.id, text: "And now?", requestId: `r-${crypto.randomUUID()}` });
		await expect
			.poll(() => socket.view(spender!.id)?.entries.some((entry) => entry.kind === "event" && /stop your own messages too/.test(entry.text)), { timeout: 10_000 })
			.toBe(true);
		expect(await asked()).toBe(held);
		socket.ws.close();
	}, 90_000);

	it("drops a duplicate message id and refuses another account's bot", async () => {
		const { accountId, bots } = await team(["DupA", "DupB"]);
		const [a, b] = bots;
		const once = message(b!.id, "DupB", a!.id, 1, `msg_${crypto.randomUUID()}`);
		expect(await receiveBotMessage(messages, accountId, once)).toBe(true);
		expect(await receiveBotMessage(messages, accountId, once)).toBe(false);
		expect((await harness.database.query("SELECT 1 FROM bot_messages_seen WHERE id = $1", [once.id])).rowCount).toBe(1);
		expect((await entries(accountId, a!.id)).filter((entry) => entry.kind === "bot-message")).toHaveLength(1);
		const stranger = await team(["DupC"]);
		expect(await receiveBotMessage(messages, accountId, message(stranger.bots[0]!.id, "DupC", a!.id, 1))).toBe(false);
		expect(await receiveBotMessage(messages, stranger.accountId, message(stranger.bots[0]!.id, "DupC", a!.id, 1))).toBe(false);
	}, 60_000);

	it("shows bot messages as rows, not bubbles, opens the whole exchange, and sends a request's answer back as a result", async () => {
		const { client, accountId, bots } = await team(["RowA", "RowB"]);
		const [a, b] = bots;
		await script({ forBot: { RowA: ["The build is green."], RowB: ["Thanks, noted."] } });
		const asked = await messageBot(accountId, b!.id)({ to: "RowA", text: "Can you check the build?", intent: "request" });
		expect(asked).toEqual({ text: "Sent to RowA. Its reply will come as a message.", isError: false });
		const rows = async (botId: string) => (await entries(accountId, botId)).flatMap((entry) => (entry.kind === "bot-message" ? [`${entry.direction}:${entry.peerBotId}:${entry.intent}`] : []));
		await expect.poll(() => rows(a!.id), { timeout: 30_000 }).toEqual([`from:${b!.id}:request`, `to:${b!.id}:result`]);
		await expect.poll(() => rows(b!.id), { timeout: 30_000 }).toEqual([`to:${a!.id}:request`, `from:${a!.id}:result`]);
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId: a!.id });
		await expect.poll(() => socket.view(a!.id), { timeout: 10_000 }).toBeDefined();
		expect(socket.view(a!.id)!.entries.some((entry) => entry.kind === "message")).toBe(false);
		socket.ws.close();
		const row = (await entries(accountId, a!.id)).find((entry) => entry.kind === "bot-message")!;
		const exchange = (await (await client.get(`/api/bots/${a!.id}/exchanges/${row.id}`)).json()) as { peerBotId: string; messages: { from: string; text: string }[] };
		expect(exchange.peerBotId).toBe(b!.id);
		expect(exchange.messages.map((m) => `${m.from}:${m.text}`)).toEqual([`${b!.id}:Can you check the build?`, `${a!.id}:The build is green.`]);
		const bot = (await (await client.get(`/api/bots/${a!.id}`)).json()) as { preview?: string };
		expect(bot.preview).toBe("Messaged RowB: The build is green.");
	}, 90_000);

	it("wakes a bot on a plain message, sends its answer back, and shows the sender's answer to that in its own chat", async () => {
		const { client, accountId, bots } = await team(["HiA", "HiB"]);
		const [a, b] = bots;
		await script({ forBot: { HiA: ["Hi HiB, all good here."], HiB: ["HiA says all is good."] } });
		const sent = await messageBot(accountId, b!.id)({ to: "HiA", text: "Hello", intent: "status" });
		expect(sent.isError).toBe(false);
		const rows = async (botId: string) => (await entries(accountId, botId)).flatMap((entry) => (entry.kind === "bot-message" ? [`${entry.direction}:${entry.intent}:${entry.text}`] : []));
		await expect.poll(() => rows(a!.id), { timeout: 30_000 }).toEqual(["from:status:Hello", "to:result:Hi HiB, all good here."]);
		await expect.poll(() => rows(b!.id), { timeout: 30_000 }).toEqual(["to:status:Hello", "from:result:Hi HiB, all good here."]);
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId: b!.id });
		await expect
			.poll(() => socket.view(b!.id)?.entries.flatMap((entry) => (entry.kind === "message" ? [`${entry.role}:${entry.text}`] : [])), { timeout: 30_000 })
			.toEqual(["assistant:HiA says all is good."]);
		socket.ws.close();
		await expect.poll(async () => ((await (await client.get(`/api/bots/${b!.id}`)).json()) as { preview?: string }).preview, { timeout: 10_000 }).toBe("HiA says all is good.");
		expect(await rows(a!.id)).toHaveLength(2);
	}, 90_000);

	it("sends nothing back when the woken bot answers PASS", async () => {
		const { accountId, bots } = await team(["PassA", "PassB"]);
		const [a, b] = bots;
		await script({ forBot: { PassA: ["PASS"] } });
		await messageBot(accountId, b!.id)({ to: "PassA", text: "FYI: the deploy finished.", intent: "status" });
		const asked = async () => ((await (await fetch(`${models()}/__requests`)).json()) as { requests: { bot?: string }[] }).requests.filter((request) => request.bot === "PassA").length;
		await expect.poll(asked, { timeout: 30_000 }).toBeGreaterThan(0);
		await expect.poll(async () => (await harness.database.query("SELECT 1 FROM bot_requests WHERE bot_id = $1", [a!.id])).rowCount, { timeout: 30_000 }).toBe(0);
		expect((await entries(accountId, b!.id)).filter((entry) => entry.kind === "bot-message")).toHaveLength(1);
	}, 90_000);

	it("sends nothing back and forgets the request when the owner declines what the asked bot stopped at", async () => {
		const { client, accountId, bots } = await team(["DeclineA", "DeclineB"]);
		const [a, b] = bots;
		await script({ forBot: { DeclineA: [{ tool: "send_email", args: { to: "dana@example.com", subject: "Hi", body: "hello" } }, "Hello."] } });
		await messageBot(accountId, b!.id)({ to: "DeclineA", text: "Mail Dana, please.", intent: "request" });
		const waiting = async () => (await harness.database.query("SELECT parked FROM bot_requests WHERE bot_id = $1", [a!.id])).rows;
		await expect.poll(waiting, { timeout: 30_000 }).toEqual([{ parked: true }]);
		const { approvals } = (await (await client.post("/api/approvals", { botId: a!.id })).json()) as { approvals: { id: string }[] };
		expect((await client.post(`/api/approvals/${approvals[0]!.id}`, { decision: "deny" })).status).toBe(200);
		expect(await waiting()).toEqual([{ parked: false }]);
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "submit", botId: a!.id, text: "Hi", requestId: `r-${crypto.randomUUID()}` });
		await expect.poll(waiting, { timeout: 30_000 }).toEqual([]);
		socket.ws.close();
		expect((await entries(accountId, b!.id)).filter((entry) => entry.kind === "bot-message")).toHaveLength(1);
	}, 90_000);

	it("sends a request's answer back when the asked bot first stopped at a card for the owner", async () => {
		const { client, accountId, bots } = await team(["CardA", "CardB"]);
		const [a, b] = bots;
		await script({ forBot: { CardA: [{ tool: "ask_owner", args: { question: "Which tea has no caffeine?", choices: ["Rooibos", "Sencha"] } }, "Rooibos has no caffeine."], CardB: ["Thanks, noted."] } });
		await messageBot(accountId, b!.id)({ to: "CardA", text: "Which of our teas has no caffeine?", intent: "question" });
		const card = async () => (await entries(accountId, a!.id)).find((entry) => entry.kind === "card" && entry.card.type === "question");
		await expect.poll(card, { timeout: 30_000 }).toBeDefined();
		await expect.poll(async () => ((await (await client.get(`/api/bots/${a!.id}`)).json()) as { status: string }).status, { timeout: 30_000 }).toBe("idle");
		const results = async () => (await entries(accountId, b!.id)).flatMap((entry) => (entry.kind === "bot-message" && entry.direction === "from" ? [entry.text] : []));
		expect(await results()).toEqual([]);
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId: a!.id });
		await expect.poll(() => socket.view(a!.id), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "answer", botId: a!.id, entryId: (await card())!.id, requestId: "a-card", value: "Rooibos" });
		await expect.poll(results, { timeout: 30_000 }).toEqual(["Rooibos has no caffeine."]);
		socket.ws.close();
	}, 90_000);

	it("sends files from the sender's computer into the recipient's Library, and tells the recipient where they are", async () => {
		const { client, accountId, bots } = await team(["FileA", "FileB"]);
		const [a, b] = bots;
		await client.patch(`/api/bots/${b!.id}`, { computerAccess: false });
		const fromComputer = async (path: string) =>
			path === "~/report.csv" ? { name: "report.csv", bytes: new TextEncoder().encode("a,b\n1,2\n") } : { error: `${path}: no such file` };
		const send = (paths: string[]) => sendBotMessage(messages, accountId, a!.id, { toBot: b!.id, text: "Here is the report.", intent: "status", paths }, fromComputer);
		expect(await send(["~/missing.csv"])).toEqual({ ok: false, reason: "Nothing was sent. ~/missing.csv: no such file" });
		expect(await sendBotMessage(messages, accountId, a!.id, { toBot: b!.id, text: "x", intent: "status", paths: ["~/report.csv"] })).toMatchObject({ ok: false, reason: expect.stringMatching(/no computer/) });
		expect(await send(["~/report.csv"])).toMatchObject({ ok: true });
		const files = (await (await client.post("/api/files/query", { botId: b!.id })).json()) as { files: { name: string; botId?: string }[] };
		expect(files.files).toMatchObject([{ name: "report.csv", botId: b!.id }]);
		await expect
			.poll(async () => (await (await fetch(`${models()}/__requests`)).json() as { requests: { bot?: string; user: string }[] }).requests.find((request) => request.bot === "FileB")?.user, { timeout: 20_000 })
			.toMatch(/Files sent with it:\n- report\.csv \(8 bytes\): not on your computer; the owner has it in your Library/);
	}, 60_000);
});
