import type { ConversationView, Entry, ServerFrame, WebSocketLike } from "@heygofer/protocol";
import { describe, expect, it } from "vitest";
import {
	holds,
	keptOf,
	onlyShown,
	pageBefore,
	shownOf,
	withFound,
	withPage,
	withReactions,
} from "../src/client/older-messages.ts";
import { ThreadSocket } from "../src/client/socket.ts";

const said = (id: number, text = `said ${id}`): Entry => ({
	kind: "message",
	id: String(id),
	role: id % 2 ? "user" : "assistant",
	text,
	createdAt: id * 1_000,
});
const many = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => said(from + index));
const page = (entries: Entry[], from?: string): ConversationView => ({
	entries,
	running: false,
	hasEarlier: from !== undefined,
	...(from === undefined ? {} : { from }),
});
const ids = (view: ConversationView) => view.entries.map((entry) => entry.id);
const range = (from: number, to: number) => many(from, to).map((entry) => entry.id);

describe("older messages above the live chat", () => {
	it("adds page after page above, until there is nothing before them", () => {
		const live = page(many(41, 60), "41");
		expect(shownOf(live, {}).gaps).toEqual([{ before: "41", page: "41", between: false }]);
		const one = withPage({}, live, "41", page(many(21, 40), "21"));
		expect(ids(shownOf(live, one))).toEqual(range(21, 60));
		expect(shownOf(live, one).gaps).toEqual([{ before: "21", page: "21", between: false }]);
		const all = withPage(one, live, "21", page(many(1, 20)));
		expect(ids(shownOf(live, all))).toEqual(range(1, 60));
		expect(shownOf(live, all)).toMatchObject({ hasEarlier: false });
		expect(shownOf(live, all).gaps).toBeUndefined();
	});

	it("ignores a page that came twice", () => {
		const live = page(many(41, 60), "41");
		const one = withPage({}, live, "41", page(many(21, 40), "21"));
		expect(withPage(one, live, "41", page(many(21, 40), "21"))).toBe(one);
	});

	it("shows a found message with the gap to the chat named, and closes the gap when they meet", () => {
		const live = page(many(81, 100), "81");
		const found = withFound({}, live, page(many(11, 20), "11"));
		expect(ids(shownOf(live, found))).toEqual([...range(11, 20), ...range(81, 100)]);
		expect(shownOf(live, found).gaps).toEqual([
			{ before: "11", page: "11", between: false },
			{ before: "81", page: "81", between: true },
		]);
		const nearer = withPage(found, live, "81", page(many(41, 80), "41"));
		expect(shownOf(live, nearer).gaps?.[1]).toEqual({ before: "41", page: "41", between: true });
		const met = withPage(nearer, live, "41", page(many(5, 40), "5"));
		expect(ids(shownOf(live, met))).toEqual(range(5, 100));
		expect(shownOf(live, met).gaps).toEqual([{ before: "5", page: "5", between: false }]);
		const further = withPage(found, live, "11", page(many(1, 10)));
		expect(ids(shownOf(live, further))).toEqual([...range(1, 20), ...range(81, 100)]);
		expect(shownOf(live, further).gaps).toEqual([{ before: "81", page: "81", between: true }]);
	});

	it("joins a found page that reaches the chat", () => {
		const live = page(many(41, 60), "41");
		const found = withFound({}, live, page(many(30, 45), "30"));
		expect(ids(shownOf(live, found))).toEqual(range(30, 60));
		expect(shownOf(live, found).gaps).toEqual([{ before: "30", page: "30", between: false }]);
	});

	it("puts a card older than the chat's window where its time belongs, in its newest state", () => {
		const card = (state: "pending" | "done") => ({ ...said(15, state), id: "card" });
		const live = page([card("done"), ...many(41, 60)], "41");
		expect(ids(shownOf(live, {}))).toEqual(["card", ...range(41, 60)]);
		const kept = withPage({}, live, "41", page([...many(10, 15), card("pending"), ...many(16, 40)], "10"));
		const shown = shownOf(live, kept);
		expect(ids(shown)).toEqual([...range(10, 15), "card", ...range(16, 60)]);
		expect(shown.entries.find((entry) => entry.id === "card")).toMatchObject({ text: "done" });
	});

	it("keeps what was loaded when the chat's window moves on, and drops it when it no longer fits", () => {
		const live = page(many(41, 60), "41");
		const kept = withPage({}, live, "41", page(many(21, 40), "21"));
		const moved = page(many(51, 70), "51");
		expect(ids(shownOf(moved, keptOf(moved, live, kept)))).toEqual(range(21, 70));
		const jumped = page(many(200, 220), "200");
		expect(ids(shownOf(jumped, keptOf(jumped, live, kept)))).toEqual(range(200, 220));
		expect(keptOf(page([]), live, kept)).toEqual({});
	});

	it("changes the reactions of a loaded message, near the chat or around a found one", () => {
		const live = page(many(81, 100), "81");
		const kept = withPage(withFound({}, live, page(many(11, 20), "11")), live, "81", page(many(61, 80), "61"));
		const thumb = [{ emoji: "+1", count: 1, mine: true }];
		const reacted = ["15", "70"].reduce((all, id) => withReactions(all, id, thumb), kept);
		const shown = shownOf(live, reacted);
		expect(shown.entries.flatMap((entry) => (entry.kind === "message" && entry.reactions ? [entry.id] : []))).toEqual([
			"15",
			"70",
		]);
		expect(shown.gaps).toEqual(shownOf(live, kept).gaps);
	});

	it("goes on over pages with nothing to show, and stops at the first message", async () => {
		const asked: string[] = [];
		const load = async (before: string) => {
			asked.push(before);
			return before === "90" ? page([], "60") : before === "60" ? page([], "30") : page(many(1, 2));
		};
		expect(ids(await pageBefore(load, "90"))).toEqual(range(1, 2));
		expect(asked).toEqual(["90", "60", "30"]);
		const even = (entries: readonly Entry[]) => entries.filter((entry) => Number(entry.id) % 2 === 0);
		const odd = async (before: string) => (before === "90" ? page([said(61)], "61") : page(many(59, 60), "59"));
		expect(await pageBefore(odd, "90", even)).toMatchObject({ from: "59", entries: many(59, 61) });
	});

	it("keeps the button in place when the row under it is not shown", () => {
		const live = page(many(41, 44), "41");
		const even = (entries: readonly Entry[]) => entries.filter((entry) => Number(entry.id) % 2 === 0);
		expect(onlyShown(shownOf(live, {}), even).gaps?.[0]?.before).toBe("42");
		expect(onlyShown(shownOf(live, {}), () => []).gaps?.[0]?.before).toBe("");
	});

	it("knows a routine's message inside its run", () => {
		const run = {
			kind: "routine-run",
			id: "9",
			messages: [{ id: "10", text: "Report", createdAt: 1 }],
		} as unknown as Entry;
		expect([holds([run], "9"), holds([run], "10"), holds([run], "9:10"), holds([run], "11")]).toEqual([
			true,
			true,
			true,
			false,
		]);
	});
});

