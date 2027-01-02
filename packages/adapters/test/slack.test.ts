import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { slackChannelMessages } from "@heygofer/core/channels";
import { type ChannelFilesConfig, receiveChannelFiles } from "../src/bots/channel-files.ts";
import { SCOPES, SLACK_BRIEF_TTL_MS, SLACK_NAME_TTL_MS, slack } from "../src/providers/messaging/slack/index.ts";

let server: Server | undefined;
const addressOf = (one: Server) => `http://127.0.0.1:${(one.address() as { port: number }).port}`;
afterEach(async () => {
	vi.restoreAllMocks();
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
});

async function slackApi(known: boolean) {
	const asked: string[] = [];
	server = createServer((request, response) => {
		const url = new URL(request.url ?? "/", "http://slack");
		asked.push(`${url.pathname}?${url.searchParams}`);
		const body = !known
			? { ok: false, error: "not_found" }
			: url.pathname === "/conversations.info"
				? { ok: true, channel: { name: "deploys" } }
				: { ok: true, user: { real_name: "Asha Rao", profile: { display_name: "asha" } } };
		response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
	});
	await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
	const app = slack({
		apiUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
		sessionSecret: "unused",
		appOrigin: "https://bots.example",
		token: async () => "xoxb-test",
	});
	return { app, asked };
}

describe("a Slack notice", () => {
	it("posts as the app, with no bot's name", async () => {
		const posted: Record<string, unknown>[] = [];
		server = createServer((request, response) => {
			let raw = "";
			request.on("data", (chunk) => (raw += chunk));
			request.on("end", () => {
				posted.push({ path: request.url, ...(JSON.parse(raw || "{}") as Record<string, unknown>) });
				response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, ts: "1.1" }));
			});
		});
		await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
		const app = slack({
			apiUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
			sessionSecret: "unused",
			appOrigin: "https://bots.example",
			token: async () => "xoxb-test",
			canRename: async () => true,
		});
		await app.notice("acct", "T8:C5", "Linked.");
		expect(posted).toEqual([{ path: "/chat.postMessage", channel: "C5", text: "Linked." }]);
	});
});

describe("Slack channel and user names", () => {
	it("asks Slack once per workspace within the cache time, whoever asks, again after it", async () => {
		const { app, asked } = await slackApi(true);
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		const events = await Promise.all(
			["acct-a", "acct-a"].map(async (account) => ({
				channel: await app.channelName(account, "T1:C7"),
				user: await app.userName(account, "T1", "U7"),
			})),
		);
		expect(events).toEqual(Array(2).fill({ channel: "deploys", user: "asha" }));
		expect(await app.channelName("acct-b", "T1:C7")).toBe("deploys");
		expect(await app.userName("acct-b", "T1", "U7")).toBe("asha");
		expect(asked).toEqual(["/conversations.info?channel=C7", "/users.info?user=U7"]);
		expect(await app.channelName("acct-a", "T2:C7")).toBe("deploys");
		expect(asked).toHaveLength(3);
		clock.mockReturnValue(now + SLACK_NAME_TTL_MS + 1);
		expect(await app.channelName("acct-a", "T1:C7")).toBe("deploys");
		expect(asked).toHaveLength(4);
	});

	it("drops only the oldest answer when it holds too many", async () => {
		let asked = 0;
		vi.stubGlobal("fetch", async () => Response.json({ ok: true, user: { real_name: `Person ${++asked}` } }));
		onTestFinished(() => void vi.unstubAllGlobals());
		const app = slack({ sessionSecret: "s", appOrigin: "https://bots.example", token: async () => "xoxb" });
		for (let user = 1; user <= 5_001; user++) await app.userName("a", "T1", `U${user}`);
		expect(await app.userName("a", "T1", "U2")).toBe("Person 2");
		expect(await app.userName("a", "T1", "U1")).toBe("Person 5002");
	});

	it("does not keep a name Slack did not give", async () => {
		const { app, asked } = await slackApi(false);
		expect(await app.userName("acct", "T1", "U9")).toBeUndefined();
		expect(await app.userName("acct", "T1", "U9")).toBeUndefined();
		expect(asked).toHaveLength(2);
		expect(await app.channelName("acct", "T1")).toBeUndefined();
		expect(asked).toHaveLength(2);
	});
});

