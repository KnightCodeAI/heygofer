import { type ApiClient, type CatchUp as CatchUpData, type WebSocketLike } from "@heygofer/protocol";
import { type ReactNode, useCallback, useState } from "react";
import { MemoryViewer } from "./features/bot/MemoryViewer.tsx";
import { ClearChat } from "./features/bot/ClearChat.tsx";
import { LinkGuard } from "./shell/LinkGuard.tsx";
import { SharePicker } from "./shell/SharePicker.tsx";
import { takeShareFromLocation } from "./framework/share.ts";
import { CreateBot } from "./features/bot/CreateBot.tsx";
import { ChatView } from "./shell/ChatView.tsx";
import { Catalog } from "./features/connectors/Catalog.tsx";
import { GroupChat } from "./shell/GroupChat.tsx";
import { GroupPane } from "./features/groups/GroupPane.tsx";
import { CreateGroup } from "./features/groups/CreateGroup.tsx";
import { awayFor, CatchUp, isAway, markActive } from "./features/inbox/CatchUp.tsx";
import { Inbox } from "./features/inbox/Inbox.tsx";
import {
	Checklist,
	ONBOARDING_SKIPPED,
	type OnboardingItem,
	onboardingSkipped,
	openItems,
} from "./features/onboarding/Checklist.tsx";
import { PagesLibrary } from "./features/pages/Library.tsx";
import { PageView } from "./features/pages/PageView.tsx";
import { SettingsDialog } from "./shell/SettingsDialog.tsx";
import { SkillsLibrary } from "./features/skills/Library.tsx";
import { RoutineCalendar } from "./features/routines/RoutineCalendar.tsx";
import { Button } from "./primitives/Button.tsx";
import { NotLoaded } from "./primitives/settings-parts.tsx";
import { ToastProvider } from "./primitives/Toast.tsx";
import { useUnhandledRefusals } from "./shell/unhandled.ts";
import { useAppBadge, useInputModality, useScrollHover, useThemeOnPage } from "./framework/document.ts";
import { CommandK, useCommandKShortcut } from "./shell/CommandK.tsx";
import { InfoPane } from "./shell/InfoPane.tsx";
import { RoutineEditor } from "./features/routines/RoutineEditor.tsx";
import { type DesktopHost, DesktopHostContext, PlatformContext } from "./framework/platform.ts";
import { MobileNav, useIsPhone } from "./shell/MobileNav.tsx";
import {
	formatRoute,
	navigate,
	type Route,
	routeInMemory,
	useViewParam,
	useRedirect,
	useRoute,
	viewParam,
} from "./framework/routes.ts";
import { useReadMarks } from "./shell/read-marks.ts";
import { Sidebar, sidebarBotOrder } from "./shell/Sidebar.tsx";
import { StoreContext, useBots, useBotsStore, useReloadOnOpen, useResource } from "./client/store.ts";
import { useDerivedState, useEventListener, pageWindow } from "./framework/hooks.ts";

export interface BotsAppProps {
	api: ApiClient;
	connect: () => WebSocketLike;
	platform: "web" | "desktop";
	sidebarHeader?: ReactNode;
	desktop?: DesktopHost;
}

export function BotsApp({ api, connect, platform, sidebarHeader, desktop }: BotsAppProps) {
	useState(() => platform === "desktop" && routeInMemory());
	const store = useBotsStore(api, connect);
	useScrollHover();
	useInputModality();
	useThemeOnPage(platform === "web");
	return (
		<PlatformContext.Provider value={platform}>
			<DesktopHostContext.Provider value={desktop}>
				<StoreContext.Provider value={store}>
					<ToastProvider>
						<div className="kb-app" data-platform={platform} style={{ height: "100%" }}>
							<Shell sidebarHeader={sidebarHeader} />
						</div>
					</ToastProvider>
				</StoreContext.Provider>
			</DesktopHostContext.Provider>
		</PlatformContext.Provider>
	);
}

