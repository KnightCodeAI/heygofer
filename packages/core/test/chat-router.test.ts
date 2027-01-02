import type { ModelRef } from "@heygofer/protocol";
import type { Database, Sql } from "@heygofer/ports";
import { describe, expect, it, vi } from "vitest";
import { speakerLine } from "../src/channels/format.ts";
import {
	FOLLOW_UP_MS,
	mainBot,
	namedBot,
	pickBot,
	ROUTER_TIMEOUT_MS,
	type RouteCandidate,
	type RouteJudge,
	routerAnswer,
	routerPrompt,
} from "../src/channels/router.ts";
import { namedAddress } from "../src/channels/mail-addresses.ts";

const bot = (id: string, name: string, extra: Partial<RouteCandidate> = {}): RouteCandidate => ({
	id,
	name,
	apps: [],
	paused: false,
	main: false,
	manager: false,
	...extra,
});
const ada = bot("b1", "Ada", { purpose: "travel and bookings", main: true });
const pip = bot("b2", "Pip", { purpose: "the owner's code and GitHub", apps: ["github"] });
const al = bot("b3", "Al", { purpose: "groceries" });
const alex = bot("b4", "Alex", { purpose: "finance" });

describe("namedBot", () => {
	const all = [ada, pip, al, alex];
	it("finds a bot mentioned with @ anywhere, or named at the start", () => {
		expect(namedBot("can you check this @Pip", all)?.id).toBe("b2");
		expect(namedBot("Pip, what failed in CI?", all)?.id).toBe("b2");
		expect(namedBot("hey ada: book the 9am train", all)?.id).toBe("b1");
		expect(namedBot("Pip", all)?.id).toBe("b2");
	});
	it("does not take a name inside a word or later in a sentence", () => {
		expect(namedBot("I'll ask Pip later", all)).toBeUndefined();
		expect(namedBot("adagio tempo please", all)).toBeUndefined();
		expect(namedBot("email @pipeline team", all)).toBeUndefined();
		for (const address of ["me@pip.com", "josé@pip.com", "x+@pip.com"])
			expect(namedBot(`write to ${address}`, all)).toBeUndefined();
		expect(namedBot("ask @Pip. Thanks", all)?.id).toBe("b2");
		expect(namedBot("(@Pip) please", all)?.id).toBe("b2");
		expect(namedBot("你好@Pip", all)?.id).toBe("b2");
	});
	it("prefers the longer name and refuses two different bots", () => {
		expect(namedBot("Alex, how much did I spend?", all)?.id).toBe("b4");
		expect(namedBot("@Ada and @Pip both look", all)).toBeUndefined();
	});
});

describe("mainBot", () => {
	it("is the main bot, else a Chief of Staff, else the first awake", () => {
		expect(mainBot([pip, ada])?.id).toBe("b1");
		expect(mainBot([pip, bot("c", "Chief", { manager: true })])?.id).toBe("c");
		expect(mainBot([{ ...ada, paused: true }, pip])?.id).toBe("b2");
		expect(mainBot([])).toBeUndefined();
	});
});

describe("routerAnswer", () => {
	const roster = [ada, pip];
	it("takes a confident pick by id or by name", () => {
		expect(routerAnswer('{"bot": "b2", "confidence": 0.8}', roster)).toEqual({ bot: pip });
		expect(routerAnswer('Sure: {"bot": "ada", "confidence": 0.9}', roster)).toEqual({ bot: ada });
	});
	it("says why it does not decide", () => {
		expect(routerAnswer("Pip should answer", roster)).toEqual({ undecided: "unparsed" });
		expect(routerAnswer("{bot: b2}", roster)).toEqual({ undecided: "unparsed" });
		expect(routerAnswer('{"bot": "b9", "confidence": 1}', roster)).toEqual({ undecided: "off-roster" });
		expect(routerAnswer('{"bot": "b2", "confidence": 0.3}', roster)).toEqual({ undecided: "unsure" });
		expect(routerAnswer('{"bot": "b2"}', roster)).toEqual({ undecided: "unsure" });
	});
});