describe("a Slack lookup that fails", () => {
	it("gives up on a Slack that never answers", async () => {
		server = createServer(() => undefined);
		await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
		const app = slack({
			apiUrl: addressOf(server),
			sessionSecret: "s",
			appOrigin: "https://bots.example",
			token: async () => "xoxb",
		});
		const limit = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
			const stop = new AbortController();
			setTimeout(() => stop.abort(), 50);
			return stop.signal;
		});
		expect(await app.isPublic("a", "T1:C1")).toBe(false);
		expect(limit).toHaveBeenCalledWith(5_000);
	}, 5_000);

	const answering = (answer: (path: string, token: string, signal: AbortSignal) => Promise<Response>) => {
		vi.stubGlobal("fetch", (input: string, init: { headers: { authorization: string }; signal: AbortSignal }) =>
			answer(new URL(input).pathname.split("/").at(-1)!, init.headers.authorization.slice(7), init.signal),
		);
		onTestFinished(() => void vi.unstubAllGlobals());
		return slack({
			sessionSecret: "s",
			appOrigin: "https://bots.example",
			token: async (account) => `xoxb-${account}`,
		});
	};

	it("is asked once more when the connection drops or the answer is no answer, not when Slack says no", async () => {
		const replies = [
			() => Promise.reject(new TypeError("fetch failed")),
			async () => Response.json({ ok: true, channel: { is_private: false } }),
			async () => Response.json({ ok: false, error: "internal_error" }),
			async () => Response.json({ ok: true, user: { real_name: "Asha Rao" } }),
			async () => new Response("<h1>Bad gateway</h1>", { status: 502 }),
			async () => Response.json({ ok: true, members: ["U1"] }),
			async () => Response.json({ ok: false, error: "ratelimited" }, { status: 429 }),
			async () => Response.json({ ok: true, channel: { name: "deploys" } }),
		];
		const app = answering(() => replies.shift()!());
		expect(await app.isPublic("a", "T1:C1")).toBe(true);
		expect(await app.userName("a", "T1", "U1")).toBe("Asha Rao");
		expect(await app.isMember("a", "T1:C1", "U1")).toBe(true);
		expect(await app.channelName("a", "T1:C1")).toBeUndefined();
		expect(replies).toHaveLength(1);
	});

	it("keeps no other account waiting on it, whose own token may work", async () => {
		const dead = Promise.withResolvers<Response>();
		const asked: string[] = [];
		const app = answering(async (_path, token) => {
			asked.push(token);
			return token === "xoxb-gone" ? dead.promise : Response.json({ ok: true, channel: { is_private: false } });
		});
		const gone = [app.isPublic("gone", "T1:C1"), app.isPublic("gone", "T1:C1")];
		expect(await app.isPublic("live", "T1:C1")).toBe(true);
		dead.resolve(Response.json({ ok: false, error: "account_inactive" }));
		expect(await Promise.all(gone)).toEqual([false, false]);
		expect(await app.isPublic("live", "T1:C1")).toBe(true);
		expect(asked).toEqual(["xoxb-gone", "xoxb-live"]);
	});

	const shortWaits = (byWait: Record<number, number>) =>
		vi.spyOn(AbortSignal, "timeout").mockImplementation((wait) => {
			const stop = new AbortController();
			setTimeout(() => stop.abort(), byWait[wait]);
			return stop.signal;
		});
	const slowly = (signal: AbortSignal, ms = 1e9) =>
		new Promise<void>((resolve, reject) => {
			setTimeout(resolve, Math.min(ms, 60_000)).unref();
			signal.addEventListener("abort", () => reject(new DOMException("timed out", "TimeoutError")));
			if (signal.aborted) reject(new DOMException("timed out", "TimeoutError"));
		});

	it("gives each page of a channel's members its own time, and all of them a longer one", async () => {
		shortWaits({ 5_000: 400, 15_000: 1_200 });
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		let pages = 0;
		let last = 5;
		const app = answering(async (_path, _token, signal) => {
			await slowly(signal, 150);
			const done = ++pages === last;
			return Response.json({
				ok: true,
				members: done ? ["U1"] : [],
				response_metadata: { next_cursor: done ? "" : "more" },
			});
		});
		expect(await app.isMember("a", "T1:C1", "U1")).toBe(true);
		expect(pages).toBe(5);
		pages = 0;
		last = 20;
		expect(await app.isMember("a", "T1:C2", "U1")).toBe(false);
		expect(pages).toBeLessThan(10);
		pages = 0;
		last = 1;
		expect(await app.isMember("b", "T1:C2", "U1")).toBe(false);
		clock.mockReturnValue(now + 19_000);
		expect(await app.isMember("b", "T1:C2", "U1")).toBe(false);
		expect(pages).toBe(0);
		clock.mockReturnValue(now + 20_000);
		expect(await app.isMember("b", "T1:C2", "U1")).toBe(true);
	});

	const slackThatHangs = (hangs: (path: string) => boolean, tokenMs = () => 0) => {
		shortWaits({ 5_000: 50, 15_000: 500 });
		const asked: string[] = [];
		vi.stubGlobal("fetch", async (input: string, init: { headers: { authorization: string }; signal: AbortSignal }) => {
			const path = input.split("/api/")[1]!;
			asked.push(`${init.headers.authorization.slice(-1)} ${path}`);
			if (hangs(path)) await slowly(init.signal);
			const more = path.includes("C-ALL") && !path.includes("cursor");
			return Response.json({
				ok: true,
				channel: { name: "deploys", is_private: false },
				members: ["U1"],
				user: { real_name: "Asha Rao" },
				response_metadata: { next_cursor: more ? "page2" : "" },
			});
		});
		onTestFinished(() => void vi.unstubAllGlobals());
		const app = slack({
			sessionSecret: "s",
			appOrigin: "https://bots.example",
			token: async (account) => {
				await new Promise((resolve) => setTimeout(resolve, tokenMs()));
				return `xoxb-${account}`;
			},
		});
		return { asked, app };
	};

	it("is asked three times for the same event when Slack does not answer in time, however many accounts ask", async () => {
		let dead = true;
		const { app, asked } = slackThatHangs(() => dead);
		const event = new Map();
		for (const account of ["a", "b", "c", "d", "e"]) {
			expect(await app.isPublic(account, "T1:C1", event)).toBe(false);
			expect(await app.isMember(account, "T1:C1", "U1", event)).toBe(false);
		}
		expect(asked).toEqual(
			["a", "b", "c"].flatMap((account) => [
				`${account} conversations.info?channel=C1`,
				`${account} conversations.members?channel=C1&limit=1000`,
			]),
		);
		dead = false;
		const next = new Map();
		expect(await app.isPublic("b", "T1:C1", next)).toBe(true);
		expect(await app.isMember("b", "T1:C1", "U1", next)).toBe(true);
	});

	it("costs several events of one channel at the same time a few shared waits, not one for each account", async () => {
		const { app, asked } = slackThatHangs(() => true);
		const post = async (after: number) => {
			const event = new Map();
			for (let account = 0; account < 12; account++) {
				await new Promise((resolve) => setTimeout(resolve, after));
				expect(await app.isMember(String(account), "T1:G1", `U${account}`, event)).toBe(false);
			}
		};
		await Promise.all([post(1), post(20), post(35)]);
		const members = "conversations.members?channel=G1&limit=1000";
		expect(asked.slice(0, 3)).toEqual([`0 ${members}`, `1 ${members}`, `2 ${members}`]);
		expect(asked.length).toBeLessThanOrEqual(4);
	});

	it("hides an event only from the accounts that waited while Slack was silent, up to three", async () => {
		let hangs = 1;
		const { app, asked } = slackThatHangs(() => hangs-- > 0);
		const post = async (chat: string) => {
			const event = new Map();
			const heard: boolean[] = [];
			for (const account of ["a", "b", "c", "d"]) heard.push(await app.isMember(account, chat, "U1", event));
			return heard;
		};
		const during = async (chat: string) => {
			const before = asked.length;
			const first = post(chat);
			await vi.waitFor(() => expect(asked).toHaveLength(before + 1), { interval: 1 });
			await new Promise((resolve) => setTimeout(resolve, 5));
			const [, ...later] = await Promise.all([first, post(chat), post(chat)]);
			return { heard: [await first, ...later], requests: asked.length - before };
		};
		const oneSlow = [false, true, true, true];
		expect(await during("T1:G1")).toEqual({ heard: Array(3).fill(oneSlow), requests: 2 });
		hangs = 2;
		const twoSlow = [false, false, true, true];
		expect(await during("T1:G2")).toEqual({ heard: Array(3).fill(twoSlow), requests: 3 });
		hangs = 1e9;
		const none = [false, false, false, false];
		expect(await during("T1:G3")).toEqual({ heard: Array(3).fill(none), requests: 3 });
	});

	it("costs an event three waits for a channel's members, however many of their pages do not come in time", async () => {
		const times = new Map<string, number>();
		const { app, asked } = slackThatHangs((path) => {
			times.set(path, (times.get(path) ?? 0) + 1);
			return times.get(path)! <= 2;
		});
		const event = new Map();
		const heard: boolean[] = [];
		for (const account of ["a", "b", "c", "d", "e", "f"])
			heard.push(await app.isMember(account, "T1:C-ALL", account === "f" ? "U1" : "U9", event));
		expect(heard).toEqual([false, false, false, false, false, true]);
		const members = "conversations.members?channel=C-ALL&limit=1000";
		expect(asked).toEqual([`a ${members}`, `b ${members}`, `c ${members}`, `c ${members}&cursor=page2`]);
	});

	const members = (pages: Record<string, string[]>, last: Promise<unknown>, slow = 1) => {
		shortWaits({ 5_000: 5_000, 15_000: 100 });
		let asked = 0;
		vi.stubGlobal("fetch", async (input: string, init: { signal: AbortSignal }) => {
			asked++;
			const page = new URL(input).searchParams.get("cursor") ?? "1";
			if (page === "2" && slow-- > 0) await slowly(init.signal);
			if (page === "2") await last;
			return Response.json({
				ok: true,
				members: pages[page],
				response_metadata: { next_cursor: page === "1" ? "2" : "" },
			});
		});
		onTestFinished(() => void vi.unstubAllGlobals());
		const app = slack({ sessionSecret: "s", appOrigin: "https://bots.example", token: async () => "xoxb" });
		const event = new Map();
		return {
			asked: () => asked,
			event,
			isMember: (account: number, learned = event) => app.isMember(String(account), "T1:G1", `U${account}`, learned),
		};
	};

	it("hears a post in the accounts whose people it has just read, though an earlier post ran out of time", async () => {
		const answer = Promise.withResolvers<void>();
		const { isMember, asked } = members({ 1: ["U0"], 2: ["U1", "U2", "U3"] }, answer.promise);
		const later = new Map();
		const first = isMember(1);
		await vi.waitFor(() => expect(asked()).toBe(2), { interval: 1 });
		await new Promise((resolve) => setTimeout(resolve, 5));
		const joins = isMember(1, later);
		expect(await Promise.all([first, joins])).toEqual([false, false]);
		expect([await isMember(2), await isMember(3)]).toEqual([false, false]);
		answer.resolve();
		expect([await isMember(2, later), await isMember(3, later)]).toEqual([true, true]);
		expect(asked()).toBe(3);
		expect(await isMember(3, new Map())).toBe(true);
	});

	it("hears a post that has read everybody, though one that came after it ran out of time meanwhile", async () => {
		const answer = Promise.withResolvers<void>();
		const { isMember, asked } = members({ 1: ["U0"], 2: ["U1", "U2", "U3", "U4"] }, answer.promise, 2);
		const [post, late] = [new Map(), new Map()];
		const first = isMember(1);
		await vi.waitFor(() => expect(asked()).toBe(2), { interval: 1 });
		await new Promise((resolve) => setTimeout(resolve, 5));
		const joins = isMember(1, post);
		await new Promise((resolve) => setTimeout(resolve, 20));
		const after = isMember(2, late);
		expect(await Promise.all([first, joins])).toEqual([false, false]);
		const reads = isMember(3, post);
		expect([await after, await isMember(3, late), await isMember(4, late)]).toEqual([false, false, false]);
		answer.resolve();
		expect([await reads, await isMember(4, post)]).toEqual([true, true]);
	});

	it("keeps a full answer when another account of the same person began to ask meanwhile and ran out of time", async () => {
		shortWaits({ 5_000: 5_000, 15_000: 100 });
		const app = answering(async (_path, token, signal) => {
			await slowly(signal, token === "xoxb-a" ? 20 : undefined);
			return Response.json({ ok: true, members: ["U1"] });
		});
		const heard = (account: string) => app.isMember(account, "T1:G1", "U1", new Map());
		expect(await Promise.all([heard("a"), heard("b")])).toEqual([true, true]);
		expect(await heard("c")).toBe(true);
	});

	it("does not take a person it knows for gone because a page ran out of time", async () => {
		const { isMember } = members({ 1: ["U2"], 2: ["U1"] }, Promise.resolve());
		expect(await isMember(2, new Map())).toBe(true);
		expect([await isMember(1), await isMember(2), await isMember(3)]).toEqual([false, true, false]);
	});

	it("is asked by an event that has not asked yet, beside one that got no answer", async () => {
		let dead = true;
		const { app } = slackThatHangs(
			() => dead,
			() => 20,
		);
		const event = new Map();
		for (const account of ["a", "b", "c"]) expect(await app.isPublic(account, "T1:C1", event)).toBe(false);
		dead = false;
		expect(await Promise.all([app.isPublic("b", "T1:C1", event), app.isPublic("b", "T1:C1", new Map())])).toEqual([
			false,
			true,
		]);
	});

	it("gives a channel's members once for an event, whoever each account looks for", async () => {
		shortWaits({ 5_000: 200, 15_000: 150 });
		let pages = 0;
		let endless = false;
		const app = answering(async (_path, _token, signal) => {
			await slowly(signal, endless ? 40 : 1);
			const last = ++pages === 3 && !endless;
			return Response.json({
				ok: true,
				members: [`U${pages}`],
				response_metadata: { next_cursor: last ? "" : `page${pages + 1}` },
			});
		});
		const heard = async (chat: string, event = new Map()) => {
			const members: boolean[] = [];
			for (const user of ["U3", "U1", "U9", "U2"]) members.push(await app.isMember(`for-${user}`, chat, user, event));
			return members;
		};
		expect(await heard("T1:C1")).toEqual([true, true, false, true]);
		expect(pages).toBe(3);
		endless = true;
		pages = 10;
		expect(await heard("T1:C2")).toEqual([false, false, false, false]);
		const read = pages;
		expect(await heard("T1:C2")).toEqual([false, false, false, false]);
		expect(pages).toBe(read);
	});

	it("still says who can read a channel while it does not give a person's name in time", async () => {
		const { app } = slackThatHangs((path) => path.startsWith("users.info"));
		for (const event of [new Map(), new Map()]) {
			expect(await app.userName("a", "T1", "U7", event)).toBeUndefined();
			expect(await app.isPublic("b", "T1:C1", event)).toBe(true);
			expect(await app.isMember("b", "T1:C2", "U1", event)).toBe(true);
			expect(await app.channelName("b", "T1:C3", event)).toBe("deploys");
		}
	});

	it("still says who is in a channel while one page of a large channel's members does not come in time", async () => {
		const { app } = slackThatHangs((path) => path.includes("cursor"));
		const event = new Map();
		expect(await app.isMember("a", "T1:C-ALL", "U9", event)).toBe(false);
		expect(await app.isMember("b", "T1:C-ALL", "U1", event)).toBe(true);
		expect(await app.isMember("b", "T1:C2", "U1", event)).toBe(true);
		expect(await app.isPublic("b", "T1:C1", event)).toBe(true);
	});

	it("keeps an answer from when it was asked, and never in place of one that was asked later", async () => {
		const start = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(start);
		const early = Promise.withResolvers<Response>();
		const said = (isPrivate: boolean) => Response.json({ ok: true, channel: { is_private: isPrivate } });
		const ask = vi.fn(async (_path: string, token: string) => (token === "xoxb-early" ? early.promise : said(true)));
		const app = answering(ask);
		const late = app.isPublic("early", "T1:C1");
		await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
		clock.mockReturnValue(start + 2_000);
		expect(await app.isPublic("b", "T1:C1")).toBe(false);
		clock.mockReturnValue(start + 4_900);
		early.resolve(said(false));
		expect(await late).toBe(false);
		expect(await app.isPublic("b", "T1:C1")).toBe(false);

		const slow = Promise.withResolvers<Response>();
		const answers = [slow.promise, said(true)];
		const next = vi.fn(async () => answers.shift()!);
		const other = answering(next);
		const first = other.isPublic("a", "T1:C1");
		await vi.waitFor(() => expect(next).toHaveBeenCalledTimes(1));
		clock.mockReturnValue(start + 9_800);
		slow.resolve(said(false));
		expect(await first).toBe(true);
		clock.mockReturnValue(start + 4_900 + SLACK_BRIEF_TTL_MS);
		expect(await other.isPublic("a", "T1:C1")).toBe(false);
	});

	it("gives a channel's name and kind from one answer", async () => {
		const answer = vi.fn(async () => Response.json({ ok: true, channel: { name: "deploys", is_private: false } }));
		const app = answering(answer);
		expect([await app.isPublic("a", "T1:C1"), await app.channelName("b", "T1:C1")]).toEqual([true, "deploys"]);
		expect([await app.channelName("a", "T1:C2"), await app.isPublic("b", "T1:C2")]).toEqual(["deploys", true]);
		expect(answer).toHaveBeenCalledTimes(2);
	});

	it("tells its caller, is not kept, and leaves no unhandled rejection", async () => {
		const unhandled = vi.fn();
		process.on("unhandledRejection", unhandled);
		onTestFinished(() => void process.off("unhandledRejection", unhandled));
		const token = vi.fn(() => Promise.reject(new Error("the database did not answer")));
		const app = slack({ sessionSecret: "s", appOrigin: "https://bots.example", token });
		for (let time = 0; time < 2; time++)
			await expect(app.isPublic("a", "T1:C1")).rejects.toThrow("the database did not answer");
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(token).toHaveBeenCalledTimes(2);
		expect(unhandled).not.toHaveBeenCalled();
	});
});

