import { type ApiClient, type CatchUp as CatchUpData, type WebSocketLike } from "@heygofer/protocol";
import { type ReactNode, useCallback, useState } from "react";
import { MemoryViewer } from "./features/bot/MemoryViewer.tsx";
import { ClearChat } from "./features/bot/ClearChat.tsx";
import { MadeKeys } from "./features/settings/ApiKeys.tsx";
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
import { useNotificationOpens } from "./shell/notified.ts";
import { useUnhandledRefusals } from "./shell/unhandled.ts";
import { useAppBadge, useInputModality, useScrollHover, useThemeOnPage } from "./framework/document.ts";
import { CommandK, useCommandKShortcut } from "./shell/CommandK.tsx";
import { InfoPane } from "./shell/InfoPane.tsx";
import { RoutineEditor } from "./features/routines/RoutineEditor.tsx";
import { type DesktopHost, DesktopHostContext, PlatformContext } from "./framework/platform.ts";
import { MobileNav, useIsPhone } from "./shell/MobileNav.tsx";
import {
	formatRoute,
	isOverlay,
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
import {
	type BotList,
	type Resource,
	StoreContext,
	useBots,
	useBotsStore,
	useReloadOnOpen,
	useResource,
	useStore,
} from "./client/store.ts";
import { useDerivedState, useEventListener, pageWindow } from "./framework/hooks.ts";

export interface BotsAppProps {
	api: ApiClient;
	connect: () => WebSocketLike;
	accountId?: string;
	platform: "web" | "desktop";
	sidebarHeader?: ReactNode;
	desktop?: DesktopHost;
}

export function BotsApp({ api, connect, accountId, platform, sidebarHeader, desktop }: BotsAppProps) {
	useState(() => platform === "desktop" && routeInMemory());
	const store = useBotsStore(api, connect, accountId);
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
	useNotificationOpens();
	const store = useStore();
	const [shared, setShared] = useState(takeShareFromLocation);
	const route = useRoute();
	const { data, error, reload } = useBots();
	const [paletteOpen, setPaletteOpen] = useState(false);
	const openPalette = useCallback(() => setPaletteOpen(true), []);
	useCommandKShortcut(openPalette);
	const [showArchived, setShowArchived] = useState(false);
	const [behind, setBehind] = useState<Route>();
	const place = placeOf(route);
	if (place && (!behind || formatRoute(behind) !== formatRoute(place))) setBehind(place);
	const [lastBot, setLastBot] = useState<string>();
	if (route.name === "bot" && route.botId !== lastBot) setLastBot(route.botId);

	const firstBot = data?.bots.find((b) => !b.archived);
	const homeBot = data?.bots.find((b) => b.id === lastBot && !b.archived) ?? firstBot;
	// Ctrl+Tab and Ctrl+Shift+Tab step through the bots (the desktop app; browsers keep those keys for their own
	// tabs, so Alt+Down and Alt+Up do the same everywhere).
	useEventListener<KeyboardEvent>(pageWindow, "keydown", (event) => {
		const tab = event.ctrlKey && event.key === "Tab";
		const arrow =
			event.altKey && !event.ctrlKey && !event.metaKey && (event.key === "ArrowDown" || event.key === "ArrowUp");
		if ((!tab && !arrow) || document.querySelector(':is(.kb-dialog, .kb-sheet, .kb-lightbox)[data-state="open"]'))
			return;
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
	const beforeFirstBot = data !== undefined && !firstBot;
	const atHome = route.name === "home" || (isOverlay(route) && (behind?.name === "home" || beforeFirstBot));
	const catchUp = useCatchUp(atHome);
	const onboarding = useOnboarding(atHome && catchUp === null, route.name === "home");
	const toChat = useCallback(
		(replace = false) => homeBot && navigate({ name: "bot", botId: homeBot.id, pane: "closed" }, { replace }),
		[homeBot],
	);
	useRedirect(
		route.name === "home" && catchUp === null && onboarding === null && homeBot
			? { name: "bot", botId: homeBot.id, pane: "closed" }
			: undefined,
	);
	useEventListener(pageWindow, "pointerdown", () => markActive());
	useEventListener(pageWindow, "keydown", () => markActive());

	const noBots = beforeFirstBot && (!atHome || (catchUp === null && onboarding === null));
	const under = isOverlay(route) && behind && (!data || holds(data, behind)) ? behind : route;
	const view = mainView(under, atHome, catchUp, onboarding);
	const botId =
		under.name === "bot" ? under.botId : isOverlay(route) || view ? (data ? homeBot?.id : lastBot) : undefined;
	const bot = data?.bots.find((b) => b.id === botId);
	const group = under.name === "group" ? data?.groups.find((g) => g.id === under.groupId) : undefined;
	const pane = under.name === "bot" ? under.pane : under.name === "page" ? "library" : "closed";
	const phone = useIsPhone();
	const shownPane = phone && route.name !== "bot" ? "closed" : pane;
	const groupPane = under.name === "group" && !(phone && under !== route) ? (under.pane ?? "closed") : "closed";
	const sheet = [useViewParam("exchange"), useViewParam("routine")].some((param) => param !== null);
	const clearing = useViewParam("clear") !== null && route.name === "bot";
	const inMemory = route.name === "bot" && route.pane === "memory";
	const inRoutine =
		route.name === "bot" &&
		(route.pane === "routine-new" || (route.pane === "routines" && route.routineId !== undefined));
	const dialog = under !== route || clearing || inMemory || inRoutine;
	const path = formatRoute(route);
	const [navOpen, setNavOpen] = useDerivedState(false, [path]);
	const covered = dialog || sheet || (phone && (navOpen || shownPane !== "closed" || groupPane !== "closed"));
	const seen = useReadMarks(covered ? undefined : (group ?? (route.name === "bot" ? bot : undefined)));
	const present = (data?.bots ?? []).filter((b) => !b.archived);
	const waiting = present.filter((b) => b.needsYou).length;
	const unread = [...present, ...(data?.groups ?? [])].reduce(
		(sum, item) => sum + (item.id === seen ? 0 : item.unread),
		0,
	);
	useAppBadge(waiting || unread);
	const backToChat = () => navigate(under !== route ? under : botId ? { name: "bot", botId, pane: "closed" } : "/");

	return (
		<>
			<div className="kb-shell" data-ref="shell" data-nav-open={phone && navOpen ? "" : undefined}>
				<Sidebar
					route={route}
					seen={seen}
					onSearch={openPalette}
					header={sidebarHeader}
					showArchived={showArchived}
					onShowArchived={setShowArchived}
				/>
				<main className="kb-chat" data-ref="chat">
					{phone && <MobileNav open={navOpen} onOpenChange={setNavOpen} />}
					{under.name === "group" ? (
						group ? (
							<GroupChat group={group} paneOpen={groupPane !== "closed"} />
						) : under.groupId === "new" ? (
							<CreateGroup onClose={() => toChat()} />
						) : (
							<MainView route={route} loading={!data} error={error} onRetry={reload} />
						)
					) : view ? (
						<MainContent
							view={view}
							catchUp={catchUp}
							onboarding={onboarding}
							onDone={() => {
								if (view.kind === "catch-up") store.set("catch-up", () => ({ catchUp: null }));
								toChat();
							}}
						/>
					) : bot && route.name !== "home" ? (
						<ChatView bot={bot} paneOpen={shownPane !== "closed"} />
					) : (
						<MainView
							route={route}
							loading={!data}
							noBots={noBots}
							error={error}
							onRetry={reload}
							onArchived={() => {
								setShowArchived(true);
								setNavOpen(true);
							}}
						/>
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
			<MadeKeys />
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
			{clearing && bot && (
				<ClearChat bot={bot} onClose={() => navigate({ name: "bot", botId: bot.id, pane: route.pane })} />
			)}
			{inRoutine && bot && (
				<RoutineEditor
					bot={bot}
					routineId={route.pane === "routine-new" ? undefined : route.routineId}
					onClose={() =>
						viewParam("routine") ? history.back() : navigate({ name: "bot", botId: bot.id, pane: "details" })
					}
				/>
			)}
			{inMemory && bot && (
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
	atHome: boolean,
	catchUp: CatchUpData | null | undefined,
	onboarding: OnboardingItem[] | null | undefined,
): MainViewKind | undefined {
	if (route.name === "inbox") return { kind: "inbox" };
	if (route.name === "pages") return { kind: "pages" };
	if (route.name === "page") return { kind: "page", pageId: route.pageId };
	if (atHome && catchUp) return { kind: "catch-up" };
	if (atHome && onboarding) return { kind: "onboarding" };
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

function useOnboarding(home: boolean, visiting: boolean): OnboardingItem[] | null | undefined {
	const forced = useViewParam("onboarding") !== null;
	const [skipped, setSkipped] = useState(onboardingSkipped);
	useEventListener(pageWindow, ONBOARDING_SKIPPED, () => setSkipped(true));
	const wanted = home && (forced || !skipped);
	const read = useResource(wanted ? "onboarding" : null, (api) => api.getOnboarding({}));
	const { gaveUp } = useGiveUp(wanted, read);
	useReloadOnOpen(wanted && visiting ? ["onboarding"] : []);
	if (!home) return undefined;
	if (!wanted) return null;
	if (read.data === undefined) return gaveUp ? null : undefined;
	const open = openItems(read.data.items);
	return open.length > 0 ? open : null;
}

function useCatchUp(home: boolean): CatchUpData | null | undefined {
	const away = useViewParam("away");
	const [gap] = useState(() => {
		const since = awayFor(away);
		markActive();
		return since;
	});
	const wanted = home && isAway(away ? awayFor(away) : gap);
	const read = useResource(wanted ? "catch-up" : null, async (api) => {
		const { catchUp, until } = await api.getCatchUp({});
		void api.markCatchUpSeen({ until }).catch(() => undefined);
		return { catchUp };
	});
	const { gaveUp, failedBefore } = useGiveUp(wanted, read);
	useReloadOnOpen(wanted && failedBefore ? ["catch-up"] : []);
	if (!home) return undefined;
	if (!wanted) return null;
	if (read.data === undefined) return gaveUp ? null : undefined;
	return read.data.catchUp;
}

function useGiveUp(
	visiting: boolean,
	{ data, error, retrying }: Resource<unknown>,
): { gaveUp: boolean; failedBefore: boolean } {
	const [before] = useDerivedState(error, [visiting]);
	const [given, setGiven] = useDerivedState(false, [visiting]);
	const gaveUp = given || (visiting && data === undefined && error !== undefined && error !== before && !retrying);
	if (gaveUp && !given) setGiven(true);
	return { gaveUp, failedBefore: before !== undefined };
}

function placeOf(route: Route): Route | undefined {
	if (["home", "inbox", "pages", "page"].includes(route.name)) return route;
	if (route.name === "group") return route.groupId === "new" ? undefined : route;
	if (route.name !== "bot") return undefined;
	if (route.pane === "memory") return { name: "bot", botId: route.botId, pane: "library" };
	if (route.pane === "routines" || route.pane === "routine-new")
		return { name: "bot", botId: route.botId, pane: "details" };
	return route;
}

const holds = (list: BotList, place: Route): boolean =>
	place.name === "group"
		? list.groups.some((group) => group.id === place.groupId)
		: place.name !== "bot" || list.bots.some((bot) => bot.id === place.botId && !bot.archived);

function MainView({
	route,
	loading,
	noBots,
	error,
	onRetry,
	onArchived,
}: {
	route: Route;
	loading: boolean;
	noBots?: boolean;
	error: Error | undefined;
	onRetry: () => void;
	onArchived?: () => void;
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
	return noBots ? <NoBots onArchived={onArchived} /> : null;
}

function NoBots({ onArchived }: { onArchived?: () => void }) {
	const { data: archived } = useResource("bots:archived", (api) => api.listBots({ archived: true }));
	return (
		<div className="kb-view">
			<div className="kb-view__inner kb-view__inner--narrow">
				<h1 className="kb-view__title">You have no bots</h1>
				<p className="kb-view__lead">
					{archived?.bots.length ? "Create one to start, or restore one you archived." : "Create one to start."}
				</p>
				<div className="kb-view__actions">
					<Button variant="primary" onClick={() => navigate({ name: "new", tab: "create" })}>
						New bot
					</Button>
					{archived?.bots.length ? (
						<Button variant="secondary" onClick={onArchived}>
							Archived bots
						</Button>
					) : null}
				</div>
			</div>
		</div>
	);
}