describe("routerPrompt", () => {
	it("lists each bot's purpose and apps, and who the owner was talking to", () => {
		const { system, user } = routerPrompt([ada, pip], "and the hotel?", { name: "Ada", minutesAgo: 4 });
		expect(system).toContain("name: Pip");
		expect(system).toContain("for: travel and bookings");
		expect(system).toContain("can use: github");
		expect(system).toContain("names an app only some bots can use");
		expect(user).toContain("last talking with Ada, 4 minutes ago");
		expect(user).toContain("and the hotel?");
	});
	it("says nothing about apps when no bot has one", () => {
		expect(routerPrompt([ada, al], "hi").system).not.toContain("names an app");
	});
});

function standIn(bots: RouteCandidate[], router?: ModelRef): Database {
	const sql = {
		query: async (text: string, params: unknown[] = []) => {
			if (text.startsWith("SELECT id FROM bots")) return { rows: bots.map((one) => ({ id: one.id })) };
			if (text.includes("FROM account_docs")) {
				const key = params[1] ?? (text.includes("'sidebar'") ? "sidebar" : "profile");
				const value =
					key === "sidebar"
						? {
								sections: [],
								groups: {},
								bots: Object.fromEntries(bots.map((one) => [one.id, { paused: one.paused, main: one.main }])),
							}
						: { timeZone: "UTC", helperModels: router ? { router } : {} };
				return { rows: [{ value }] };
			}
			if (text.includes("FROM bot_settings")) {
				const one = bots.find((candidate) => candidate.id === params[0]);
				return {
					rows: one
						? [
								{
									value: {
										name: one.name,
										purpose: one.purpose ?? "",
										appIds: one.apps,
										manager: one.manager,
										model: { provider: "fake", modelId: "fake-model" },
									},
								},
							]
						: [],
				};
			}
			return { rows: [] };
		},
	} as unknown as Sql;
	return {
		account: async (_accountId: string, work: (sql: Sql) => Promise<unknown>) => work(sql),
		system: async (_label: string, work: (sql: Sql) => Promise<unknown>) => work(sql),
	} as unknown as Database;
}

