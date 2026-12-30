import { describe, expect, it } from "vitest";
import { formatRoute, parseRoute, type Route } from "../src/framework/routes.ts";

describe("routes", () => {
	it("round-trips every screen's path", () => {
		const paths = [
			"/",
			"/bots/reviewer",
			"/bots/reviewer?pane=details",
			"/bots/reviewer/settings",
			"/bots/reviewer/memory",
			"/bots/reviewer/computer",
			"/bots/reviewer/library",
			"/bots/reviewer/routines",
			"/bots/reviewer/routines/new",
			"/bots/reviewer/routines/rt-1",
			"/groups/launch",
			"/groups/new",
			"/groups/launch?pane=closed",
			"/groups/launch?pane=details",
			"/groups/launch?pane=library",
			"/groups/launch?pane=members",
			"/new",
			"/new?tab=templates",
			"/connectors",
			"/connectors/gmail",
			"/skills",
			"/settings/billing",
			"/inbox",
			"/activity",
			"/pages",
			"/pages/weekly",
		];
		for (const path of paths) {
			const [pathname, search = ""] = path.split("?");
			expect(formatRoute(parseRoute(pathname!, search ? `?${search}` : "")), path).toBe(path);
		}
	});

	it("treats an address that cannot be read as not found", () => {
		expect(parseRoute("/bots/%")).toEqual({ name: "not-found", path: "/bots/%" } satisfies Route);
	});

	it("treats unknown paths as not found", () => {
		expect(parseRoute("/nope")).toEqual({ name: "not-found", path: "/nope" } satisfies Route);
		expect(parseRoute("/groups/launch/settings")).toEqual({
			name: "not-found",
			path: "/groups/launch/settings",
		} satisfies Route);
	});
});

describe("the address", () => {
	function fakeBrowser(start: string) {
		const first = new URL(start, "http://local");
		const entries: { path: string; search: string; state: unknown }[] = [
			{ path: first.pathname, search: first.search, state: null },
		];
		let at = 0;
		const write = (state: unknown, url: string, push: boolean) => {
			const next = new URL(url, "http://local");
			if (push) entries.splice(++at, entries.length, { path: next.pathname, search: next.search, state });
			else entries[at] = { path: next.pathname, search: next.search, state };
		};
		const g = globalThis as Record<string, unknown>;
		g.location = {
			get pathname() {
				return entries[at]!.path;
			},
			get search() {
				return entries[at]!.search;
			},
			hash: "",
		};
		g.history = {
			get state() {
				return entries[at]!.state;
			},
			pushState: (state: unknown, _: string, url: string) => write(state, url, true),
			replaceState: (state: unknown, _: string, url: string) => write(state, url, false),
		};
		g.window = { dispatchEvent: () => true, addEventListener: () => undefined, removeEventListener: () => undefined };
		return {
			address: () => `${entries[at]!.path}${entries[at]!.search}`,
			back: () => void at--,
			restore: () => {
				delete g.location;
				delete g.history;
				delete g.window;
			},
		};
	}

	it("shows only the path; the pane, sheets and filters live in the history entry, which back and reload restore", async () => {
		const browser = fakeBrowser("/bots/reviewer?pane=details&entry=e1");
		try {
			const { adoptAddress, currentHref, navigate, setViewParam, viewParam } =
				await import("../src/framework/routes.ts");
			adoptAddress();
			expect(browser.address()).toBe("/bots/reviewer");
			expect(viewParam("pane")).toBe("details");
			expect(viewParam("entry")).toBe("e1");
			navigate("/bots/reviewer/settings?edit=1");
			expect(browser.address()).toBe("/bots/reviewer/settings");
			expect(viewParam("edit")).toBe("1");
			setViewParam("avatar", "1");
			expect(browser.address()).toBe("/bots/reviewer/settings");
			expect(currentHref()).toBe("/bots/reviewer/settings?edit=1&avatar=1");
			browser.back();
			expect(currentHref()).toBe("/bots/reviewer/settings?edit=1");
			browser.back();
			expect(parseRoute(location.pathname, `?${new URLSearchParams({ pane: viewParam("pane") ?? "" })}`)).toEqual({
				name: "bot",
				botId: "reviewer",
				pane: "details",
			});
		} finally {
			browser.restore();
		}
	});
});
