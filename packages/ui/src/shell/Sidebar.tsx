import { type Bot, type Group, previewLine, type Section } from "@heygofer/protocol";
import {
	Archive,
	ArrowUp,
	BookOpen,
	ChevronRight,
	Copy,
	Download,
	Eraser,
	FileText,
	FolderOpen,
	FolderPlus,
	Gauge,
	Inbox,
	LayoutGridPlus,
	LogOut,
	MoreHorizontal,
	Pause,
	Pencil,
	Pin,
	Play,
	PinOff,
	Plus,
	Search,
	Settings,
	Settings2,
	Smartphone,
	Sparkles,
	SquarePen,
	Undo2,
	Users,
} from "../primitives/icons/index.ts";
import {
	type KeyboardEvent,
	type MouseEvent,
	type PointerEvent,
	type ReactElement,
	type ReactNode,
	type RefObject,
	useMemo,
	useRef,
	useState,
} from "react";
import { Tooltip as TooltipPrimitive } from "radix-ui";
import { BotAvatar, threadState } from "../primitives/avatar/BotAvatar.tsx";
import { StarBadge } from "../primitives/avatar/StarBadge.tsx";
import { GroupAvatar } from "../features/groups/GroupAvatar.tsx";
import { AppTile } from "../primitives/browser.tsx";
import { greetingLine } from "../features/chat/BotIntro.tsx";
import { IconButton } from "../primitives/IconButton.tsx";
import { openOnlyByKeyboard } from "../framework/document.ts";
import { NotLoaded } from "../primitives/settings-parts.tsx";
import { useLayer } from "../framework/layer.tsx";
import { Menu, MenuItem, MenuSeparator, MenuSub } from "../primitives/Menu.tsx";
import { useDesktopHost, usePlatform } from "../framework/platform.ts";
import { MobileApp } from "./MobileApp.tsx";
import { NameDialog } from "./NameDialog.tsx";
import { useIsPhone } from "./MobileNav.tsx";
import { useSignOut } from "../shared/sign-out.ts";
import { useToast } from "../primitives/Toast.tsx";
import {
	answerInTime,
	BOTS,
	type BotList,
	ENDED_APPS,
	KEPT_UNREAD,
	useBots,
	useConversation,
	useResource,
	useStore,
} from "../client/store.ts";
import { chatMarkdown, exportFileName } from "../features/chat/export-markdown.ts";
import { navigate, type Route, useRoute } from "../framework/routes.ts";
import { type DropArea, type PinDrag, type PinDragHandlers, usePinDrag } from "./usePinDrag.tsx";
import { useEventListener, useLayoutMeasure, pageWindow } from "../framework/hooks.ts";

const ARCHIVED_BOTS = "bots:archived";

export interface SidebarProps {
	route: Route;
	seen?: string;
	onSearch: () => void;
	header?: ReactNode;
	showArchived: boolean;
	onShowArchived: (show: boolean) => void;
}

type Item = Bot | Group;

const isGroup = (item: Item): item is Group => "memberIds" in item;

interface ItemContext {
	activeId: string | undefined;
	bots: ReadonlyMap<string, Bot>;
	sections: Section[];
	drag: PinDrag | undefined;
	landing: string | undefined;
	bind: (item: Item, from: DropArea) => PinDragHandlers;
}