describe("pickBot", () => {
	const now = 1_000_000_000;
	const calls: { model: ModelRef; user: string }[] = [];
	const judge =
		(answer: string | Error): RouteJudge =>
		async (_accountId, model, _system, user) => {
			calls.push({ model, user });
			if (answer instanceof Error) throw answer;
			return answer;
		};
	const database = standIn([ada, pip]);

	it("keeps a pinned chat with its bot without reading anything", async () => {
		expect(await pickBot(standIn([]), judge("{}"), { accountId: "a", text: "hi", pinned: "b9" })).toEqual({
			botId: "b9",
			how: "pinned",
		});
	});
	it("goes to the bot the message names without asking the router", async () => {
		calls.length = 0;
		expect(await pickBot(database, judge("{}"), { accountId: "a", text: "Pip, is CI green?" }, now)).toEqual({
			botId: "b2",
			how: "named",
		});
		expect(calls).toEqual([]);
	});
	it("keeps a conversation going with its bot when the router is unsure, but follows a change of subject", async () => {
		const last = { botId: "b2", at: now - 30_000 };
		expect(
			await pickBot(database, judge('{"bot": "", "confidence": 0}'), { accountId: "a", text: "and main?", last }, now),
		).toEqual({ botId: "b2", how: "follow-up", undecided: "unsure" });
		expect(
			await pickBot(database, judge(new Error("down")), { accountId: "a", text: "and main?", last }, now),
		).toMatchObject({ botId: "b2", how: "follow-up" });
		expect(
			await pickBot(
				database,
				judge('{"bot": "b1", "confidence": 0.9}'),
				{ accountId: "a", text: "plan my week", last },
				now,
			),
		).toEqual({ botId: "b1", how: "router" });
		expect(await pickBot(database, undefined, { accountId: "a", text: "and main?", last }, now)).toMatchObject({
			botId: "b2",
			how: "follow-up",
		});
	});
	it("asks the router after the follow-up window, telling it who the owner was talking to", async () => {
		calls.length = 0;
		const pick = await pickBot(
			database,
			judge('{"bot": "b1", "confidence": 0.9}'),
			{ accountId: "a", text: "book a hotel", last: { botId: "b2", at: now - FOLLOW_UP_MS - 1 } },
			now,
		);
		expect(pick).toEqual({ botId: "b1", how: "router" });
		expect(calls[0]?.user).toContain("last talking with Pip");
		expect(calls[0]?.model).toEqual({ provider: "fake", modelId: "fake-model" });
	});
	it("stops the router's request when it answers too late", async () => {
		vi.useFakeTimers();
		try {
			let given: AbortSignal | undefined;
			const silent: RouteJudge = (_accountId, _model, _system, _user, _botId, signal) => {
				given = signal;
				return new Promise(() => {});
			};
			const picked = pickBot(database, silent, { accountId: "a", text: "book a hotel" });
			await vi.advanceTimersByTimeAsync(ROUTER_TIMEOUT_MS - 1);
			expect(given?.aborted).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			expect(await picked).toMatchObject({ botId: "b1", undecided: "unreachable" });
			expect(given?.aborted).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});
	it("runs on the owner's Routing model when one is chosen", async () => {
		calls.length = 0;
		const chosen = { provider: "fake", modelId: "fake-fast" };
		await pickBot(standIn([ada, pip], chosen), judge('{"bot": "b2", "confidence": 0.9}'), {
			accountId: "a",
			text: "what broke?",
		});
		expect(calls[0]?.model).toEqual(chosen);
	});
	it("lands on the main bot when the router is unsure, wrong, failing or not to be asked", async () => {
		expect(
			await pickBot(database, judge('{"bot": "b2", "confidence": 0.2}'), { accountId: "a", text: "hmm" }),
		).toMatchObject({ botId: "b1", how: "main", undecided: "unsure" });
		expect(
			await pickBot(database, judge('{"bot": "zz", "confidence": 1}'), { accountId: "a", text: "hmm" }),
		).toMatchObject({ botId: "b1", undecided: "off-roster" });
		expect(await pickBot(database, judge(new Error("down")), { accountId: "a", text: "hmm" })).toMatchObject({
			botId: "b1",
			undecided: "unreachable",
		});
		calls.length = 0;
		expect(await pickBot(database, judge("{}"), { accountId: "a", text: "you won a prize", ask: false })).toMatchObject(
			{ botId: "b1", how: "main" },
		);
		expect(calls).toEqual([]);
	});
	it("never asks the router for an account with one awake bot", async () => {
		calls.length = 0;
		expect(
			await pickBot(standIn([ada, { ...pip, paused: true }]), judge("{}"), { accountId: "a", text: "anything" }),
		).toEqual({ botId: "b1", how: "only" });
		expect(calls).toEqual([]);
		expect(
			await pickBot(standIn([ada, { ...pip, paused: true }]), judge("{}"), { accountId: "a", text: "@Pip hi" }),
		).toEqual({ botId: "b2", how: "named" });
	});
	it("has nowhere to go without bots", async () => {
		expect(await pickBot(standIn([]), judge("{}"), { accountId: "a", text: "hi" })).toBeUndefined();
	});
});

describe("labels", () => {
	it("leads a shared chat's message with the bot's name, keeping a block on its own line", () => {
		expect(speakerLine("Ada", "Booked.")).toBe("**Ada:** Booked.");
		expect(speakerLine("Ada", "- one\n- two")).toBe("**Ada:**\n- one\n- two");
		expect(speakerLine("Ada", "")).toBe("");
	});
	it("puts the bot's name on the account's address, safely", () => {
		expect(namedAddress("Ada", "raghav@bots.example")).toBe("Ada <raghav@bots.example>");
		expect(namedAddress('Ev"il <x@y>\r\nBcc: z', "raghav@bots.example")).toBe("Evil x@yBcc: z <raghav@bots.example>");
		expect(namedAddress("Raghav's bot", "r@b.c")).toBe("Raghav's bot <r@b.c>");
	});
});