describe("who can read a Slack channel", () => {
	it("counts a channel as public only when Slack says so, and keeps a no and the kind for a minute", async () => {
		const channel: { is_private?: boolean } = {};
		let members = ["U-ELSE"];
		const asked: string[] = [];
		const answer = (async (input: string) => {
			const { pathname } = new URL(input);
			asked.push(pathname.split("/").at(-1)!);
			return Response.json(pathname.endsWith("info") ? { ok: true, channel } : { ok: true, members });
		}) as typeof fetch;
		vi.stubGlobal("fetch", answer);
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		onTestFinished(() => {
			vi.unstubAllGlobals();
			clock.mockRestore();
		});
		const app = slack({ sessionSecret: "s", appOrigin: "https://bots.example", token: async () => "xoxb" });
		expect(await app.isPublic("a", "T1:C1")).toBe(false);
		channel.is_private = false;
		expect([await app.isPublic("a", "T1:C1"), await app.isPublic("b", "T1:C1")]).toEqual([true, true]);
		expect(asked).toHaveLength(2);
		const isMember = () => app.isMember("a", "T1:C1", "U-IN");
		expect([await isMember(), await isMember()]).toEqual([false, false]);
		channel.is_private = true;
		members = ["U-IN"];
		expect([await app.isPublic("a", "T1:C1"), await isMember()]).toEqual([true, false]);
		clock.mockReturnValue(now + SLACK_BRIEF_TTL_MS);
		expect([await app.isPublic("a", "T1:C1"), await isMember()]).toEqual([false, true]);
		members = [];
		clock.mockReturnValue(now + SLACK_BRIEF_TTL_MS + SLACK_NAME_TTL_MS - 1);
		expect(await isMember()).toBe(true);
		expect(asked.filter((path) => path === "conversations.members")).toHaveLength(2);
	});
});

