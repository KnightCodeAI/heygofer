import { useEffect, useState, useSyncExternalStore } from "react";

export type PaneView = "details" | "library" | "computer" | "settings" | "memory" | "routines" | "routine-new";

export type GroupPaneView = "details" | "library" | "members";

export type SettingsSection =
	| "account"
	| "providers"
	| "approvals"
	| "preparation"
	| "vault"
	| "channels"
	| "billing"
	| "usage"
	| "computer"
	| "github"
	| "api"
	| "voice";

export type Route =
	| { name: "home" }
	| { name: "bot"; botId: string; pane: PaneView | "closed"; routineId?: string }
	| { name: "group"; groupId: string; pane?: GroupPaneView | "closed" }
	| { name: "new"; tab: "create" | "templates" | "import" }
	| { name: "connectors"; appId?: string }
	| { name: "skills" }
	| { name: "routines" }
	| { name: "settings"; section: SettingsSection }
	| { name: "inbox" }
	| { name: "activity" }
	| { name: "pages" }
	| { name: "page"; pageId: string }
	| { name: "not-found"; path: string };

const PANES = new Set<string>(["details", "library", "computer", "settings", "memory", "routines"]);
const SECTIONS = new Set<string>([
	"account",
	"providers",
	"approvals",
	"preparation",
	"vault",
	"channels",
	"billing",
	"usage",
	"computer",
	"github",
	"api",
	"voice",
]);

export function decoded(part: string): string | undefined {
	try {
		return decodeURIComponent(part);
	} catch {
		return undefined;
	}
}

export function parseRoute(pathname: string, search = ""): Route {
	const query = new URLSearchParams(search);
	const parts = pathname.split("/").filter(Boolean).map(decoded);
	if (parts.includes(undefined)) return { name: "not-found", path: pathname };
	const [first, second, third, fourth] = parts;
	if (!first) return { name: "home" };
	if (first === "bots" && second) {
		if (third === "routines" && fourth === "new") return { name: "bot", botId: second, pane: "routine-new" };
		if (third === "routines" && fourth) return { name: "bot", botId: second, pane: "routines", routineId: fourth };
		if (third && PANES.has(third)) return { name: "bot", botId: second, pane: third as PaneView };
		if (!third) return { name: "bot", botId: second, pane: query.get("pane") === "details" ? "details" : "closed" };
	}
	if (first === "groups" && second && !third) {
		const pane = query.get("pane");
		return {
			name: "group",
			groupId: second,
			...(pane === "details" || pane === "library" || pane === "members" || pane === "closed" ? { pane } : {}),
		};
	}
	if (first === "new") {
		const tab = query.get("tab");
		return { name: "new", tab: tab === "templates" || tab === "import" ? tab : "create" };
	}
	if (first === "connectors") return { name: "connectors", appId: second };
	if (first === "skills") return { name: "skills" };
	if (first === "routines" && !second) return { name: "routines" };
	if (first === "settings")
		return { name: "settings", section: second && SECTIONS.has(second) ? (second as SettingsSection) : "account" };
	if (first === "inbox") return { name: "inbox" };
	if (first === "activity") return { name: "activity" };
	if (first === "pages") return second ? { name: "page", pageId: second } : { name: "pages" };
	return { name: "not-found", path: pathname };
}

export function isOverlay(route: Route): boolean {
	return (
		route.name === "new" ||
		route.name === "connectors" ||
		route.name === "skills" ||
		route.name === "routines" ||
		route.name === "settings" ||
		route.name === "activity"
	);
}

