import {
	FileText,
	Hash,
	Inbox,
	Keyboard,
	MessageSquare,
	Plug,
	Plus,
	Repeat,
	Search,
	Sparkles,
	Users,
} from "../primitives/icons/index.ts";
import { Dialog as DialogPrimitive } from "radix-ui";
import { type ReactNode, useMemo, useRef, useState } from "react";
import { BotAvatar } from "../primitives/avatar/BotAvatar.tsx";
import { closeTopEscapeLayer, useEscapeLayer } from "../framework/escape.ts";
import { isSearchKey, searchKeyWasPressed } from "../framework/early-search.ts";
import { useTopLayer } from "../framework/layer.tsx";
import { useReturnFocus } from "../framework/return-focus.ts";
import { SETTINGS_NAV } from "./SettingsDialog.tsx";
import { useBots } from "../client/store.ts";
import { navigate, type Route, useRoute } from "../framework/routes.ts";
import { type Hit, useSearch } from "./Search.tsx";
import { Shortcuts } from "./Shortcuts.tsx";
import { useDerivedState, useEventListener, usePointerMoved, usePromise, pageWindow } from "../framework/hooks.ts";

export interface CommandKProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
}

interface Row {
	key: string;
	title: string;
	detail?: string;
	type: string;
	lead: ReactNode;
	run: () => void;
}

const TYPES: Record<Hit["kind"], string> = {
	bot: "Bot",
	group: "Group",
	message: "Message",
	page: "Page",
	routine: "Routine",
	skill: "Skill",
};

const NONE_AMONG_NEWEST = "Nothing in your newest messages. Add a word to find an older one.";
const NO_WORD = "Your messages were not searched. Type a word of two letters or more.";

