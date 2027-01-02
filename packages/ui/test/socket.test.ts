import {
	ApiError,
	type ClientFrame,
	type ConversationView,
	createFakeBackend,
	type WebSocketLike,
} from "@heygofer/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACK_MS, ThreadSocket } from "../src/client/socket.ts";

const lastText = (view: ConversationView | undefined) => {
	const last = view?.entries.at(-1);
	return last?.kind === "message" ? last.text : undefined;
};

describe("ThreadSocket", () => {
	it("keeps a watched thread's view current through a streamed reply", async () => {
		const fake = createFakeBackend();
		const socket = new ThreadSocket(
			() => fake.connect(),
			async () => "ticket",
		);
		let view: ConversationView | undefined;
		socket.watch({ botId: "inbox" }, (next) => {
			view = next;
		});
		await fake.clock.runAll();
		const before = view?.entries.length ?? 0;
		socket.submit({ botId: "inbox" }, "hello");
		await fake.clock.runAll();
		expect(view?.entries.length).toBe(before + 2);
		expect(lastText(view)).toBe(fake.state.replies.inbox);
		expect(view?.running).toBe(false);
	});

	it("resumes after a dropped connection with no gap and no duplicate text", async () => {
		const fake = createFakeBackend();
		const sockets: WebSocketLike[] = [];
		const socket = new ThreadSocket(
			() => {
				const s = fake.connect();
				sockets.push(s);
				return s;
			},
			async () => "ticket",
		);
		let view: ConversationView | undefined;
		socket.watch({ botId: "inbox" }, (next) => {
			view = next;
		});
		await fake.clock.runAll();
		socket.submit({ botId: "inbox" }, "hello");
		await fake.clock.advance(120);
		sockets[0]!.close();
		await fake.clock.runAll();
		await new Promise((resolve) => setTimeout(resolve, 300));
		await fake.clock.runAll();
		expect(sockets.length).toBe(2);
		expect(lastText(view)).toBe(fake.state.replies.inbox);
	});

	it("says whether a chat's view is the newest: not while the connection is away, nor before the server confirms it", async () => {
		const fake = createFakeBackend();
		const sockets: WebSocketLike[] = [];
		const socket = new ThreadSocket(
			() => {
				sockets.push(fake.connect());
				return sockets.at(-1)!;
			},
			async () => "ticket",
		);
		const chat = { botId: "inbox" };
		const told: boolean[] = [];
		socket.watch(chat, () => told.push(socket.current(chat)));
		expect(socket.current(chat)).toBe(false);
		await fake.clock.runAll();
		expect(socket.current(chat)).toBe(true);
		sockets[0]!.close();
		await fake.clock.runAll();
		expect([socket.view(chat) !== undefined, socket.current(chat), told.at(-1)]).toEqual([true, false, false]);
		await new Promise((resolve) => setTimeout(resolve, 300));
		await fake.clock.runAll();
		expect([sockets.length, socket.current(chat), told.at(-1)]).toEqual([2, true, true]);
		socket.confirmViews();
		expect([socket.current(chat), told.at(-1)]).toEqual([false, false]);
		await fake.clock.runAll();
		expect([socket.current(chat), told.at(-1)]).toEqual([true, true]);
	});

	it("tries again on a new connection when it gets no ticket, and then sends what waited", async () => {
		const fake = createFakeBackend();
		const sockets: WebSocketLike[] = [];
		let refusals = 1;
		const socket = new ThreadSocket(
			() => {
				const opened = fake.connect();
				sockets.push(opened);
				return opened;
			},
			async () => {
				if (refusals-- > 0) throw new Error("refused");
				return "ticket";
			},
		);
		let view: ConversationView | undefined;
		socket.watch({ botId: "inbox" }, (next) => {
			view = next;
		});
		await fake.clock.runAll();
		expect(view).toBeUndefined();
		await vi.waitFor(() => expect(sockets.length).toBe(2));
		await fake.clock.runAll();
		expect(view?.entries.length).toBeGreaterThan(0);
	});

	it("sends a message again on a new connection when the first died without closing", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout"] });
		try {
			const fake = createFakeBackend();
			const sockets: WebSocketLike[] = [];
			let deaf = false;
			const socket = new ThreadSocket(
				() => {
					const opened = fake.connect();
					sockets.push(opened);
					if (sockets.length === 1) {
						const send = opened.send.bind(opened);
						(opened as { send(data: string): void }).send = (data) => {
							if (!deaf) send(data);
						};
					}
					return opened;
				},
				async () => "ticket",
			);
			let view: ConversationView | undefined;
			socket.watch({ botId: "inbox" }, (next) => {
				view = next;
			});
			await fake.clock.runAll();
			const before = view?.entries.length ?? 0;
			deaf = true;
			socket.submit({ botId: "inbox" }, "hello");
			await fake.clock.runAll();
			expect(view?.entries.length).toBe(before);
			await vi.advanceTimersByTimeAsync(ACK_MS + 1_000);
			await fake.clock.runAll();
			expect(sockets.length).toBe(2);
			const sent = (view?.entries ?? []).filter((entry) => entry.kind === "message" && entry.text === "hello");
			expect(sent).toHaveLength(1);
			expect(lastText(view)).toBe(fake.state.replies.inbox);
			await vi.advanceTimersByTimeAsync(ACK_MS * 2);
			expect(sockets.length).toBe(2);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("ThreadSocket without a connection", () => {
	const scripted = (ticket: () => Promise<string>) => {
		const sockets: {
			socket: WebSocketLike;
			sent: ClientFrame[];
			open: boolean;
			say: (frame: object) => void;
			closedLate: () => void;
		}[] = [];
		const socket = new ThreadSocket(() => {
			const listeners = new Map<string, ((event: { data: unknown }) => void)[]>();
			const emit = (type: string, data?: unknown, code?: number) =>
				listeners.get(type)?.forEach((listener) => listener({ data, ...(code ? { code } : {}) }));
			const one = {
				sent: [] as ClientFrame[],
				open: true,
				say: (frame: object) => emit("message", JSON.stringify(frame)),
				closedLate: () => emit("close", undefined, 4401),
				socket: {
					readyState: 1,
					send: (data: string) => void one.sent.push(JSON.parse(data) as ClientFrame),
					close: (code?: number) => {
						if (!one.open) return;
						one.open = false;
						emit("close", undefined, code);
					},
					addEventListener: (type: string, listener: (event: { data: unknown }) => void) =>
						listeners.set(type, [...(listeners.get(type) ?? []), listener]),
				} as unknown as WebSocketLike,
			};
			sockets.push(one);
			return one.socket;
		}, ticket);
		return { socket, sockets, live: () => sockets.filter((one) => one.open) };
	};

	beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
	afterEach(() => void vi.useRealTimers());

	it("stops for good when the session has ended, and tries once more for each message", async () => {
		const { socket, sockets, live } = scripted(() => Promise.reject(new ApiError(401, "unauthorized")));
		const said = vi.fn();
		socket.onSignedOut(said);
		socket.watch({ botId: "inbox" }, () => undefined);
		await vi.advanceTimersByTimeAsync(60_000);
		expect([sockets.length, live().length, said.mock.calls.length]).toEqual([1, 0, 1]);
		socket.submit({ botId: "inbox" }, "hello");
		await vi.advanceTimersByTimeAsync(60_000);
		expect([sockets.length, live().length, said.mock.calls.length]).toEqual([2, 0, 2]);
		expect(socket.unsent).toMatchObject({ message: true, lost: [] });
		socket.stop({ botId: "inbox" });
		await vi.advanceTimersByTimeAsync(1_000);
		expect(socket.unsent).toEqual({ message: true, lost: ["stop"], unsure: false });
	});

	it.each([
		["the tab is used again", (socket: ThreadSocket) => socket.resume()],
		["something is sent", (socket: ThreadSocket) => socket.submit({ botId: "inbox" }, "again")],
		["Stop is pressed", (socket: ThreadSocket) => socket.stop({ botId: "inbox" })],
	])("goes on after a new sign-in once %s, with what was not sent", async (_, act) => {
		let signedIn = false;
		const { socket, live } = scripted(() =>
			signedIn ? Promise.resolve("t") : Promise.reject(new ApiError(401, "unauthorized")),
		);
		socket.watch({ botId: "inbox" }, () => undefined);
		socket.submit({ botId: "inbox" }, "hello");
		await vi.advanceTimersByTimeAsync(60_000);
		signedIn = true;
		act(socket);
		await vi.advanceTimersByTimeAsync(1_000);
		live()[0]!.say({ type: "ready", accountId: "a1" });
		expect(
			live()[0]!
				.sent.map((frame) => frame.type)
				.slice(0, 3),
		).toEqual(["auth", "subscribe", "submit"]);
	});

	it("does not stop a later run with a Stop pressed while signed out", async () => {
		let signedIn = false;
		const { socket, live } = scripted(() =>
			signedIn ? Promise.resolve("t") : Promise.reject(new ApiError(401, "unauthorized")),
		);
		socket.watch({ botId: "inbox" }, () => undefined);
		await vi.advanceTimersByTimeAsync(1_000);
		const said = vi.fn();
		socket.onSignedOut(said);
		socket.stop({ botId: "inbox" });
		await vi.advanceTimersByTimeAsync(1_000);
		expect(said).toHaveBeenCalledOnce();
		expect(socket.unsent).toEqual({ message: false, lost: ["stop"], unsure: false });
		signedIn = true;
		socket.resume();
		await vi.advanceTimersByTimeAsync(1_000);
		live()[0]!.say({ type: "ready", accountId: "a1" });
		expect(live()[0]!.sent.map((frame) => frame.type)).toEqual(["auth", "subscribe"]);
		expect(socket.unsent).toMatchObject({ message: false, lost: [] });
	});

	const ready = { type: "ready", accountId: "a1" };
	const pressed = async (ticket: () => Promise<string>) => {
		const world = scripted(ticket);
		const said: [string, string[]][] = [];
		const words: boolean[] = [];
		world.socket.onError(() => words.push(world.socket.unsent.unsure));
		world.socket.onError((code) => said.push([code, world.socket.unsent.lost]));
		world.socket.onSignedOut(() => said.push(["signed out", world.socket.unsent.lost]));
		world.socket.watch({ botId: "inbox" }, () => undefined);
		await vi.advanceTimersByTimeAsync(1_000);
		world.live()[0]!.say(ready);
		return { ...world, said, words };
	};

	it("says that a Stop on its way may be lost when the server ends the connection's sign-in, once a newer one is used", async () => {
		const { socket, live, said, words } = await pressed(async () => "t");
		socket.stop({ botId: "inbox" });
		live()[0]!.socket.close(4401);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(said).toEqual([]);
		live()[0]!.say(ready);
		expect(said).toEqual([["dropped", ["stop"]]]);
		expect(words).toEqual([true]);
		live()[0]!.socket.close(4401);
		await vi.advanceTimersByTimeAsync(1_000);
		live()[0]!.say(ready);
		expect(said).toHaveLength(1);
		expect(live()[0]!.sent.map((frame) => frame.type)).toEqual(["auth", "subscribe"]);
	});

	it("says once, with the notice of being signed out, that the server dropped a Stop and a Retry", async () => {
		let signedIn = true;
		const { socket, live, said } = await pressed(() =>
			signedIn ? Promise.resolve("t") : Promise.reject(new ApiError(401, "unauthorized")),
		);
		socket.stop({ botId: "inbox" });
		socket.retry({ botId: "inbox" }, "e1");
		signedIn = false;
		live()[0]!.say({ type: "error", code: "dropped_stop", message: "the sign-in ended first" });
		live()[0]!.say({ type: "error", code: "dropped_retry", message: "the sign-in ended first" });
		live()[0]!.socket.close(4401);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(said).toEqual([["signed out", ["stop", "retry"]]]);
		expect(socket.unsent.unsure).toBe(false);
	});

	it.each([
		["dropped_stop", "stop"],
		["dropped_retry", "retry"],
	])(
		"says that what the server dropped did not go through, however long before it was sent: %s",
		async (code, lost) => {
			const now = vi.spyOn(performance, "now").mockReturnValue(1_000);
			try {
				const { socket, live, said, words } = await pressed(async () => "t");
				if (lost === "stop") socket.stop({ botId: "inbox" });
				else socket.retry({ botId: "inbox" }, "e1");
				now.mockReturnValue(1_000 + ACK_MS + 1_000);
				live()[0]!.say({ type: "error", code, message: "the sign-in ended first" });
				live()[0]!.socket.close(4401);
				await vi.advanceTimersByTimeAsync(1_000);
				live()[0]!.say(ready);
				expect(said).toEqual([["dropped", [lost]]]);
				expect(words).toEqual([false]);
				expect(socket.unsent.lost).toEqual([]);
			} finally {
				now.mockRestore();
			}
		},
	);

	it("says nothing of a Stop on the connection in use when an older one closes late", async () => {
		const { socket, sockets, live } = await pressed(async () => "t");
		socket.close();
		socket.reopen();
		await vi.advanceTimersByTimeAsync(1_000);
		live()[0]!.say(ready);
		socket.stop({ botId: "inbox" });
		expect(live()[0]!.sent.at(-1)?.type).toBe("stop");
		sockets[0]!.closedLate();
		expect(socket.unsent.lost).toEqual([]);
	});

	it("says nothing of a Stop when the connection just breaks, or when it was sent long before", async () => {
		const now = vi.spyOn(performance, "now");
		try {
			const { socket, live, said } = await pressed(async () => "t");
			now.mockReturnValue(1_000);
			socket.stop({ botId: "inbox" });
			live()[0]!.socket.close();
			await vi.advanceTimersByTimeAsync(1_000);
			live()[0]!.say(ready);
			socket.stop({ botId: "inbox" });
			now.mockReturnValue(1_000 + ACK_MS);
			live()[0]!.socket.close(4401);
			await vi.advanceTimersByTimeAsync(1_000);
			live()[0]!.say(ready);
			expect(said).toEqual([]);
		} finally {
			now.mockRestore();
		}
	});

	it.each([
		["signed in", () => Promise.resolve("t")],
		["signed out", () => Promise.reject(new ApiError(401, "unauthorized"))],
	])("stays closed when the app closed it, whatever the tab does: %s", async (_, ticket) => {
		const { socket, sockets } = scripted(ticket);
		socket.watch({ botId: "inbox" }, () => undefined);
		await vi.advanceTimersByTimeAsync(1_000);
		socket.close();
		socket.resume();
		await vi.advanceTimersByTimeAsync(30_000);
		expect(sockets).toHaveLength(1);
	});

	it("opens one connection at a time however much is sent while it waits, and then sends it all once", async () => {
		let down = true;
		const { socket, sockets, live } = scripted(() => (down ? Promise.reject(new Error("down")) : Promise.resolve("t")));
		socket.watch({ botId: "inbox" }, () => undefined);
		for (let second = 0; second < 60; second++) {
			if (second < 20) socket.submit({ botId: "inbox" }, `message ${second}`);
			await vi.advanceTimersByTimeAsync(1_000);
		}
		socket.stop({ botId: "inbox" });
		expect(sockets.length).toBeLessThan(20);
		down = false;
		await vi.advanceTimersByTimeAsync(5_000);
		expect(live()).toHaveLength(1);
		live()[0]!.say({ type: "ready", accountId: "a1" });
		expect(live()[0]!.sent.map((frame) => frame.type)).toEqual([
			"auth",
			"subscribe",
			...Array.from({ length: 20 }, () => "submit"),
			"stop",
		]);
	});

	it("gives up on a ticket that never comes, and tries again", async () => {
		const { socket, sockets, live } = scripted(() => new Promise(() => undefined));
		const down = vi.fn();
		socket.onDisconnect(down);
		socket.watch({ botId: "inbox" }, () => undefined);
		await vi.advanceTimersByTimeAsync(ACK_MS + 1_000);
		expect([sockets.length, live().length, down.mock.calls.length]).toEqual([2, 1, 1]);
	});

	it("tells each message apart when the server takes one and refuses another", async () => {
		const { socket, sockets, live } = scripted(() => Promise.resolve("t"));
		socket.watch({ botId: "inbox" }, () => undefined);
		const taken = socket.submit({ botId: "inbox" }, "one");
		const refused = socket.submit({ botId: "inbox" }, "two");
		const gone = socket.answer({ botId: "inbox" }, "card", "yes");
		const results = Promise.allSettled([taken.delivered, refused.delivered, gone]);
		await vi.advanceTimersByTimeAsync(1_000);
		const { say, sent } = live()[0]!;
		say({ type: "ready", accountId: "a1" });
		const answer = sent.find((frame) => frame.type === "answer")!;
		say({ type: "ack", requestId: taken.id });
		say({ type: "error", code: "bad_frame", message: "no", requestId: refused.id });
		say({ type: "error", code: "not_found", message: "no such bot", requestId: answer.requestId });
		expect(await results).toMatchObject([
			{ status: "fulfilled" },
			{ status: "rejected", reason: { message: "Your message was not accepted. It cannot be sent as it is." } },
			{ status: "rejected", reason: { message: "Your answer was not accepted. This chat no longer exists." } },
		]);
		expect(socket.unsent.message).toBe(false);
		await vi.advanceTimersByTimeAsync(ACK_MS * 3);
		expect(sockets).toHaveLength(1);
	});

	it("never signs in on a connection it has closed", async () => {
		let give = (_: string) => undefined as void;
		const { socket, sockets, live } = scripted(() => new Promise((resolve) => (give = resolve)));
		socket.watch({ botId: "inbox" }, () => undefined);
		socket.close();
		give("late");
		await vi.advanceTimersByTimeAsync(30_000);
		expect([sockets.length, live().length, sockets[0]!.sent]).toEqual([1, 0, []]);
	});
});