export function Sidebar({ route, seen, onSearch, header, showArchived, onShowArchived }: SidebarProps) {
	const [folded, setFolded] = useState<ReadonlySet<string>>(() => readFolded());
	const foldSection = (id: string) =>
		setFolded((current) => {
			const next = new Set(current);
			if (!next.delete(id)) next.add(id);
			try {
				localStorage.setItem(FOLDED_KEY, JSON.stringify([...next]));
			} catch {}
			return next;
		});
	const { data } = useBots();
	const store = useStore();
	const toast = useToast();
	const {
		data: archived,
		error: archivedError,
		reload: reloadArchived,
	} = useResource(showArchived ? ARCHIVED_BOTS : null, (api) => api.listBots({ archived: true }));
	const layout = useSidebarLayout();
	const phone = useIsPhone();
	const collapsed = layout.collapsed && !phone;
	const asSeen = <T extends Item>(item: T): T => (item.id === seen && item.unread > 0 ? { ...item, unread: 0 } : item);
	const bots = showArchived ? (archived?.bots ?? []) : (data?.bots ?? []).filter((bot) => !bot.archived).map(asSeen);
	const groups = showArchived ? [] : (data?.groups ?? []).map(asSeen);
	const { pinned, sections, loose } = arrange(
		bots,
		groups,
		showArchived ? [] : (data?.sections ?? []),
		data?.pins ?? [],
	);
	const ghostSize = collapsed ? 36 : 44;
	const allBots = new Map((data?.bots ?? []).map((bot) => [bot.id, bot]));
	const list = useRef<HTMLDivElement>(null);
	const setPinned = async (item: Item, pin: boolean, order?: string[]) => {
		const flip = <T extends Item>(items: T[]) => items.map((i) => (i.id === item.id ? { ...i, pinned: pin } : i));
		store.set<BotList>(
			BOTS,
			(list) => list && { ...list, bots: flip(list.bots), groups: flip(list.groups), pins: order ?? list.pins },
		);
		try {
			if (item.pinned !== pin)
				await (isGroup(item)
					? store.api.updateGroup({ groupId: item.id, pinned: pin })
					: store.api.updateBot({ botId: item.id, pinned: pin }));
			if (order) await store.api.setPins({ itemIds: order });
		} catch {
			store.reload(BOTS);
			toast({
				text: `Couldn't ${item.pinned === pin ? "move" : pin ? "pin" : "unpin"} ${item.name}`,
				detail: "Try again.",
				tone: "error",
				bot: isGroup(item) ? undefined : item,
			});
		}
	};
	const drop = (final: PinDrag) => {
		if (final.over === "pins") {
			const order = withPin(pinned, final).map((item) => item.id);
			if (!final.item.pinned || order.join() !== pinned.map((item) => item.id).join())
				void setPinned(final.item, true, order);
		} else if (final.from === "pins") void setPinned(final.item, false);
	};
	const { drag, landing, bind, ghostLayer } = usePinDrag(list, drop, (item) => (
		<span className="kb-pin-ghost__card">
			<span className="kb-pin-ghost__avatar" data-avatar-box="" style={{ width: ghostSize, height: ghostSize }}>
				<ItemAvatar item={item} bots={allBots} size={ghostSize} />
			</span>
			{!collapsed && <span className="kb-pin-ghost__name">{item.name}</span>}
		</span>
	));
	const ctx: ItemContext = {
		activeId: route.name === "bot" ? route.botId : route.name === "group" ? route.groupId : undefined,
		bots: allBots,
		sections: data?.sections ?? [],
		drag,
		landing,
		bind,
	};
	useEventListener<globalThis.KeyboardEvent>(pageWindow, "keydown", (event) => {
		if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key === "\\") {
			event.preventDefault();
			layout.setCollapsed(!layout.collapsed);
		}
	});
	const row = (item: Item) =>
		collapsed ? (
			<RailItem key={item.id} item={item} from="list" ctx={ctx} />
		) : isGroup(item) ? (
			<GroupRow key={item.id} group={item} ctx={ctx} />
		) : (
			<BotRow key={item.id} bot={item} ctx={ctx} />
		);
	const pinsOpen = pinned.length > 0 || drag?.from === "list";
	const shownPins = drag?.over === "pins" ? withPin(pinned, drag) : pinned;
	return (
		<nav
			className="kb-sidebar"
			aria-label="Bots"
			data-ref="sidebar"
			data-collapsed={collapsed ? "" : undefined}
			data-folding={layout.folding ? "" : undefined}
			data-pin-drop="list"
		>
			<div className="kb-sidebar__header" data-ref="sidebar-header">
				{header && <div className="kb-sidebar__header-start kb-host">{header}</div>}
				{!collapsed && (
					<>
						<IconButton
							label="Search"
							icon={<Search size={16} strokeWidth={1.75} />}
							onClick={onSearch}
							data-ref="sidebar-search"
						/>
						<Menu
							label="More"
							trigger={
								<button
									type="button"
									aria-label="More"
									title="More"
									className="kb-icon-button kb-hover-wash kb-icon-button--raised"
									style={{ width: 36, height: 36 }}
									data-ref="sidebar-more"
								>
									<MoreHorizontal size={16} strokeWidth={1.75} />
								</button>
							}
						>
							<MenuItem icon={<Inbox size={14} />} onSelect={() => navigate({ name: "inbox" })}>
								Inbox
							</MenuItem>
							<MenuItem icon={<FileText size={14} />} onSelect={() => navigate({ name: "pages" })}>
								Pages
							</MenuItem>
							<MenuItem icon={<Sparkles size={14} />} onSelect={() => navigate({ name: "skills" })}>
								Skills
							</MenuItem>
							<MenuSeparator />
							<MenuItem icon={<Archive size={14} />} onSelect={() => onShowArchived(true)}>
								Archived bots
							</MenuItem>
						</Menu>
						<IconButton
							label="New bot"
							icon={<Plus size={16} strokeWidth={1.75} />}
							onClick={() => navigate({ name: "new", tab: "create" })}
							data-ref="sidebar-new"
						/>
					</>
				)}
			</div>
			<RailTips enabled={collapsed && !drag}>
				<ScrollList listRef={list} collapsed={collapsed}>
					<div className="kb-sidebar__rows" data-ref="sidebar-rows">
						{showArchived && (
							<button
								type="button"
								className="kb-sidebar__section"
								onClick={() => onShowArchived(false)}
								style={{ border: 0, background: "none", textAlign: "start", cursor: "pointer" }}
							>
								{collapsed ? "Back" : "Archived · Back to bots"}
							</button>
						)}
						{!showArchived && (
							<Pins
								open={pinsOpen}
								armed={drag?.from === "list"}
								over={drag?.from === "list" && drag.over === "pins"}
								collapsed={collapsed}
							>
								{shownPins.map((item) =>
									collapsed ? (
										<RailItem key={item.id} item={item} from="pins" ctx={ctx} />
									) : (
										<PinTile key={item.id} item={item} ctx={ctx} />
									),
								)}
							</Pins>
						)}
						{sections.map(({ section, items }) =>
							items.length === 0 ? null : (
								<div key={section.id} className="kb-sidebar__rows">
									{collapsed ? (
										<hr className="kb-rail-separator" aria-label={section.name} />
									) : (
										<button
											type="button"
											className="kb-sidebar__section kb-sidebar__section--toggle"
											aria-expanded={!folded.has(section.id)}
											data-ref="sidebar-section"
											onClick={() => foldSection(section.id)}
										>
											<ChevronRight size={12} strokeWidth={2} className="kb-sidebar__section-chevron" aria-hidden />
											<span className="kb-sidebar__section-name">{section.name}</span>
											<span className="kb-sidebar__section-count">{items.length}</span>
										</button>
									)}
									{(collapsed || !folded.has(section.id)) && items.map(row)}
								</div>
							),
						)}
						{loose.map(row)}
						{showArchived && !collapsed && !archived && (
							<div className="kb-sidebar__note">
								<NotLoaded error={archivedError} onRetry={reloadArchived} what="your archived bots" />
							</div>
						)}
						{showArchived && !collapsed && archived?.bots.length === 0 && (
							<p className="kb-settings__hint kb-sidebar__note">Bots you archive show up here.</p>
						)}
					</div>
				</ScrollList>
			</RailTips>
			<Footer collapsed={collapsed} />
			<ResizeHandle layout={layout} />
			{ghostLayer}
		</nav>
	);
}