it("shows nothing of a chat's loaded pages once it is cleared, also after it has grown again", async () => {
	let hear: (event: { data: string }) => void = () => undefined;
	const connection: WebSocketLike = {
		readyState: 1,
		send: () => undefined,
		close: () => undefined,
		removeEventListener: () => undefined,
		addEventListener: ((type: string, listener: (event: { data: string }) => void) => {
			if (type === "message") hear = listener;
			if (type === "open") queueMicrotask(() => listener({ data: "" }));
		}) as WebSocketLike["addEventListener"],
	};
	const socket = new ThreadSocket(
		() => connection,
		async () => "ticket",
	);
	const target = { botId: "b" };
	socket.watch(target, () => undefined);
	await new Promise((resolve) => setTimeout(resolve, 20));
	const send = (frame: ServerFrame) => hear({ data: JSON.stringify(frame) });
	send({ type: "view", botId: "b", version: 1, view: page(many(41, 60), "41") });
	socket.keepPage(target, "41", page(many(21, 40), "21"));
	expect(ids(socket.view(target)!)).toEqual(range(21, 60));
	const replaced = (version: number, view: ConversationView) =>
		send({
			type: "ops",
			botId: "b",
			version,
			ops: [["r", view]],
		} as unknown as ServerFrame);
	replaced(2, page([]));
	expect(ids(socket.view(target)!)).toEqual([]);
	replaced(3, page(many(141, 160), "141"));
	expect(ids(socket.view(target)!)).toEqual(range(141, 160));
	socket.close();
});
