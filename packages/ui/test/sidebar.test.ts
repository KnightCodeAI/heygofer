import { createApiClient, createFakeBackend } from "@heygofer/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { Sidebar, sidebarBotOrder, withSection } from "../src/shell/Sidebar.tsx";
import { ThreadSocket } from "../src/client/socket.ts";
import { BOTS, BotsStore, StoreContext } from "../src/client/store.ts";

it("shows three catalog logo images beside Connect apps", async () => {
	const fake = createFakeBackend();
	const api = createApiClient(fake.fetch, "https://bots.example");
	const store = new BotsStore(
		api,
		new ThreadSocket(
			() => fake.connect(),
			async () => "ticket",
		),
	);
	store.set(BOTS, () => ({ bots: [], groups: [], sections: [] }));
	store.set("account", () => fake.state.account);
	store.set("billing", () => fake.state.billing);
	store.set("catalog", () => ({
		entries: fake.state.catalog
			.slice(0, 3)
			.map((entry, i) => ({ ...entry, icon: `https://logos.example/app-${i}.svg` })),
	}));
	const html = renderToStaticMarkup(
		createElement(
			StoreContext.Provider,
			{ value: store },
			createElement(Sidebar, {
				route: { name: "connectors" },
				onSearch: () => {},
				showArchived: false,
				onShowArchived: () => {},
			}),
		),
	);
	const button = html.match(/<button[^>]*aria-label="Connect apps"[^>]*>([\s\S]*?)<\/button>/)?.[1];
	expect(button).toBeDefined();
	expect(button?.match(/<img /g)).toHaveLength(3);
	expect(button).toContain('src="https://logos.example/app-0.svg"');
});

it("orders bots as the sidebar shows them, so Alt+Down goes to the next row down", () => {
	const bot = (id: string, at: number, pinned = false) =>
		({ id, name: id, createdAt: 0, lastActivityAt: at, pinned }) as never;
	const bots = [bot("old", 1), bot("new", 9), bot("pinned", 0, true), bot("filed", 5)];
	const sections = [{ id: "s1", name: "Work", itemIds: ["filed"] }];
	expect(sidebarBotOrder(bots, sections, []).map((b: { id: string }) => b.id)).toEqual([
		"pinned",
		"filed",
		"new",
		"old",
	]);
});

it("orders pinned bots as the owner arranged them, any not arranged yet last", () => {
	const bot = (id: string, createdAt: number) => ({ id, name: id, createdAt, pinned: true }) as never;
	const bots = [bot("a", 1), bot("b", 2), bot("c", 3), bot("d", 4)];
	expect(sidebarBotOrder(bots, [], ["c", "gone", "a"]).map((b: { id: string }) => b.id)).toEqual(["c", "a", "b", "d"]);
});

it("saves a new section again without moving out the bots that came into it meanwhile", () => {
	const work = { id: "work", name: "Work", itemIds: ["reviewer", "inbox"] };
	const made = withSection([work], "night", "Night shift", "reviewer");
	expect(made).toEqual([
		{ id: "work", name: "Work", itemIds: ["inbox"] },
		{ id: "night", name: "Night shift", itemIds: ["reviewer"] },
	]);
	const since = [{ id: "night", name: "Night shift", itemIds: ["reviewer", "analyst"] }, made[0]!];
	expect(withSection(since, "night", "Night owls", "reviewer")).toEqual([
		{ id: "night", name: "Night owls", itemIds: ["analyst", "reviewer"] },
		made[0],
	]);
});