function arrange(
	bots: readonly Bot[],
	groups: readonly Group[],
	sections: readonly Section[],
	pins: readonly string[],
) {
	const items: Item[] = [...bots, ...groups];
	const rank = new Map(pins.map((id, at) => [id, at]));
	const place = (item: Item) => rank.get(item.id) ?? Number.MAX_SAFE_INTEGER;
	const pinned = items.filter((item) => item.pinned).sort((a, b) => place(a) - place(b) || a.createdAt - b.createdAt);
	const byId = new Map(items.filter((item) => !item.pinned).map((item) => [item.id, item]));
	const placed = new Set(sections.flatMap((s) => s.itemIds));
	return {
		pinned,
		sections: sections.map((section) => ({
			section,
			items: section.itemIds.map((id) => byId.get(id)).filter((item) => item !== undefined),
		})),
		loose: [...byId.values()].filter((item) => !placed.has(item.id)).sort((a, b) => recent(b) - recent(a)),
	};
}

const recent = (item: Item) => ("lastActivityAt" in item ? (item.lastActivityAt ?? item.createdAt) : item.createdAt);

export function withSection(sections: readonly Section[], id: string, name: string, botId: string): Section[] {
	const all = sections.some((s) => s.id === id) ? sections : [...sections, { id, name, itemIds: [] }];
	return all.map((s) => {
		const others = s.itemIds.filter((item) => item !== botId);
		return s.id === id ? { ...s, name, itemIds: [...others, botId] } : { ...s, itemIds: others };
	});
}

export function sidebarBotOrder(bots: readonly Bot[], sections: readonly Section[], pins: readonly string[]): Bot[] {
	const { pinned, sections: placed, loose } = arrange(bots, [], sections, pins);
	return [...pinned, ...placed.flatMap((s) => s.items), ...loose].filter((item): item is Bot => !isGroup(item));
}

function withPin(pinned: readonly Item[], drag: PinDrag): Item[] {
	const rest = pinned.filter((item) => item.id !== drag.item.id);
	return [...rest.slice(0, drag.index), drag.item, ...rest.slice(drag.index)];
}

function Pins({
	open,
	armed,
	over,
	collapsed,
	children,
}: {
	open: boolean;
	armed: boolean;
	over: boolean;
	collapsed: boolean;
	children: ReactNode[];
}) {
	const empty = children.length === 0;
	const ref = useRef<HTMLDivElement>(null);
	const last = useRef<{ order: string; collapsed: boolean; at: Map<string, { x: number; y: number }> }>(undefined);
	useLayoutMeasure(ref, (pins) => {
		const tiles = [...pins.querySelectorAll<HTMLElement>(":scope > [data-item-id]")];
		const at = new Map(tiles.map((tile) => [tile.dataset.itemId ?? "", { x: tile.offsetLeft, y: tile.offsetTop }]));
		const order = [...at.keys()].join();
		const before = last.current;
		last.current = { order, collapsed, at };
		if (!before || before.order === order || before.collapsed !== collapsed) return;
		if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
		for (const tile of tiles) {
			const from = before.at.get(tile.dataset.itemId ?? "");
			const to = at.get(tile.dataset.itemId ?? "");
			if (!from || !to || (from.x === to.x && from.y === to.y)) continue;
			tile.animate([{ transform: `translate(${from.x - to.x}px, ${from.y - to.y}px)` }, { transform: "none" }], {
				duration: 220,
				easing: "cubic-bezier(0.23, 1, 0.32, 1)",
			});
		}
	});
	return (
		<div className="kb-pins-wrap" data-open={open ? "" : undefined}>
			<div className="kb-pins-wrap__inner">
				<div
					ref={ref}
					className={collapsed ? "kb-pins kb-pins--rail" : "kb-pins"}
					data-pin-drop="pins"
					data-empty={empty ? "" : undefined}
					data-armed={armed ? "" : undefined}
					data-over={over ? "" : undefined}
					aria-label="Pinned"
					role="group"
				>
					{empty ? (
						<span className="kb-pins__hint">
							{collapsed ? <Pin size={16} aria-label="Drag here to pin" /> : "Drag here to pin"}
						</span>
					) : (
						children
					)}
				</div>
			</div>
		</div>
	);
}

function itemLink(item: Item, active: boolean) {
	return {
		"aria-description": item.needsYou ? "Needs you" : item.unread > 0 ? `${item.unread} unread` : undefined,
		href: isGroup(item) ? `/groups/${encodeURIComponent(item.id)}` : `/bots/${encodeURIComponent(item.id)}`,
		"aria-current": active ? ("page" as const) : undefined,
		onClick: (event: MouseEvent<HTMLAnchorElement>) => {
			if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
			event.preventDefault();
			navigate(isGroup(item) ? { name: "group", groupId: item.id } : { name: "bot", botId: item.id, pane: "closed" });
		},
	};
}

function dragAttrs(item: Item, ctx: ItemContext) {
	return {
		"data-item-id": item.id,
		"data-away": ctx.drag?.item.id === item.id ? "" : undefined,
		"data-landing": ctx.landing === item.id ? "" : undefined,
	};
}

function useLiveState(bot: Bot | undefined, active: boolean) {
	const view = useConversation(active && bot ? { botId: bot.id } : undefined);
	const live = (view && threadState(view)) ?? (bot?.status === "working" && !bot.needsYou ? "working" : undefined);
	return live === "thinking" ? "working" : live;
}

function ItemAvatar({
	item,
	bots,
	size,
	state,
}: {
	item: Item;
	bots: ReadonlyMap<string, Bot>;
	size: number;
	state?: ReturnType<typeof useLiveState>;
}) {
	return isGroup(item) ? (
		<GroupAvatar members={item.memberIds.map((id) => bots.get(id)).filter((b) => b !== undefined)} size={size} />
	) : (
		<BotAvatar bot={item} size={size} state={state} />
	);
}

function AvatarMark({ item }: { item: Item }) {
	if (item.needsYou)
		return <span className="kb-avatar-dot" data-testid="needs-you" role="img" aria-label="Needs you" />;
	if (item.unread > 0) return <span className="kb-avatar-dot" role="img" aria-label={`${item.unread} unread`} />;
	return isGroup(item) ? null : <StarBadge of={item} />;
}