describe("files people send on Slack", () => {
	it("keeps a file, and never the sign-in page Slack sends in its place, saying how to fix it", async () => {
		const signIn = createServer((_request, response) =>
			response
				.writeHead(200, { "content-type": "text/html; charset=utf-8" })
				.end("<!DOCTYPE html><title>Slack</title>"),
		);
		server = createServer((request, response) => {
			if (request.url!.startsWith("/api/locked/"))
				return response.writeHead(302, { location: `${addressOf(signIn)}/?redir=x` }).end();
			const page = request.url === "/api/own.html" || request.url === "/api/canvas";
			response.writeHead(200, { "content-type": page ? "text/html" : "image/png" }).end(page ? "<h1>Mine</h1>" : "PNG");
		});
		for (const one of [signIn, server]) await new Promise<void>((resolve) => one.listen(0, "127.0.0.1", resolve));
		onTestFinished(() => void signIn.close());
		const apiUrl = `${addressOf(server)}/api`;
		const app = slack({ sessionSecret: "s", appOrigin: "https://bots.example", apiUrl, token: async () => "xoxb" });
		const load = (path: string) => () => app.download("a", "T1", `${apiUrl}/${path}`);
		expect(new TextDecoder().decode(await load("open/plan.png")())).toBe("PNG");
		for (const mine of ["own.html", "canvas"])
			expect(new TextDecoder().decode(await load(mine)())).toBe("<h1>Mine</h1>");
		const { heard, kept } = await receiveChannelFiles({} as ChannelFilesConfig, { accountId: "a", botId: "b" }, [
			{ name: "plan.png", mime: "image/png", load: load("locked/plan.png") },
			{ name: "report.html", mime: "text/html", load: load("locked/report.html") },
		]);
		expect(kept).toEqual([]);
		expect(heard).toEqual([
			expect.stringMatching(
				/^\(plan\.png could not be fetched\. Slack sent its sign-in page[^]*choose Reinstall under Slack/,
			),
			expect.stringMatching(/^\(report\.html could not be fetched\. Slack sent its sign-in page/),
		]);
	});

	it("asks Slack about a file from a channel shared with another workspace, and names one it cannot have", async () => {
		const known: Record<string, object> = {
			F1: { name: "plan.png", mimetype: "image/png", size: 3, url_private_download: "/files/plan.png" },
			F2: { name: "memo.webm", mimetype: "audio/webm", subtype: "slack_audio", url_private_download: "/files/memo" },
			F3: { name: "film.mov", size: 30 * 1024 * 1024, url_private_download: "/files/film.mov" },
			F4: { name: "sheet", mimetype: "application/vnd.slack-remote" },
		};
		const asked: string[] = [];
		server = createServer((request, response) => {
			const url = new URL(request.url!, addressOf(server!));
			asked.push(`${request.headers.authorization} ${url.pathname}${url.search}`);
			if (url.pathname.startsWith("/files/"))
				return response.writeHead(200, { "content-type": "image/png" }).end("PNG");
			const file = known[url.searchParams.get("file")!] as { url_private_download?: string } | undefined;
			const at = file?.url_private_download;
			response
				.writeHead(200, { "content-type": "application/json" })
				.end(
					JSON.stringify(
						file
							? { ok: true, file: { ...file, ...(at ? { url_private_download: addressOf(server!) + at } : {}) } }
							: { ok: false, error: "file_not_found" },
					),
				);
		});
		await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
		const app = slack({
			sessionSecret: "s",
			appOrigin: "https://bots.example",
			apiUrl: addressOf(server),
			token: async (account, team) => `${account}-${team}`,
		});
		const stub = (id: string) => ({ id, mode: "file_access", file_access: "check_file_info" });
		const event = { type: "message", channel_type: "channel", channel: "C1", user: "U1", ts: "1.2", text: "look" };
		const [message] = slackChannelMessages(
			JSON.stringify({
				type: "event_callback",
				team_id: "T1",
				event: { ...event, files: ["F1", "F2", "F3", "F4", "F5"].map(stub) },
			}),
			app,
		);
		const files = message?.attachments ?? [];
		expect(files).toHaveLength(5);
		const [plan, memo] = await Promise.all(files.slice(0, 2).map((file) => file.find!("a")));
		expect(plan).toMatchObject({ name: "plan.png", mime: "image/png", size: 3 });
		expect(memo).toMatchObject({ name: "memo.webm", mime: "audio/webm", voice: true });
		expect(new TextDecoder().decode(await plan!.load("a"))).toBe("PNG");
		expect(asked).toContain("Bearer a-T1 /files.info?file=F1");
		expect(asked.at(-1)).toBe("Bearer a-T1 /files/plan.png");
		const missed = await receiveChannelFiles({} as ChannelFilesConfig, { accountId: "a", botId: "b" }, files.slice(2));
		expect(missed).toEqual({
			kept: [],
			heard: [
				"(film.mov was not kept: files go up to 20 MB.)",
				"(sheet could not be fetched from the chat app.)",
				"(File could not be fetched from the chat app.)",
			],
		});
	});

	it("asks for what files and private channels need, and the app's manifest allows it", () => {
		const manifest = readFileSync(new URL("../../../infra/slack-app.yml", import.meta.url), "utf8");
		const allowed = [...manifest.matchAll(/^ {6}- ([a-z_.]+:[a-z_.]+)\r?$/gm)].map((match) => match[1]).sort();
		expect(SCOPES.split(",").sort()).toEqual(allowed);
		expect(manifest).toMatch(/- message\.groups/);
	});
});