function Shell({ sidebarHeader }: { sidebarHeader?: ReactNode }) {
	useUnhandledRefusals();
	const [shared, setShared] = useState(takeShareFromLocation);
	const route = useRoute();
	const { data, error, reload } = useBots();
	const [paletteOpen, setPaletteOpen] = useState(false);
	const openPalette = useCallback(() => setPaletteOpen(true), []);
	useCommandKShortcut(openPalette);
	const [lastBot, setLastBot] = useState<string>();
	if (route.name === "bot" && route.botId !== lastBot) setLastBot(route.botId);

	const firstBot = data?.bots.find((b) => !b.archived);
	// Ctrl+Tab and Ctrl+Shift+Tab step through the bots (the desktop app; browsers keep those keys for their own
	// tabs, so Alt+Down and Alt+Up do the same everywhere).
	useEventListener<KeyboardEvent>(pageWindow, "keydown", (event) => {
		const tab = event.ctrlKey && event.key === "Tab";
		const arrow =
			event.altKey && !event.ctrlKey && !event.metaKey && (event.key === "ArrowDown" || event.key === "ArrowUp");
		if (!tab && !arrow) return;
		const bots = sidebarBotOrder(
			(data?.bots ?? []).filter((b) => !b.archived),
			data?.sections ?? [],
			data?.pins ?? [],
		);
		if (bots.length < 2) return;
		const back = tab ? event.shiftKey : event.key === "ArrowUp";
		const at = bots.findIndex((b) => b.id === lastBot);
		const next = bots[(at + (back ? -1 : 1) + bots.length) % bots.length]!;
		event.preventDefault();
		navigate({ name: "bot", botId: next.id, pane: "closed" });
	});
	const catchUp = useCatchUp(route.name === "home");
	const onboarding = useOnboarding(route.name === "home" && catchUp === null);
	const toChat = useCallback(
		(replace = false) =>
			firstBot && navigate({ name: "bot", botId: lastBot ?? firstBot.id, pane: "closed" }, { replace }),
		[firstBot, lastBot],
	);
	useRedirect(
		route.name === "home" && catchUp === null && onboarding === null && firstBot
			? { name: "bot", botId: lastBot ?? firstBot.id, pane: "closed" }
			: undefined,
	);
	useEventListener(pageWindow, "pointerdown", () => markActive());
	useEventListener(pageWindow, "keydown", () => markActive());

	const view = mainView(route, catchUp, onboarding);
	const noBots =
		data !== undefined && !firstBot && (route.name !== "home" || (catchUp === null && onboarding === null));
	const botId = route.name === "bot" ? route.botId : isOverlay(route) || view ? (lastBot ?? firstBot?.id) : undefined;
	const bot = data?.bots.find((b) => b.id === botId);
	const group = route.name === "group" ? data?.groups.find((g) => g.id === route.groupId) : undefined;
	const pane = route.name === "bot" ? route.pane : route.name === "page" ? "library" : "closed";
	const phone = useIsPhone();
	const shownPane = phone && route.name !== "bot" ? "closed" : pane;
	const groupPane = route.name === "group" ? (route.pane ?? "closed") : "closed";
	const covered = phone && (shownPane !== "closed" || groupPane !== "closed");
	const seen = useReadMarks(covered ? undefined : (group ?? (route.name === "bot" ? bot : undefined)));
	const present = (data?.bots ?? []).filter((b) => !b.archived);
	const waiting = present.filter((b) => b.needsYou).length;
	const unread = [...present, ...(data?.groups ?? [])].reduce(
		(sum, item) => sum + (item.id === seen ? 0 : item.unread),
		0,
	);
	useAppBadge(waiting || unread);
	const path = formatRoute(route);
	const [navOpen, setNavOpen] = useDerivedState(false, [path]);
	const clearing = useViewParam("clear") !== null;
	const backToChat = () =>
		botId ? navigate({ name: "bot", botId, pane: route.name === "bot" ? route.pane : "closed" }) : navigate("/");

	return (
		<>
			<div className="kb-shell" data-ref="shell" data-nav-open={phone && navOpen ? "" : undefined}>
				<Sidebar route={route} seen={seen} onSearch={openPalette} header={sidebarHeader} />
				<main className="kb-chat" data-ref="chat">
					{phone && <MobileNav open={navOpen} onOpenChange={setNavOpen} />}
					{route.name === "group" ? (
						group ? (
							<GroupChat group={group} paneOpen={groupPane !== "closed"} />
						) : route.groupId === "new" ? (
							<CreateGroup onClose={() => toChat()} />
						) : (
							<MainView route={route} loading={!data} error={error} onRetry={reload} />
						)
					) : view ? (
						<MainContent view={view} catchUp={catchUp} onboarding={onboarding} onDone={() => toChat()} />
					) : bot && route.name !== "home" ? (
						<ChatView bot={bot} paneOpen={shownPane !== "closed"} />
					) : (
						<MainView route={route} loading={!data} noBots={noBots} error={error} onRetry={reload} />
					)}
				</main>
				{group ? (
					<GroupPane key={group.id} group={group} view={groupPane} />
				) : (
					bot && <InfoPane bot={bot} view={shownPane} />
				)}
			</div>
			<CommandK open={paletteOpen} onOpenChange={setPaletteOpen} />
			<LinkGuard />
			{shared && (
				<SharePicker
					text={shared}
					bots={(data?.bots ?? []).filter((b) => !b.archived)}
					onClose={() => setShared(undefined)}
				/>
			)}
			{route.name === "new" && <CreateBot tab={route.tab} onClose={backToChat} />}
			{route.name === "connectors" && <Catalog appId={route.appId} onClose={backToChat} />}
			{route.name === "skills" && <SkillsLibrary onClose={backToChat} />}
			{route.name === "routines" && <RoutineCalendar onClose={backToChat} />}
			{(route.name === "settings" || route.name === "activity") && (
				<SettingsDialog view={route.name === "activity" ? "activity" : route.section} onClose={backToChat} />
			)}
			{route.name === "bot" && clearing && bot && (
				<ClearChat bot={bot} onClose={() => navigate({ name: "bot", botId: bot.id, pane: route.pane })} />
			)}
			{route.name === "bot" &&
				bot &&
				(route.pane === "routine-new" || (route.pane === "routines" && route.routineId)) && (
					<RoutineEditor
						bot={bot}
						routineId={route.pane === "routine-new" ? undefined : route.routineId}
						onClose={() =>
							viewParam("routine") ? history.back() : navigate({ name: "bot", botId: bot.id, pane: "details" })
						}
					/>
				)}
			{route.name === "bot" && bot && route.pane === "memory" && (
				<MemoryViewer bot={bot} onClose={() => navigate({ name: "bot", botId: bot.id, pane: "library" })} />
			)}
		</>
	);
}