function ignoreThisRelease(): void {
	const over = new AbortController();
	const end = () => over.abort();
	const { signal } = over;
	window.addEventListener("pointerup", (release) => (release.preventDefault(), end()), { capture: true, signal });
	for (const kind of ["pointerdown", "pointercancel"]) window.addEventListener(kind, end, { capture: true, signal });
	window.addEventListener("blur", end, { signal });
}

function openOnRightClick(event: MouseEvent, open: (is: boolean) => void): void {
	event.preventDefault();
	if (event.buttons !== 0) ignoreThisRelease();
	open(true);
}

function PinTile({ item, ctx }: { item: Item; ctx: ItemContext }) {
	const active = item.id === ctx.activeId;
	const state = useLiveState(isGroup(item) ? undefined : item, active);
	const [menu, setMenu] = useState(false);
	return (
		<div className="kb-pin-tile-wrap" {...dragAttrs(item, ctx)}>
			<a
				className="kb-pin-tile"
				aria-label={item.name}
				{...itemLink(item, active)}
				{...ctx.bind(item, "pins")}
				onContextMenu={isGroup(item) ? undefined : (event) => openOnRightClick(event, setMenu)}
			>
				<span className="kb-pin-tile__avatar" data-avatar-box="">
					<ItemAvatar item={item} bots={ctx.bots} size={44} state={state} />
					<AvatarMark item={item} />
				</span>
				<span className="kb-pin-tile__name">{item.name}</span>
			</a>
			{!isGroup(item) && (
				<BotMenu
					bot={item}
					sections={ctx.sections}
					open={menu}
					onOpenChange={setMenu}
					trigger={
						<button type="button" className="kb-pin-tile__more" aria-label={`${item.name} actions`}>
							<MoreHorizontal size={14} />
						</button>
					}
				/>
			)}
		</div>
	);
}

function RailItem({ item, from, ctx }: { item: Item; from: DropArea; ctx: ItemContext }) {
	const active = item.id === ctx.activeId;
	const state = useLiveState(isGroup(item) ? undefined : item, active);
	const [menu, setMenu] = useState(false);
	const [card, setCard] = useState(false);
	const link = useRef<HTMLAnchorElement>(null);
	const layer = useLayer();
	const preview = isGroup(item) ? item.preview && previewLine(item.preview) : item.preview || item.purpose;
	return (
		<div className="kb-rail-item-wrap" {...dragAttrs(item, ctx)}>
			<TooltipPrimitive.Root open={card} onOpenChange={setCard}>
				<TooltipPrimitive.Trigger asChild onFocus={openOnlyByKeyboard}>
					<a
						ref={link}
						className="kb-rail-item"
						aria-label={item.name}
						data-ref="sidebar-row"
						{...itemLink(item, active)}
						{...ctx.bind(item, from)}
						onContextMenu={isGroup(item) ? undefined : (event) => openOnRightClick(event, setMenu)}
					>
						<span className="kb-rail-item__avatar" data-avatar-box="">
							<ItemAvatar item={item} bots={ctx.bots} size={36} state={state} />
							<AvatarMark item={item} />
						</span>
					</a>
				</TooltipPrimitive.Trigger>
				<TooltipPrimitive.Portal container={layer}>
					<TooltipPrimitive.Content
						className="kb-rail-card"
						side="right"
						align="start"
						sideOffset={10}
						collisionPadding={8}
					>
						<span className="kb-rail-card__title">
							<ItemAvatar item={item} bots={ctx.bots} size={16} />
							<span className="kb-rail-card__name">{item.name}</span>
						</span>
						{preview && <span className="kb-rail-card__preview">{preview}</span>}
					</TooltipPrimitive.Content>
				</TooltipPrimitive.Portal>
			</TooltipPrimitive.Root>
			{!isGroup(item) && (
				<BotMenu
					bot={item}
					sections={ctx.sections}
					open={menu}
					onOpenChange={setMenu}
					side="right"
					align="start"
					trigger={
						<span
							className="kb-rail-item__anchor"
							aria-hidden
							tabIndex={-1}
							onFocus={() => link.current?.focus({ preventScroll: true })}
						/>
					}
				/>
			)}
		</div>
	);
}

function RailTips({ enabled, children }: { enabled: boolean; children: ReactNode }) {
	return enabled ? (
		// Not hoverable: a card is taller than an item, so its grace area would cover the next avatar and keep the first
		// card open while the pointer moves down the rail.
		<TooltipPrimitive.Provider delayDuration={350} skipDelayDuration={400} disableHoverableContent>
			{children}
		</TooltipPrimitive.Provider>
	) : (
		<TooltipPrimitive.Provider delayDuration={1e9} disableHoverableContent>
			{children}
		</TooltipPrimitive.Provider>
	);
}

function ScrollList({
	listRef,
	collapsed,
	children,
}: {
	listRef: RefObject<HTMLDivElement | null>;
	collapsed: boolean;
	children: ReactNode;
}) {
	const [scrolled, setScrolled] = useState(false);
	const [more, setMore] = useState(false);
	const measure = (list: HTMLElement) => {
		setScrolled(list.scrollTop > SCROLL_TOP_AFTER);
		setMore(list.scrollHeight - list.scrollTop - list.clientHeight > 1);
	};
	useLayoutMeasure(
		listRef,
		(list) => {
			const observer = new ResizeObserver(() => measure(list));
			observer.observe(list);
			if (list.firstElementChild) observer.observe(list.firstElementChild);
			return () => observer.disconnect();
		},
		[],
	);
	return (
		<div className="kb-sidebar__list-wrap">
			<div
				ref={listRef}
				className="kb-sidebar__list"
				role="region"
				aria-label="Bot list"
				data-scrolled={collapsed && scrolled ? "" : undefined}
				data-more={more ? "" : undefined}
				onScroll={(event) => measure(event.currentTarget)}
			>
				{children}
			</div>
			{collapsed && scrolled && (
				<button
					type="button"
					className="kb-rail-top"
					aria-label="Scroll to top"
					onClick={() => listRef.current?.scrollTo({ top: 0, behavior: "smooth" })}
				>
					<ArrowUp size={16} strokeWidth={2} />
				</button>
			)}
		</div>
	);
}