export function formatRoute(route: Route): string {
	const enc = encodeURIComponent;
	switch (route.name) {
		case "home":
			return "/";
		case "bot":
			if (route.pane === "closed") return `/bots/${enc(route.botId)}`;
			if (route.pane === "details") return `/bots/${enc(route.botId)}?pane=details`;
			if (route.pane === "routine-new") return `/bots/${enc(route.botId)}/routines/new`;
			if (route.pane === "routines" && route.routineId)
				return `/bots/${enc(route.botId)}/routines/${enc(route.routineId)}`;
			return `/bots/${enc(route.botId)}/${route.pane}`;
		case "group":
			return `/groups/${enc(route.groupId)}${route.pane ? `?pane=${route.pane}` : ""}`;
		case "new":
			return route.tab === "create" ? "/new" : `/new?tab=${route.tab}`;
		case "connectors":
			return route.appId ? `/connectors/${enc(route.appId)}` : "/connectors";
		case "routines":
			return "/routines";
		case "skills":
			return "/skills";
		case "settings":
			return `/settings/${route.section}`;
		case "inbox":
			return "/inbox";
		case "activity":
			return "/activity";
		case "pages":
			return "/pages";
		case "page":
			return `/pages/${enc(route.pageId)}`;
		case "not-found":
			return route.path;
	}
}

const STICKY = ["seed"];

let memoryHref: string | undefined;

const VIEW = "kbView";

function viewOf(state: unknown): string {
	const view = typeof state === "object" && state !== null ? (state as Record<string, unknown>)[VIEW] : undefined;
	return typeof view === "string" ? view : "";
}

export function adoptAddress(): void {
	if (memoryHref !== undefined || typeof location === "undefined" || location.search === "") return;
	const view = new URLSearchParams(viewOf(history.state));
	for (const [key, value] of new URLSearchParams(location.search)) view.set(key, value);
	const search = view.toString();
	history.replaceState({ [VIEW]: search ? `?${search}` : "" }, "", `${location.pathname}${location.hash}`);
}

export function routeInMemory(initial = "/"): void {
	memoryHref ??= initial;
}

export function navigate(to: Route | string, options: { replace?: boolean } = {}): void {
	const target = new URL(typeof to === "string" ? to : formatRoute(to), "http://local");
	const current = new URL(snapshot(), "http://local").searchParams;
	for (const key of STICKY) {
		const value = current.get(key);
		if (value !== null && !target.searchParams.has(key)) target.searchParams.set(key, value);
	}
	if (memoryHref !== undefined) memoryHref = `${target.pathname}${target.search}`;
	else if (options.replace) history.replaceState({ [VIEW]: target.search }, "", target.pathname);
	else history.pushState({ [VIEW]: target.search }, "", target.pathname);
	window.dispatchEvent(new Event("kb:navigate"));
}

function subscribe(onChange: () => void): () => void {
	window.addEventListener("popstate", onChange);
	window.addEventListener("kb:navigate", onChange);
	return () => {
		window.removeEventListener("popstate", onChange);
		window.removeEventListener("kb:navigate", onChange);
	};
}

const snapshot = () => memoryHref ?? `${location.pathname}${viewOf(history.state)}`;

export const currentHref = (): string => snapshot();

export const viewParam = (name: string): string | null => new URL(snapshot(), "http://local").searchParams.get(name);

export function useRedirect(to: Route | string | undefined): void {
	const href = to === undefined ? undefined : typeof to === "string" ? to : formatRoute(to);
	useEffect(() => {
		if (href !== undefined) navigate(href, { replace: true });
	}, [href]);
}

export function useRoute(): Route {
	const href = useSyncExternalStore(subscribe, snapshot, snapshot);
	const url = new URL(href, "http://local");
	return parseRoute(url.pathname, url.search);
}

export function withoutViewParam(name: string): string {
	const url = new URL(snapshot(), "http://local");
	url.searchParams.delete(name);
	return `${url.pathname}${url.search}`;
}

export function setViewParam(name: string, value: string | null, options: { replace?: boolean } = {}): void {
	const url = new URL(snapshot(), "http://local");
	if (value === null) url.searchParams.delete(name);
	else url.searchParams.set(name, value);
	navigate(`${url.pathname}${url.search}`, options);
}

export function useViewParam(name: string): string | null {
	const href = useSyncExternalStore(subscribe, snapshot, snapshot);
	return new URL(href, "http://local").searchParams.get(name);
}

export function useTakenParam(name: string, shown: boolean): string | null {
	const [taken] = useState(() => viewParam(name));
	useEffect(() => {
		if (shown && taken !== null) setViewParam(name, null, { replace: true });
	}, [name, shown, taken]);
	return taken;
}