export function CommandK({ open, onOpenChange }: CommandKProps) {
	const [query, setQuery] = useDerivedState("", [open]);
	const [selected, setSelected] = useDerivedState(0, [query]);
	const [shortcuts, setShortcuts] = useState(false);
	const { hits, moreMessages, messagesSearched, noWord, searching, failed, retry } = useSearch(query);
	const route = useRoute();
	const layer = useTopLayer(open);
	const returnFocus = useReturnFocus(open, layer);
	const close = () => onOpenChange(false);
	useEscapeLayer(close, open);
	const pointerMoved = usePointerMoved();
	const choice = useRef<() => void>(undefined);
	const field = useRef<HTMLInputElement>(null);
	const go = (to: Route) => () => navigate(to);
	const actions = useMemo<Row[]>(() => {
		const action = (key: string, title: string, icon: ReactNode, run: () => void, detail?: string): Row => ({
			key: `action:${key}`,
			title,
			detail,
			type: "Action",
			lead: <span className="kb-palette__tile">{icon}</span>,
			run,
		});
		const botId = route.name === "bot" ? route.botId : undefined;
		return [
			action("new-bot", "New bot", <Plus size={12} />, go({ name: "new", tab: "create" })),
			action("new-group", "New group chat", <Users size={12} />, go({ name: "group", groupId: "new" })),
			action("shortcuts", "Keyboard shortcuts", <Keyboard size={12} />, () => setShortcuts(true), "Help"),
			...SETTINGS_NAV.map((item) =>
				action(
					`settings-${item.id}`,
					`Settings: ${item.label}`,
					item.icon,
					go(item.id === "activity" ? { name: "activity" } : { name: "settings", section: item.id }),
					"Settings",
				),
			),
			action("inbox", "Inbox", <Inbox size={12} />, go({ name: "inbox" }), "Go to"),
			action("pages", "Pages", <FileText size={12} />, go({ name: "pages" }), "Go to"),
			action("routines", "Routines", <Repeat size={12} />, go({ name: "routines" }), "Go to"),
			action("skills", "Skills", <Sparkles size={12} />, go({ name: "skills" }), "Go to"),
			action("connectors", "Connect apps", <Plug size={12} />, go({ name: "connectors" }), "Go to"),
			...(botId
				? [action("new-routine", "New routine", <Repeat size={12} />, go({ name: "bot", botId, pane: "routine-new" }))]
				: []),
		];
	}, [route]);
	const needle = query.trim().toLowerCase();
	const rows: Row[] = [
		...hits.map((hit) => ({
			key: hit.key,
			title: hit.title,
			detail: hit.snippet,
			type: TYPES[hit.kind],
			lead: <HitLead hit={hit} />,
			run: () => navigate(hit.route),
		})),
		...actions.filter((row) => !needle || row.title.toLowerCase().includes(needle)),
	];
	const move = (to: number) => {
		setSelected(to);
		document.getElementById(`kb-hit-${to}`)?.scrollIntoView({ block: "nearest" });
	};
	const run = (row: Row | undefined) => {
		if (!row) return;
		choice.current = row.run;
		close();
	};
	return (
		<>
			<DialogPrimitive.Root open={open && layer !== undefined} onOpenChange={onOpenChange}>
				<DialogPrimitive.Portal container={layer}>
					<DialogPrimitive.Overlay className="kb-dialog-scrim" />
					<DialogPrimitive.Content
						className="kb-dialog kb-palette"
						aria-describedby={undefined}
						data-ref="search-dialog"
						onEscapeKeyDown={(event) => {
							event.preventDefault();
							closeTopEscapeLayer(event);
						}}
						onCloseAutoFocus={(event) => {
							returnFocus(event);
							const chosen = choice.current;
							choice.current = undefined;
							chosen?.();
						}}
					>
						<DialogPrimitive.Title className="kb-visually-hidden">Search</DialogPrimitive.Title>
						<div className="kb-palette__head">
							<span className="kb-palette__icon" aria-hidden>
								<Search size={16} />
							</span>
							<input
								ref={field}
								className="kb-palette__input"
								placeholder="Search"
								aria-label="Search"
								role="combobox"
								aria-expanded
								aria-controls="kb-palette-results"
								aria-activedescendant={rows[selected] ? `kb-hit-${selected}` : undefined}
								value={query}
								onChange={(event) => setQuery(event.target.value)}
								onKeyDown={(event) => {
									if (event.key === "ArrowDown") {
										event.preventDefault();
										move(Math.max(0, Math.min(rows.length - 1, selected + 1)));
									} else if (event.key === "ArrowUp") {
										event.preventDefault();
										move(Math.max(0, selected - 1));
									} else if (event.key === "Enter") {
										event.preventDefault();
										run(rows[selected]);
									}
								}}
								data-ref="search-input"
							/>
						</div>
						{(failed || messagesSearched) && (
							<div className="kb-palette__empty" role={messagesSearched === "part" ? "status" : "alert"}>
								{failed
									? "Could not search your messages, pages and skills."
									: messagesSearched === "none"
										? "Could not search your messages."
										: "Some old messages are still being prepared for search."}{" "}
								<button
									type="button"
									className="kb-link-button"
									onClick={() => {
										field.current?.focus();
										retry();
									}}
								>
									Try again
								</button>
							</div>
						)}
						{rows.length === 0 ? (
							!failed &&
							!messagesSearched && (
								<div className="kb-palette__empty">
									{searching ? "Searching…" : noWord ? NO_WORD : moreMessages ? NONE_AMONG_NEWEST : "Nothing matches"}
								</div>
							)
						) : (
							<div className="kb-palette__results" id="kb-palette-results" role="listbox" aria-label="Results">
								{rows.map((row, i) => (
									<button
										key={row.key}
										type="button"
										id={`kb-hit-${i}`}
										className="kb-palette__result"
										role="option"
										aria-selected={i === selected}
										tabIndex={-1}
										onMouseMove={() => pointerMoved() && setSelected(i)}
										onClick={() => run(row)}
									>
										<span className="kb-palette__lead">{row.lead}</span>
										<span className="kb-palette__result-text">
											<span className="kb-palette__result-title">{row.title}</span>
											{row.detail && <span className="kb-palette__result-detail">{row.detail}</span>}
										</span>
										<span className="kb-visually-hidden">{row.type}</span>
									</button>
								))}
								{noWord && query.trim().length > 1 && <p className="kb-palette__empty">{NO_WORD}</p>}
								{moreMessages && (
									<p className="kb-palette__empty">
										{hits.some((hit) => hit.kind === "message")
											? "These are the newest messages. Add a word to find an older one."
											: NONE_AMONG_NEWEST}
									</p>
								)}
							</div>
						)}
					</DialogPrimitive.Content>
				</DialogPrimitive.Portal>
			</DialogPrimitive.Root>
			{shortcuts && <Shortcuts onClose={() => setShortcuts(false)} />}
		</>
	);
}

function HitLead({ hit }: { hit: Hit }) {
	const { data } = useBots();
	const bot =
		typeof hit.route !== "string" && hit.route.name === "bot" && hit.kind === "bot"
			? data?.bots.find((b) => b.id === (hit.route as { botId: string }).botId)
			: undefined;
	if (bot) return <BotAvatar bot={bot} size={24} />;
	const icons: Record<Hit["kind"], ReactNode> = {
		bot: <Hash size={12} />,
		group: <Users size={12} />,
		message: <MessageSquare size={12} />,
		page: <FileText size={12} />,
		routine: <Repeat size={12} />,
		skill: <Sparkles size={12} />,
	};
	return <span className="kb-palette__tile">{icons[hit.kind]}</span>;
}

export function useCommandKShortcut(onOpen: () => void): void {
	useEventListener<KeyboardEvent>(pageWindow, "keydown", (event) => {
		if (!isSearchKey(event)) return;
		event.preventDefault();
		onOpen();
	});
	usePromise(async () => {
		if (searchKeyWasPressed()) onOpen();
	}, []);
}