const SCROLL_TOP_AFTER = 120;

function BotMenu({
	bot,
	sections,
	trigger,
	open,
	onOpenChange,
	side,
	align = "end",
}: {
	bot: Bot;
	sections: Section[];
	trigger: ReactElement;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	side?: "right";
	align?: "start" | "end";
}) {
	const store = useStore();
	const toast = useToast();
	const route = useRoute();
	const patch = async (update: Promise<Bot>, failed: string): Promise<Bot | undefined> => {
		let next: Bot;
		try {
			next = await update;
		} catch {
			toast({ text: failed, detail: "Try again.", tone: "error", bot });
			return undefined;
		}
		store.set<BotList>(BOTS, (list) => list && { ...list, bots: list.bots.map((b) => (b.id === next.id ? next : b)) });
		store.reload(BOTS);
		store.reload(ARCHIVED_BOTS);
		return next;
	};
	const mark = async (unread: boolean) => {
		const open = route.name === "bot" && route.botId === bot.id;
		if (open) store.set<string>(KEPT_UNREAD, () => (unread ? bot.id : undefined));
		const done = await patch(
			store.markUnread(bot.id, unread),
			`Couldn't mark ${bot.name} ${unread ? "unread" : "read"}`,
		);
		if (open && !done) store.set<string>(KEPT_UNREAD, () => undefined);
	};
	const moveTo = async (sectionId: string | undefined) => {
		const next = sections.map((s) => ({
			...s,
			itemIds: s.itemIds.filter((id) => id !== bot.id).concat(s.id === sectionId ? [bot.id] : []),
		}));
		const { sections: saved } = await store.api.setSections({ sections: next });
		store.set<BotList>(BOTS, (list) => list && { ...list, sections: saved });
	};
	const moveToNew = async (id: string, name: string) => {
		const { sections: saved } = await answerInTime(
			store.api.setSections({ sections: withSection(sections, id, name, bot.id) }),
			() => store.reload(BOTS),
		);
		store.set<BotList>(BOTS, (list) => list && { ...list, sections: saved });
	};
	const [naming, setNaming] = useState<"rename" | { section: string }>();
	const [copying, setCopying] = useState(false);
	const duplicate = async () => {
		setCopying(true);
		try {
			const copy = await store.api.duplicateBot({ botId: bot.id });
			store.reload(BOTS);
			navigate({ name: "bot", botId: copy.id, pane: "closed" });
		} catch {
			toast({ text: `Couldn't duplicate ${bot.name}`, detail: "Try again.", tone: "error", bot });
		} finally {
			setCopying(false);
		}
	};
	const inSection = sections.find((s) => s.itemIds.includes(bot.id));
	return (
		<>
			{naming === "rename" && (
				<NameDialog
					title={`Rename ${bot.name}`}
					label="Name"
					initial={bot.name}
					action="Rename"
					onSave={async (name) => {
						const next = await answerInTime(store.api.updateBot({ botId: bot.id, name }), () => store.reload(BOTS));
						store.set<BotList>(
							BOTS,
							(list) => list && { ...list, bots: list.bots.map((b) => (b.id === next.id ? next : b)) },
						);
					}}
					onClose={() => setNaming(undefined)}
				/>
			)}
			{typeof naming === "object" && (
				<NameDialog
					title="New section"
					label="Section name"
					action={`Move ${bot.name} there`}
					onSave={(name) => moveToNew(naming.section, name)}
					onClose={() => setNaming(undefined)}
				/>
			)}
			<Menu
				label={`${bot.name} actions`}
				align={align}
				side={side}
				open={open}
				onOpenChange={onOpenChange}
				trigger={trigger}
			>
				<MenuItem
					icon={bot.pinned ? <PinOff size={14} /> : <Pin size={14} />}
					onSelect={() =>
						void patch(
							store.api.updateBot({ botId: bot.id, pinned: !bot.pinned }),
							`Couldn't ${bot.pinned ? "unpin" : "pin"} ${bot.name}`,
						)
					}
				>
					{bot.pinned ? "Unpin" : "Pin"}
				</MenuItem>
				<MenuItem icon={<Inbox size={14} />} onSelect={() => void mark(bot.unread === 0)}>
					{bot.unread === 0 ? "Mark unread" : "Mark read"}
				</MenuItem>
				<MenuItem icon={<Pencil size={14} />} onSelect={() => setNaming("rename")}>
					Rename
				</MenuItem>
				{!bot.archived && (
					<MenuSub icon={<FolderOpen size={14} />} label="Move to section">
						{sections.map((section) => (
							<MenuItem
								key={section.id}
								icon={<FileText size={14} />}
								disabled={section.id === inSection?.id}
								onSelect={() => void moveTo(section.id)}
							>
								{section.name}
							</MenuItem>
						))}
						{sections.length > 0 && <MenuSeparator />}
						<MenuItem
							icon={<FolderPlus size={14} />}
							onSelect={() => setNaming({ section: `section-${crypto.randomUUID()}` })}
						>
							New section…
						</MenuItem>
						{inSection && (
							<MenuItem icon={<Undo2 size={14} />} onSelect={() => void moveTo(undefined)}>
								Remove from {inSection.name}
							</MenuItem>
						)}
					</MenuSub>
				)}
				<MenuItem
					icon={<Settings2 size={14} />}
					opensView
					onSelect={() => navigate(`/bots/${encodeURIComponent(bot.id)}/settings`)}
				>
					Settings
				</MenuItem>
				<MenuItem
					icon={<Users size={14} />}
					opensView
					onSelect={() => navigate(`/groups/new?with=${encodeURIComponent(bot.id)}`)}
				>
					New group with {bot.name}
				</MenuItem>
				<MenuItem icon={<Copy size={14} />} disabled={copying} onSelect={() => void duplicate()}>
					{copying ? "Duplicating…" : "Duplicate"}
				</MenuItem>
				<MenuSeparator />
				{!bot.archived &&
					(bot.paused ? (
						<MenuItem
							icon={<Play size={14} />}
							onSelect={() => void patch(store.api.resumeBot({ botId: bot.id }), `${bot.name} did not resume`)}
						>
							Resume
						</MenuItem>
					) : (
						<MenuItem
							icon={<Pause size={14} />}
							onSelect={async () => {
								if (!(await patch(store.api.pauseBot({ botId: bot.id }), `${bot.name} did not pause`))) return;
								toast({
									text: `${bot.name} paused`,
									detail: "Nothing new starts until you resume it.",
									bot,
									mood: "sleeping",
									action: {
										label: "Resume",
										onAction: () => void patch(store.api.resumeBot({ botId: bot.id }), `${bot.name} did not resume`),
									},
								});
							}}
						>
							Pause
						</MenuItem>
					))}
				<MenuItem
					icon={<Download size={14} />}
					onSelect={() =>
						void exportChat(store, bot).catch(() =>
							toast({ text: `${bot.name}'s chat was not exported`, bot, mood: "drowsy" }),
						)
					}
				>
					Export as Markdown
				</MenuItem>
				{!bot.archived && (
					<MenuItem
						icon={<Eraser size={14} />}
						onSelect={() => navigate(`/bots/${encodeURIComponent(bot.id)}?clear=1`)}
					>
						Clear chat…
					</MenuItem>
				)}
				{bot.archived ? (
					<MenuItem
						icon={<Undo2 size={14} />}
						onSelect={() => void patch(store.api.restoreBot({ botId: bot.id }), `${bot.name} was not restored`)}
					>
						Restore
					</MenuItem>
				) : (
					<MenuItem
						icon={<Archive size={14} />}
						onSelect={async () => {
							if (!(await patch(store.api.archiveBot({ botId: bot.id }), `${bot.name} was not archived`))) return;
							if (route.name === "bot" && route.botId === bot.id) navigate("/");
							toast({
								text: `${bot.name} archived`,
								bot,
								mood: "drowsy",
								action: {
									label: "Undo",
									onAction: () => void patch(store.api.restoreBot({ botId: bot.id }), `${bot.name} was not restored`),
								},
							});
						}}
					>
						Archive
					</MenuItem>
				)}
			</Menu>
		</>
	);
}

