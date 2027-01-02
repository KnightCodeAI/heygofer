import { testServerUrl } from "@heygofer/db/testing";
import type { Bot, Run } from "@heygofer/protocol";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { accountWithBot, type ApiHarness, type Browser, openApiHarness } from "./support/api-harness.ts";

type Query = (...args: unknown[]) => unknown;

describe.skipIf(!testServerUrl)("a database connection", () => {
	let harness: ApiHarness;
	let front = "";
	const overlapping: unknown[] = [];

	beforeAll(async () => {
		const asked = pg.Client.prototype.query as Query;
		const open = new WeakMap<object, number>();
		vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args: unknown[]) {
			const answer = asked.apply(this, args);
			if (!(answer instanceof Promise)) return answer;
			if (open.get(this)) overlapping.push(args[0]);
			open.set(this, (open.get(this) ?? 0) + 1);
			const done = () => void open.set(this, open.get(this)! - 1);
			answer.then(done, done);
			return answer;
		} as never);
		harness = await openApiHarness();
		front = (await harness.start({ idleMs: 30_000 })).base;
	}, 180_000);

	afterAll(async () => {
		await harness?.close();
		vi.restoreAllMocks();
	});

	const answer = async <T>(response: Promise<Response>) => {
		const got = await response;
		expect(got.status).toBe(200);
		return (await got.json()) as T;
	};

	it.each<[string, (client: Browser, botId: string, more: string[]) => Promise<void>]>([
		[
			"the runs of a bot's routines",
			async (client, botId) => expect((await answer<{ runs: Run[] }>(client.post("/api/runs", { botId }))).runs).toEqual([]),
		],
		["a search", async (client) => expect(JSON.stringify(await answer(client.post("/api/search", { q: "dot" })))).toContain("Dot")],
		[
			"the bots a bot manages",
			async (client, botId, more) => {
				const path = `/api/bots/${botId}/managed`;
				expect((await answer<{ bots: Bot[] }>(client.put(path, { botIds: more }))).bots.map((one) => one.id)).toEqual(more);
				expect((await answer<{ bots: Bot[] }>(client.get(path))).bots).toHaveLength(more.length);
			},
		],
		[
			"an imported team",
			async (client, botId, more) => {
				const group = await answer<{ id: string }>(client.post("/api/groups", { name: "Desk", memberIds: [botId, ...more], leadId: botId }));
				const { team } = await answer<{ team: object }>(client.get(`/api/groups/${group.id}/team`));
				const added = await answer<{ bots: Bot[] }>(client.post("/api/teams/import", { team, bots: [0, 1, 2] }));
				expect(added.bots.map((one) => one.name)).toHaveLength(3);
			},
		],
	])("gets one query at a time for %s", async (_what, read) => {
		const { client, bot } = await accountWithBot(front, "Ada");
		const more: string[] = [];
		for (const name of ["Bea", "Dot"]) {
			more.push((await answer<Bot>(client.post("/api/bots", { name }))).id);
			await answer(
				client.post("/api/routines", { botId: bot.id, name, prompt: "x", triggers: [], grant: { actions: [], targets: [], limits: {} }, active: false }),
			);
		}
		overlapping.length = 0;
		await read(client, bot.id, more);
		expect(overlapping).toEqual([]);
	});
});