type MainViewKind =
	| { kind: "inbox" }
	| { kind: "pages" }
	| { kind: "page"; pageId: string }
	| { kind: "catch-up" }
	| { kind: "onboarding" };

function mainView(
	route: Route,
	catchUp: CatchUpData | null | undefined,
	onboarding: OnboardingItem[] | null | undefined,
): MainViewKind | undefined {
	if (route.name === "inbox") return { kind: "inbox" };
	if (route.name === "pages") return { kind: "pages" };
	if (route.name === "page") return { kind: "page", pageId: route.pageId };
	if (route.name === "home" && catchUp) return { kind: "catch-up" };
	if (route.name === "home" && onboarding) return { kind: "onboarding" };
	return undefined;
}

function MainContent({
	view,
	catchUp,
	onboarding,
	onDone,
}: {
	view: MainViewKind;
	catchUp: CatchUpData | null | undefined;
	onboarding: OnboardingItem[] | null | undefined;
	onDone: () => void;
}) {
	if (view.kind === "inbox") return <Inbox />;
	if (view.kind === "pages") return <PagesLibrary />;
	if (view.kind === "page") return <PageView pageId={view.pageId} />;
	if (view.kind === "onboarding") return onboarding ? <Checklist items={onboarding} onSkip={onDone} /> : null;
	return catchUp ? <CatchUp catchUp={catchUp} onDone={onDone} /> : null;
}

function useOnboarding(home: boolean): OnboardingItem[] | null | undefined {
	const forced = useViewParam("onboarding") !== null;
	const [skipped, setSkipped] = useState(onboardingSkipped);
	useEventListener(pageWindow, ONBOARDING_SKIPPED, () => setSkipped(true));
	const wanted = home && (forced || !skipped);
	const { data, error, retrying } = useResource(wanted ? "onboarding" : null, (api) => api.getOnboarding({}));
	useReloadOnOpen(wanted ? ["onboarding"] : []);
	if (!home) return undefined;
	if (!wanted) return null;
	if (data === undefined) return error && !retrying ? null : undefined;
	const open = openItems(data.items);
	return open.length > 0 ? open : null;
}

function useCatchUp(home: boolean): CatchUpData | null | undefined {
	const away = useViewParam("away");
	const [gap] = useState(() => {
		const since = awayFor(away);
		markActive();
		return since;
	});
	const { data, error, retrying } = useResource(home && isAway(away ? awayFor(away) : gap) ? "catch-up" : null, (api) =>
		api.getCatchUp({}),
	);
	if (!home) return undefined;
	if (!isAway(away ? awayFor(away) : gap)) return null;
	if (data === undefined) return error && !retrying ? null : undefined;
	return data.catchUp;
}

function isOverlay(route: Route): boolean {
	return (
		route.name === "new" ||
		route.name === "connectors" ||
		route.name === "skills" ||
		route.name === "routines" ||
		route.name === "settings" ||
		route.name === "activity"
	);
}

function MainView({
	route,
	loading,
	noBots,
	error,
	onRetry,
}: {
	route: Route;
	loading: boolean;
	noBots?: boolean;
	error: Error | undefined;
	onRetry: () => void;
}) {
	if (loading)
		return error ? (
			<div className="kb-view">
				<div className="kb-view__inner kb-view__inner--narrow">
					<NotLoaded error={error} onRetry={onRetry} />
				</div>
			</div>
		) : null;
	if (route.name === "not-found" || route.name === "bot" || route.name === "group")
		return (
			<div className="kb-view">
				<div className="kb-view__inner kb-view__inner--narrow">
					<h1 className="kb-view__title">Nothing here</h1>
					<p className="kb-view__lead">This page does not exist, or the bot was deleted.</p>
					<div>
						<Button variant="primary" onClick={() => navigate("/")}>
							Back to your bots
						</Button>
					</div>
				</div>
			</div>
		);
	return noBots ? <NoBots /> : null;
}

function NoBots() {
	const { data: archived } = useResource("bots:archived", (api) => api.listBots({ archived: true }));
	return (
		<div className="kb-view">
			<div className="kb-view__inner kb-view__inner--narrow">
				<h1 className="kb-view__title">You have no bots</h1>
				<p className="kb-view__lead">
					Create one to start.
					{archived?.bots.length ? " The bots you archived are in the sidebar, under More, Archived bots." : ""}
				</p>
				<div>
					<Button variant="primary" onClick={() => navigate({ name: "new", tab: "create" })}>
						New bot
					</Button>
				</div>
			</div>
		</div>
	);
}
