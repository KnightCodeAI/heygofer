import {
	ApiError,
	type ClientFrame,
	createFakeBackend,
	defaultSeed,
	encodeFrame,
	type Entry,
	type WebSocketLike,
} from "@heygofer/protocol";
import { describe, expect, it, vi } from "vitest";
import { ChatDesks } from "../src/client/drafts.ts";
import { ThreadSocket } from "../src/client/socket.ts";
import { SEND_WITHIN_MS, UnsentMessages } from "../src/client/unsent.ts";

function memory(): Storage {
	const values: Record<string, string> = {};
	const methods = {
		getItem: (key: string) => values[key] ?? null,
		setItem: (key: string, value: string) => void (values[key] = value),
		removeItem: (key: string) => void delete values[key],
	};
	for (const [name, value] of Object.entries(methods)) Object.defineProperty(values, name, { value });
	return values as unknown as Storage;
}

function page(storage: Storage, deaf: boolean | "refuses" = false, ticket = async () => "ticket", accountId?: string) {
	const fake = createFakeBackend();
	const sent: ClientFrame[] = [];
	const types: string[] = [];
	const connect = (): WebSocketLike => {
		const socket = fake.connect();
		const send = socket.send.bind(socket);
		socket.send = (data) => {
			const frame = JSON.parse(data) as ClientFrame;
			types.push(frame.type);
			if (frame.type === "submit") sent.push(frame);
			if (frame.type !== "submit" || !deaf) send(encodeFrame(frame));
			else if (deaf === "refuses") send(JSON.stringify({ ...frame, text: undefined }));
		};
		return socket;
	};
	const socket = new ThreadSocket(connect, ticket, new UnsentMessages(storage), accountId);
	const desks = new ChatDesks();
	socket.onKept((message, delivered) => void desks.restore(message, delivered).catch(() => undefined));
	socket.watch({ botId: "inbox" }, () => undefined);
	return { fake, socket, desks, sent, types };
}