async function exportChat(store: ReturnType<typeof useStore>, bot: Bot): Promise<void> {
	const entries: Parameters<typeof chatMarkdown>[1][number][] = [];
	let before: string | undefined;
	for (let page = 0; page < 40; page++) {
		const view = await store.api.getHistory({ botId: bot.id, limit: 500, ...(before ? { before } : {}) });
		entries.unshift(...view.entries);
		if (!view.hasEarlier || view.entries.length === 0) break;
		before = view.entries[0]!.id;
	}
	const text = chatMarkdown(bot, entries, { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
	const url = URL.createObjectURL(new Blob([text], { type: "text/markdown" }));
	const link = document.createElement("a");
	link.download = exportFileName(bot);
	link.href = url;
	link.click();
	URL.revokeObjectURL(url);
}

function BotRow({ bot, ctx }: { bot: Bot; ctx: ItemContext }) {
	const active = bot.id === ctx.activeId;
	const state = useLiveState(bot, active);
	const [menu, setMenu] = useState(false);
	return (
		<div className="kb-row-wrap" style={{ position: "relative" }} {...dragAttrs(bot, ctx)}>
			<a
				className="kb-row"
				aria-label={bot.main ? `${bot.name}, Main Bot` : bot.manager ? `${bot.name}, Chief of Staff` : bot.name}
				data-ref="sidebar-row"
				{...itemLink(bot, active)}
				{...ctx.bind(bot, "list")}
				onContextMenu={(event) => openOnRightClick(event, setMenu)}
			>
				<span className="kb-row__avatar" data-ref="row-avatar" data-avatar-box="">
					<BotAvatar bot={bot} size={36} pointerArea=".kb-row-wrap" state={state} />
					<StarBadge of={bot} data-ref="row-badge" />
				</span>
				<span className="kb-row__body">
					<span className="kb-row__title">
						<span className="kb-row__name" data-ref="row-name">
							{bot.name}
						</span>
						{bot.pinned && <Pin size={12} color="var(--kb-color-text-tertiary)" aria-label="Pinned" />}
						{bot.paused && <Pause size={12} color="var(--kb-color-text-tertiary)" aria-label="Paused" />}
					</span>
					<span className="kb-row__preview-row">
						<span className="kb-row__preview" data-ref="row-preview">
							{bot.preview || greetingLine(bot)}
						</span>
						{bot.needsYou ? (
							<span className="kb-row__needs-you" data-testid="needs-you" role="img" aria-label="Needs you" />
						) : bot.unread > 0 ? (
							<span className="kb-row__unread" aria-label={`${bot.unread} unread`}>
								{bot.unread}
							</span>
						) : null}
					</span>
				</span>
			</a>
			<BotMenu
				bot={bot}
				sections={ctx.sections}
				open={menu}
				onOpenChange={setMenu}
				trigger={
					<button
						type="button"
						className="kb-row__more kb-icon-button kb-icon-button--ghost"
						aria-label={`${bot.name} actions`}
						style={{ width: 28, height: 28 }}
					>
						<MoreHorizontal size={16} />
					</button>
				}
			/>
		</div>
	);
}

function GroupRow({ group, ctx }: { group: Group; ctx: ItemContext }) {
	return (
		<a
			className="kb-row"
			aria-label={`${group.name}, group of ${group.memberIds.length} bots`}
			{...itemLink(group, group.id === ctx.activeId)}
			{...ctx.bind(group, "list")}
			{...dragAttrs(group, ctx)}
		>
			<span className="kb-row__avatar" data-avatar-box="">
				<ItemAvatar item={group} bots={ctx.bots} size={36} />
			</span>
			<span className="kb-row__body">
				<span className="kb-row__title">
					<span className="kb-row__name">{group.name}</span>
					{group.pinned && <Pin size={12} color="var(--kb-color-text-tertiary)" aria-label="Pinned" />}
				</span>
				<span className="kb-row__preview-row">
					{group.preview && <span className="kb-row__preview">{previewLine(group.preview)}</span>}
					{group.needsYou ? (
						<span className="kb-row__needs-you" data-testid="needs-you" role="img" aria-label="Needs you" />
					) : group.unread > 0 ? (
						<span className="kb-row__unread" aria-label={`${group.unread} unread`}>
							{group.unread}
						</span>
					) : null}
				</span>
			</span>
		</a>
	);
}

function Footer({ collapsed }: { collapsed: boolean }) {
	const { data: account } = useResource("account", (api) => api.getAccount({}));
	const { data: catalog } = useResource("catalog", (api) => api.listCatalog({}));
	const entries = catalog?.entries ?? [];
	const isConnected = (entry: (typeof entries)[number]) => entry.connection?.status === "connected";
	const shown = [...entries.filter(isConnected), ...entries.filter((entry) => !isConnected(entry))].slice(0, 3);
	const ended = useResource(ENDED_APPS, (api) => api.countEndedApps({})).data?.apps;
	const initial = account ? (account.name || account.email || "?").slice(0, 1).toUpperCase() : "";
	const { data: billing } = useResource("billing", (api) => api.getBilling({}));
	const used = billing?.computerHours.used ?? 0;
	const included = billing?.computerHours.included ?? 0;
	const percent = included ? Math.min(100, Math.round((used / included) * 100)) : 0;
	const planLabel = billing?.plan === "trial" ? "Trial" : billing?.plan === "active" ? "HeyGofer plan" : "No plan";
	const [mobile, setMobile] = useState(false);
	const desktop = useDesktopHost();
	const canSignOut = usePlatform() === "web" || desktop !== undefined;
	const signOut = useSignOut();
	return (
		<div className="kb-sidebar__footer" data-ref="sidebar-footer">
			{account && !account.name && (
				<div hidden={collapsed}>
					<button
						type="button"
						className="kb-account-name"
						data-ref="account-name"
						onClick={() => navigate({ name: "settings", section: "account" })}
					>
						<span className="kb-account-name__text--empty">Enter your name</span>
						<span className="kb-account-name__icon" aria-hidden>
							<SquarePen size={14} strokeWidth={1.75} />
						</span>
					</button>
				</div>
			)}
			<div className="kb-sidebar__account-row">
				{collapsed && (
					<>
						<IconButton
							label="New bot"
							variant="ghost"
							icon={<Plus size={18} strokeWidth={1.75} />}
							onClick={() => navigate({ name: "new", tab: "create" })}
						/>
						<IconButton
							label="Connect apps"
							variant="ghost"
							icon={<LayoutGridPlus size={18} strokeWidth={1.75} />}
							onClick={() => navigate({ name: "connectors" })}
						/>
					</>
				)}
				<Menu
					label="Account"
					side="top"
					className="kb-account-menu"
					trigger={
						<button
							type="button"
							className="kb-account-avatar"
							aria-label="Open account menu"
							data-ref="account-avatar"
						>
							<span className="kb-account-avatar__disc">{initial}</span>
						</button>
					}
				>
					<MenuItem
						icon={<Gauge size={14} />}
						hint={
							<>
								{!billing ? null : included > 0 ? `${percent}% used` : `${Math.round(used * 10) / 10} h used`}{" "}
								<ChevronRight size={14} />
							</>
						}
						onSelect={() => navigate({ name: "settings", section: "usage" })}
					>
						{billing ? planLabel : "Plan and usage"}
					</MenuItem>
					<MenuItem icon={<Settings size={14} />} onSelect={() => navigate({ name: "settings", section: "account" })}>
						Settings
					</MenuItem>
					<MenuSub icon={<BookOpen size={14} />} label="Support">
						<MenuItem onSelect={() => window.open("https://heygofer.app/docs", "_blank", "noopener")}>
							Help center
						</MenuItem>
						<MenuItem onSelect={() => window.open("https://heygofer.app/changelog", "_blank", "noopener")}>
							What's new
						</MenuItem>
						<MenuItem icon={<Smartphone size={14} />} onSelect={() => setMobile(true)}>
							Get HeyGofer for mobile
						</MenuItem>
					</MenuSub>
					{canSignOut && <MenuSeparator />}
					{canSignOut && (
						<MenuItem icon={<LogOut size={14} />} onSelect={() => void signOut()}>
							Log out
						</MenuItem>
					)}
				</Menu>
				{!collapsed && (
					<button
						type="button"
						className="kb-connect-apps"
						aria-label="Connect apps"
						aria-description={ended ? `${ended} ${ended === 1 ? "needs" : "need"} attention` : undefined}
						data-ref="connect-apps"
						data-attention={ended ? "" : undefined}
						onClick={() => navigate({ name: "connectors" })}
					>
						<span className="kb-connect-apps__label">Connect apps</span>
						<span className="kb-app-logos" aria-hidden>
							{shown.map((entry) => (
								<span key={entry.id} className="kb-app-logo">
									<AppTile entry={entry} size={16} />
								</span>
							))}
						</span>
					</button>
				)}
				{mobile && <MobileApp onClose={() => setMobile(false)} />}
			</div>
		</div>
	);
}

const WIDTH_KEY = "kb.sidebarWidth";
const COLLAPSED_KEY = "kb.sidebarCollapsed";
const DEFAULT_WIDTH = 280;
const MIN_WIDTH = 220;
const MAX_WIDTH = 420;
const RAIL_WIDTH = 80;
const COLLAPSE_BELOW = 160;

const FOLD_MS = 280;
const FOLD_EASE = "cubic-bezier(0.32, 0.72, 0, 1)";

interface SidebarLayout {
	width: number;
	collapsed: boolean;
	folding: boolean;
	setWidth: (width: number) => void;
	setCollapsed: (collapsed: boolean) => void;
}

function useSidebarLayout(): SidebarLayout {
	const [width, setWidth] = useState(() => clampWidth(Number(readSetting(WIDTH_KEY)) || DEFAULT_WIDTH));
	const [collapsed, setCollapsed] = useState(() => readSetting(COLLAPSED_KEY) === "1");
	const [folding, setFolding] = useState(false);
	const before = useRef<Map<string, DOMRect>>(undefined);
	const page = typeof document === "undefined" ? null : document.documentElement;
	useLayoutMeasure(
		page,
		(root) => root.style.setProperty("--kb-layout-sidebar", `${collapsed ? RAIL_WIDTH : width}px`),
		[width, collapsed],
	);
	useLayoutMeasure(page, () => {
		const from = before.current;
		before.current = undefined;
		if (!from) return;
		glideAvatars(from);
		// The fold ends when the column's transition does; with none (reduced motion, a phone's drawer), at once. Reading
		// the style starts the transition now, so it can be found and awaited.
		const shell = document.querySelector(".kb-shell");
		if (shell) void getComputedStyle(shell).gridTemplateColumns;
		const column = shell
			?.getAnimations()
			.find((a) => a instanceof CSSTransition && a.transitionProperty === "grid-template-columns");
		let live = true;
		const end = () => live && setFolding(false);
		void (column?.finished ?? Promise.resolve()).then(end, end);
		return () => {
			live = false;
		};
	}, [collapsed]);
	return useMemo(
		() => ({
			width,
			collapsed,
			folding,
			setWidth: (next) => {
				const clamped = clampWidth(next);
				setWidth(clamped);
				writeSetting(WIDTH_KEY, String(clamped));
			},
			setCollapsed: (next) => {
				before.current = avatarRects();
				setFolding(true);
				setCollapsed(next);
				writeSetting(COLLAPSED_KEY, next ? "1" : "0");
			},
		}),
		[width, collapsed, folding],
	);
}

function avatarRects(): Map<string, DOMRect> {
	const rects = new Map<string, DOMRect>();
	for (const item of document.querySelectorAll<HTMLElement>(".kb-sidebar [data-item-id]")) {
		const avatar = item.querySelector("[data-avatar-box]");
		if (avatar) rects.set(item.dataset.itemId ?? "", avatar.getBoundingClientRect());
	}
	return rects;
}

function glideAvatars(from: Map<string, DOMRect>): void {
	if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
	for (const item of document.querySelectorAll<HTMLElement>(".kb-sidebar [data-item-id]")) {
		const avatar = item.querySelector<HTMLElement>("[data-avatar-box]");
		const was = from.get(item.dataset.itemId ?? "");
		if (!avatar || !was) continue;
		const now = avatar.getBoundingClientRect();
		const dx = was.left - now.left;
		const dy = was.top - now.top;
		if (Math.abs(dy) > 480) continue;
		avatar.animate(
			[
				{ transformOrigin: "0 0", transform: `translate(${dx}px, ${dy}px) scale(${was.width / now.width})` },
				{ transformOrigin: "0 0", transform: "none" },
			],
			{ duration: FOLD_MS, easing: FOLD_EASE },
		);
	}
}

const clampWidth = (width: number) => Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, width)));

