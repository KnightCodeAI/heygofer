import { ApiError, type ClientFrame, createFakeBackend, encodeFrame, type WebSocketLike } from "@heygofer/protocol";
import { describe, expect, it } from "vitest";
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

function page(storage: Storage, deaf = false, ticket = async () => "ticket") {
	const fake = createFakeBackend();
	const sent: ClientFrame[] = [];
	const connect = (): WebSocketLike => {
		const socket = fake.connect();
		const send = socket.send.bind(socket);
		socket.send = (data) => {
			const frame = JSON.parse(data) as ClientFrame;
			if (frame.type === "submit") sent.push(frame);
			if (!deaf || frame.type !== "submit") send(encodeFrame(frame));
		};
		return socket;
	};
	const socket = new ThreadSocket(connect, ticket, new UnsentMessages(storage));
	const desks = new ChatDesks();
	socket.onKept((message, delivered) => void desks.restore(message, delivered));
	socket.watch({ botId: "inbox" }, () => undefined);
	return { fake, socket, desks, sent };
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
			{ attachments: ["file_1"], replyTo: "m1", quote: "that one" },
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
			quote: "that one",
		});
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