const settle = async ({ fake }: ReturnType<typeof page>) => {
	for (let turn = 0; turn < 5; turn++) {
		await fake.clock.runAll();
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
};

describe("messages that were not delivered", () => {
	it("go out under the same id from the next page, once", async () => {
		const storage = memory();
		const killed = page(storage, true);
		await settle(killed);
		const { id } = killed.socket.submit({ botId: "inbox" }, "sent in a tunnel", { quote: "that one" });
		await settle(killed);

		const next = page(storage);
		await settle(next);
		expect(next.sent).toMatchObject([{ requestId: id, text: "sent in a tunnel", quote: "that one" }]);
		expect(next.desks.read("bot:inbox").pending).toMatchObject([{ id, text: "sent in a tunnel", stored: true }]);

		const later = page(storage);
		await settle(later);
		expect(later.sent).toEqual([]);
	});

	it("go out before what was written since the next page opened", async () => {
		const storage = memory();
		const killed = page(storage, true);
		await settle(killed);
		killed.socket.submit({ botId: "inbox" }, "Book the 9:00 train");

		const next = page(storage);
		const { delivered } = next.socket.submit({ botId: "inbox" }, "No, book the 11:00");
		await settle(next);
		await delivered;
		expect(next.sent).toMatchObject([{ text: "Book the 9:00 train" }, { text: "No, book the 11:00" }]);
		expect(Object.keys(storage)).toEqual([]);
	});

	it("go out from another open page, before what is written there and when it connects again", async () => {
		const storage = memory();
		const closed = page(storage, true);
		const open = page(storage);
		await settle(closed);
		await settle(open);
		closed.socket.submit({ botId: "inbox" }, "Book the 9:00 train");
		await settle(closed);
		closed.socket.close();
		open.socket.submit({ botId: "inbox" }, "No, book the 11:00");
		await settle(open);
		expect(open.sent).toMatchObject([{ text: "Book the 9:00 train" }, { text: "No, book the 11:00" }]);

		const gone = page(storage, true);
		await settle(gone);
		gone.socket.submit({ botId: "inbox" }, "And a window seat");
		gone.socket.close();
		open.socket.close();
		open.socket.reopen();
		await settle(open);
		expect(open.sent.slice(2)).toMatchObject([{ text: "And a window seat" }]);
		expect(Object.keys(storage)).toEqual([]);
	});

	it("go out in the order they were written, also when two pages wrote them without a connection", async () => {
		const storage = memory();
		const open = page(storage, true);
		const closed = page(storage, true);
		await settle(open);
		await settle(closed);
		open.socket.submit({ botId: "inbox" }, "one");
		await settle(open);
		closed.socket.submit({ botId: "inbox" }, "two");
		await settle(closed);
		closed.socket.close();
		open.socket.submit({ botId: "inbox" }, "three");
		open.sent.length = 0;
		open.socket.close();
		open.socket.reopen();
		await settle(open);
		expect(open.sent).toMatchObject([{ text: "one" }, { text: "two" }, { text: "three" }]);
	});

	it("are kept from the start by a page that knows its account and never connected", async () => {
		const storage = memory();
		const { account } = defaultSeed();
		const offline = page(storage, true, () => new Promise(() => undefined), account.id);
		offline.socket.submit({ botId: "inbox" }, "sent before the first connection");
		await settle(offline);

		const next = page(storage, false, undefined, account.id);
		await settle(next);
		expect(next.sent).toMatchObject([{ text: "sent before the first connection" }]);
	});

	it("are kept also by a page that could not load its account, for the account that is signed in next", async () => {
		const storage = memory();
		const unknown = page(storage, true, () => new Promise(() => undefined));
		unknown.socket.submit({ botId: "inbox" }, "Book the 9:00 train");
		await settle(unknown);

		const next = page(storage, false, undefined, defaultSeed().account.id);
		next.socket.submit({ botId: "inbox" }, "And a window seat");
		await settle(next);
		expect(next.sent).toMatchObject([{ text: "Book the 9:00 train" }, { text: "And a window seat" }]);
		expect(Object.keys(storage)).toEqual([]);

		unknown.socket.submit({ botId: "inbox" }, "my card is 4242");
		expect(Object.keys(storage)).toHaveLength(1);
		new UnsentMessages(storage).forget();
		expect(Object.keys(storage)).toEqual([]);
	});

	it("go out before what a page that is already connected sends next, also without an account", async () => {
		const storage = memory();
		const open = page(storage, false, undefined, defaultSeed().account.id);
		await settle(open);
		const unknown = page(storage, true, () => new Promise(() => undefined));
		unknown.socket.submit({ botId: "inbox" }, "Book the 9:00 train");
		await settle(unknown);
		open.socket.submit({ botId: "inbox" }, "No, book the 11:00");
		await settle(open);
		expect(open.sent).toMatchObject([{ text: "Book the 9:00 train" }, { text: "No, book the 11:00" }]);
		expect(Object.keys(storage)).toEqual([]);
	});

	it("stay kept when the device has no room to move them to the account", () => {
		let full = false;
		const refuse = () => {
			throw new Error("the quota is used up");
		};
		const storage = new Proxy(memory(), {
			get: (kept, name) => (full && name === "setItem" ? refuse : Reflect.get(kept, name)),
		});
		const messages = new UnsentMessages(storage);
		messages.add("", { type: "submit", botId: "inbox", text: "Pay", requestId: "r1" }, 1);
		full = true;
		messages.claim("me");
		full = false;
		expect(messages.list("")).toHaveLength(1);
		messages.claim("me");
		expect([messages.list("").length, messages.list("me").length]).toEqual([0, 1]);
	});

	it("come back into the box of a page that stayed open for more than a day", async () => {
		const storage = memory();
		const open = page(storage, true);
		await settle(open);
		const clock = vi.spyOn(Date, "now");
		try {
			const sent = open.socket.submit({ botId: "inbox" }, "from Friday").delivered.catch((error: unknown) => error);
			clock.mockReturnValue(Date.now() + SEND_WITHIN_MS + 1);
			open.socket.close();
			open.socket.reopen();
			expect(await sent).toMatchObject({ code: "late" });
		} finally {
			clock.mockRestore();
		}
		expect(open.desks.read("bot:inbox").draft.text).toBe("from Friday");
		const before = open.sent.length;
		await settle(open);
		expect(open.sent).toHaveLength(before);
		expect(Object.keys(storage)).toEqual([]);
	});

	it("come back into the box once: after Clear chat too, and not when a Stop already gave them back", async () => {
		const { desks } = page(memory());
		const box = () => desks.read("bot:inbox").draft.text;
		const late = (requestId: string, text: string) =>
			desks.restore({ frame: { type: "submit", botId: "inbox", text, requestId }, at: 0 }, undefined);
		desks.sent("r1", "bot:inbox", { text: "before the clear", files: [] });
		desks.forgetPending("bot:inbox");
		await late("r1", "before the clear");
		expect(box()).toBe("before the clear");

		desks.draft("bot:inbox", () => ({ text: "" }));
		desks.sent("r2", "bot:inbox", { text: "stopped", files: [] });
		desks.hear([{ kind: "event", id: "e1", text: "Stopped", createdAt: 1, unread: ["r2"] }] as Entry[]);
		await late("r2", "stopped");
		expect(box()).toBe("stopped");
	});

	it("are sent as ever in a browser that refuses site data", () => {
		const own = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
		const get = () => {
			throw new DOMException("denied", "SecurityError");
		};
		Object.defineProperty(globalThis, "localStorage", { configurable: true, get });
		try {
			expect(new UnsentMessages().list("me")).toEqual([]);
		} finally {
			if (own) Object.defineProperty(globalThis, "localStorage", own);
			else Reflect.deleteProperty(globalThis, "localStorage");
		}
	});

	it("leave the box again when the chat shows that they had arrived, whatever page finds out", async () => {
		const storage = memory();
		const open = page(storage);
		await settle(open);
		const arrived = (id: string) => [{ kind: "message", role: "user", id: "m9", sentAs: id, text: "Pay" }] as Entry[];
		const late = new ApiError(400, "late", "");
		const draft = { text: "Pay", files: [] };
		const { desks } = open;
		const box = () => desks.read("bot:inbox").draft.text;

		const from = (requestId: string) => ({ type: "submit" as const, botId: "inbox", text: "Pay", requestId });
		desks.sent("r1", "bot:inbox", draft);
		await desks.restore({ frame: from("r1"), at: 0 }, undefined);
		expect(desks.refused("r1", late)).toBe("not sent");
		expect(box()).toBe("Pay");
		desks.hear(arrived("r1"));
		expect(box()).toBe("");

		desks.sent("r2", "bot:inbox", draft);
		desks.hear(arrived("r2"));
		await desks.restore({ frame: from("r2"), at: 0 }, undefined);
		expect(desks.refused("r2", late)).toBe("arrived");
		expect(box()).toBe("");

		await desks.restore({ frame: from("r3"), at: 0 }, undefined);
		expect(box()).toBe("Pay");
		desks.draft("bot:inbox", () => ({ text: "Pay twice" }));
		desks.hear(arrived("r3"));
		expect(box()).toBe("Pay twice");
	});

	it("are kept again when the same account signs in again in the same page", async () => {
		const storage = memory();
		let signedIn = true;
		const open = page(storage, true, () =>
			signedIn ? Promise.resolve("ticket") : Promise.reject(new ApiError(401, "unauthorized", "signed out")),
		);
		await settle(open);
		open.socket.submit({ botId: "inbox" }, "waiting");
		signedIn = false;
		open.socket.close();
		open.socket.reopen();
		await settle(open);
		expect(Object.keys(storage)).toEqual([]);
		signedIn = true;
		open.socket.resume();
		await settle(open);
		expect(Object.keys(storage)).toHaveLength(1);
	});

	it("are given back when the server answers for another account than the page's", async () => {
		const storage = memory();
		const old = page(storage, false, undefined, "someone-else");
		const sent = old.socket.submit({ botId: "inbox" }, "for the other account").delivered;
		await Promise.all([expect(sent).rejects.toMatchObject({ code: "other_account" }), settle(old)]);
		expect(old.sent).toEqual([]);
		expect(Object.keys(storage)).toEqual([]);
	});

	it("are put back in the message box, not sent, when they are more than a day old", async () => {
		const storage = memory();
		const killed = page(storage, true);
		await settle(killed);
		killed.socket.submit({ botId: "inbox" }, "from yesterday");
		const [key] = Object.keys(storage);
		const kept = JSON.parse(storage.getItem(key!)!) as { at: number }[];
		kept[0]!.at -= SEND_WITHIN_MS + 1;
		storage.setItem(key!, JSON.stringify(kept));

		const next = page(storage);
		await settle(next);
		expect(next.sent).toEqual([]);
		expect(next.desks.read("bot:inbox").draft.text).toBe("from yesterday");
		expect(Object.keys(storage)).toEqual([]);
	});

	it("come back with what was sent beside the text: the reply, the quote and the names of the files", async () => {
		const storage = memory();
		const killed = page(storage, true);
		await settle(killed);
		const replyTo = { id: "m1", text: "Which one?" };
		killed.socket.submit(
			{ botId: "inbox" },
			"",
			{ attachments: ["file_1"], replyTo: "m1", quote: "that one", quoteOf: "m1" },
			{ files: ["report.pdf"], replyTo },
		);
		const [key] = Object.keys(storage);
		const kept = JSON.parse(storage.getItem(key!)!) as { at: number }[];
		kept[0]!.at -= SEND_WITHIN_MS + 1;
		storage.setItem(key!, JSON.stringify(kept));
		const next = page(storage);
		await settle(next);
		expect(next.desks.read("bot:inbox").draft).toMatchObject({
			files: [],
			missing: ["report.pdf"],
			replyTo,
			quote: { id: "m1", text: "that one" },
		});
	});

	it("come back from the setup card as a setup answer, and not when it had arrived", async () => {
		const storage = memory();
		const killed = page(storage, true);
		await settle(killed);
		const { id } = killed.socket.submit({ botId: "inbox" }, "Sort my mail", { setup: true });
		const [key] = Object.keys(storage);
		const kept = JSON.parse(storage.getItem(key!)!) as { at: number }[];
		kept[0]!.at -= SEND_WITHIN_MS + 1;
		storage.setItem(key!, JSON.stringify(kept));
		const next = page(storage);
		await settle(next);
		expect(next.desks.read("bot:inbox").draft).toMatchObject({ text: "Sort my mail", setup: true });
		next.desks.hear([{ kind: "message", role: "user", id: "m9", sentAs: id, text: "Sort my mail" }] as Entry[]);
		expect(next.desks.read("bot:inbox").draft).toMatchObject({ text: "", setup: false });
	});

	it("are told of once when several come back into the box, and not when none does", async () => {
		const storage = memory();
		const open = page(storage);
		const told: string[] = [];
		open.socket.onError((code) => told.push(code));
		await settle(open);
		const killed = page(storage, true);
		await settle(killed);
		killed.socket.submit({ botId: "inbox" }, "one");
		killed.socket.submit({ botId: "inbox" }, "two");
		const [key] = Object.keys(storage);
		const kept = JSON.parse(storage.getItem(key!)!) as { at: number }[];
		storage.setItem(key!, JSON.stringify(kept.map((one) => ({ ...one, at: one.at - SEND_WITHIN_MS - 1 }))));
		open.socket.submit({ botId: "inbox" }, "three");
		expect(told).toEqual(["late"]);
		open.socket.submit({ botId: "inbox" }, "four");
		await settle(open);
		expect(told).toEqual(["late"]);
	});

	it("are not sent by another page once the bot took no message, and wait in one box", async () => {
		const storage = memory();
		const writer = page(storage, true);
		await settle(writer);
		const own = writer.socket.submit({ botId: "inbox" }, "Pay the invoice").delivered.catch((error: unknown) => error);
		const other = page(storage, true);
		await settle(other);
		expect(other.sent).toMatchObject([{ text: "Pay the invoice" }]);

		const refused = page(storage, "refuses");
		await settle(refused);
		const box = ({ desks }: typeof writer) => desks.read("bot:inbox").draft.text;
		expect(box(refused)).toBe("Pay the invoice");
		for (const one of [other, writer]) {
			one.sent.length = 0;
			one.socket.close();
			one.socket.reopen();
			await settle(one);
			expect(one.sent).toEqual([]);
			expect(one.desks.read("bot:inbox").pending ?? []).toEqual([]);
			expect(box(one)).toBe("");
		}
		expect(await own).toMatchObject({ message: expect.stringMatching(/^Your message was not accepted/) });
		const later = page(storage);
		await settle(later);
		expect([later.sent, box(later)]).toEqual([[], ""]);
		expect(new UnsentMessages(storage).list(defaultSeed().account.id)).toEqual([]);
	});

	it.each(["stop", "retry"] as const)("go out after a %s pressed before they were written", async (press) => {
		const storage = memory();
		const clock = vi.spyOn(Date, "now");
		try {
			const start = Date.now();
			const at = (minute: number) => clock.mockReturnValue(start + minute * 60_000);
			const offline = page(storage, true);
			await settle(offline);
			offline.socket.close();
			at(0);
			if (press === "stop") offline.socket.stop({ botId: "inbox" });
			else offline.socket.retry({ botId: "inbox" }, "e1");
			const closed = page(storage, true);
			await settle(closed);
			closed.socket.close();
			at(1);
			closed.socket.submit({ botId: "inbox" }, "Start the new report");
			at(2);
			offline.types.length = 0;
			offline.socket.reopen();
			await settle(offline);
			expect(offline.types.filter((type) => type === press || type === "submit")).toEqual([press, "submit"]);
		} finally {
			clock.mockRestore();
		}
	});

	it("are forgotten when the session ended elsewhere", async () => {
		const storage = memory();
		const killed = page(storage, true);
		await settle(killed);
		killed.socket.submit({ botId: "inbox" }, "my card is 4242");
		expect(Object.keys(storage)).toHaveLength(1);
		const live = page(storage, true, () => Promise.reject(new ApiError(401, "unauthorized", "signed out")));
		await settle(live);
		expect(live.socket.signedOut).toBe(true);
		expect(Object.keys(storage)).toEqual([]);
	});

	it("are never sent from another account", async () => {
		const storage = memory();
		const killed = page(storage, true);
		await settle(killed);
		killed.socket.submit({ botId: "inbox" }, "mine");
		const [key] = Object.keys(storage);
		storage.setItem("kb.unsent:someone-else", storage.getItem(key!)!);
		storage.removeItem(key!);
		const next = page(storage);
		await settle(next);
		expect(next.sent).toEqual([]);
		new UnsentMessages(storage).forget();
		expect(Object.keys(storage)).toEqual([]);
	});
});