function readSetting(key: string): string | null {
	try {
		return localStorage.getItem(key);
	} catch {
		return null;
	}
}

function writeSetting(key: string, value: string): void {
	try {
		localStorage.setItem(key, value);
	} catch {}
}

function ResizeHandle({ layout }: { layout: SidebarLayout }) {
	const { width, collapsed, setWidth, setCollapsed } = layout;
	const start = (event: PointerEvent<HTMLDivElement>) => {
		const startX = event.clientX;
		const startWidth = collapsed ? RAIL_WIDTH : width;
		let folded = collapsed;
		event.currentTarget.setPointerCapture(event.pointerId);
		const move = (e: globalThis.PointerEvent) => {
			const next = startWidth + e.clientX - startX;
			if (next < COLLAPSE_BELOW !== folded) {
				folded = next < COLLAPSE_BELOW;
				setCollapsed(folded);
			}
			if (!folded) setWidth(next);
		};
		const up = () => {
			window.removeEventListener("pointermove", move);
			window.removeEventListener("pointerup", up);
		};
		window.addEventListener("pointermove", move);
		window.addEventListener("pointerup", up);
	};
	const nudge = (event: KeyboardEvent<HTMLDivElement>) => {
		const step = event.key === "ArrowLeft" ? -16 : event.key === "ArrowRight" ? 16 : 0;
		if (!step) return;
		event.preventDefault();
		if (collapsed) {
			if (step > 0) setCollapsed(false);
		} else if (width + step < MIN_WIDTH) setCollapsed(true);
		else setWidth(width + step);
	};
	return (
		<div
			className="kb-sidebar__resize"
			role="separator"
			aria-orientation="vertical"
			aria-label="Resize sidebar"
			aria-valuenow={collapsed ? RAIL_WIDTH : width}
			aria-valuemin={RAIL_WIDTH}
			aria-valuemax={MAX_WIDTH}
			tabIndex={0}
			data-ref="resize-handle"
			onPointerDown={start}
			onKeyDown={nudge}
			onDoubleClick={() => {
				if (collapsed) setCollapsed(false);
				setWidth(DEFAULT_WIDTH);
			}}
		/>
	);
}

const FOLDED_KEY = "kb-sidebar-folded";

function readFolded(): ReadonlySet<string> {
	try {
		const kept = JSON.parse(localStorage.getItem(FOLDED_KEY) ?? "[]") as unknown;
		return new Set(Array.isArray(kept) ? kept.filter((id): id is string => typeof id === "string") : []);
	} catch {
		return new Set();
	}
}
