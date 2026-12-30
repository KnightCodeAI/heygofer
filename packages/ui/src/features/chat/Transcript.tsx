import type { CSSProperties, ReactNode, RefObject } from "react";
import type { Bot, ConversationView } from "@heygofer/protocol";
import { useMemo, useRef, useState } from "react";
import { ErrorBoundary } from "../../primitives/ErrorBoundary.tsx";
import { BotIntro } from "./BotIntro.tsx";
import { layoutEntries } from "./layout.ts";
import { formatStamp } from "../../framework/time.ts";
import { type ChatActions, Message } from "./Message.tsx";
import { SelectionQuote } from "./SelectionQuote.tsx";
import { useLayoutMeasure, useResizeObserver } from "../../framework/hooks.ts";

export interface TranscriptProps {
	view: ConversationView | undefined;
	bots: ReadonlyMap<string, Bot>;
	botId?: string;
	botName?: string;
	actions: ChatActions;
	focus?: string | null;
	tail?: ReactNode;
	scrollerRef?: RefObject<HTMLDivElement | null>;
	onAtBottom?: (atBottom: boolean) => void;
	intro?: ReactNode;
	composerBody?: number;
}

export interface ScrollSeen {
	pinned: boolean;
	top: number;
	height: number;
}

export function stayPinned(seen: ScrollSeen, scrollTop: number, clientHeight: number, scrollHeight: number): boolean {
	if (scrollTop === seen.top) return seen.pinned;
	if (scrollTop < seen.top) return seen.pinned && scrollHeight - scrollTop - clientHeight <= 1;
	return seen.height - scrollTop - clientHeight < 40;
}

const atBottom = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight < 40;

const FIELDS = "input, textarea";

function toEnd(el: HTMLElement, keepInView: string): ScrollSeen & { field: boolean } {
	el.scrollTop = el.scrollHeight;
	const active = document.activeElement;
	const field = active !== null && el.contains(active) && active.matches(keepInView);
	if (field) active.scrollIntoView({ block: "nearest" });
	return { field, pinned: !field || atBottom(el), top: el.scrollTop, height: el.scrollHeight };
}

export function Transcript({
	view,
	bots,
	botId,
	botName,
	actions,
	focus,
	tail,
	scrollerRef,
	onAtBottom,
	intro,
	composerBody,
}: TranscriptProps) {
	const ownScroller = useRef<HTMLDivElement>(null);
	const scroller = scrollerRef ?? ownScroller;
	const seen = useRef<ScrollSeen>({ pinned: true, top: 0, height: 0 });
	const [box, setBox] = useState({ height: composerBody ?? 0, shrinks: false });
	if (box.height !== (composerBody ?? 0))
		setBox({ height: composerBody ?? 0, shrinks: (composerBody ?? 0) < box.height });
	const focused = useRef<string | null | undefined>(undefined);
	const rows = useMemo(() => layoutEntries(view?.entries ?? []), [view?.entries]);
	const texts = useMemo(
		() =>
			new Map(
				(view?.entries ?? []).flatMap((entry) => (entry.kind === "message" ? [[entry.id, entry.text] as const] : [])),
			),
		[view?.entries],
	);
	const updatedBelow = useMemo(() => {
		const seen = new Set<string>();
		const older = new Set<string>();
		for (const entry of [...(view?.entries ?? [])].reverse()) {
			if (entry.kind !== "card" || entry.card.type !== "page") continue;
			if (seen.has(entry.card.pageId)) older.add(entry.id);
			seen.add(entry.card.pageId);
		}
		return older;
	}, [view?.entries]);
	const follow = (el: HTMLElement, keepInView: string) => {
		const { field, ...now } = toEnd(el, keepInView);
		seen.current = now;
		if (field) onAtBottom?.(now.pinned);
	};
	useLayoutMeasure(
		scroller,
		(el) => {
			if (focus && focused.current !== focus) {
				const target = el.querySelector(`[data-entry="${CSS.escape(focus)}"]`);
				if (target) {
					focused.current = focus;
					target.setAttribute("data-highlighted", "");
					target.scrollIntoView({ block: "center" });
					seen.current = { pinned: false, top: el.scrollTop, height: el.scrollHeight };
					return;
				}
			}
			if (stayPinned(seen.current, el.scrollTop, el.clientHeight, el.scrollHeight)) follow(el, FIELDS);
			else seen.current = { pinned: false, top: el.scrollTop, height: el.scrollHeight };
		},
		[view, composerBody],
	);
	useResizeObserver(scroller, ({ target: el }) => {
		if (stayPinned(seen.current, el.scrollTop, el.clientHeight, el.scrollHeight))
			follow(el as HTMLElement, `${FIELDS}, iframe`);
	});
	return (
		<div
			ref={scroller}
			className="kb-transcript"
			role="log"
			aria-label="Conversation transcript"
			data-ref="transcript"
			data-box-shrinks={box.shrinks ? "" : undefined}
			{...(composerBody ? { style: { "--kb-composer-body": `${composerBody}px` } as CSSProperties } : {})}
			onScroll={(event) => {
				const el = event.currentTarget;
				const unmoved = el.scrollTop === seen.current.top && seen.current.pinned;
				seen.current = { pinned: unmoved || atBottom(el), top: el.scrollTop, height: el.scrollHeight };
				onAtBottom?.(seen.current.pinned);
			}}
		>
			<div className="kb-transcript__inner">
				{intro}
				{view && rows.length === 0 && !intro && (
					<EmptyThread
						bot={botId ? bots.get(botId) : undefined}
						name={botName}
						onPick={actions.draft}
						onSetup={actions.setup}
					/>
				)}
				{rows.map((row) =>
					row.kind === "day" ? (
						<div key={row.key} className="kb-entry">
							<div className="kb-day">
								<time data-ref="day-stamp" dateTime={new Date(row.at).toISOString()}>
									{formatStamp(row.at)}
								</time>
							</div>
						</div>
					) : (
						<ErrorBoundary
							key={row.key}
							fallback={<p className="kb-entry kb-settings__hint">This message could not be shown.</p>}
						>
							<Message
								entry={row.entry}
								place={row.place}
								bots={bots}
								botId={botId}
								botName={botName}
								actions={actions}
								replyText={row.entry.kind === "message" && row.entry.replyTo ? texts.get(row.entry.replyTo) : undefined}
								updatedBelow={updatedBelow.has(row.entry.id)}
								run={row.run}
								runs={row.runs}
							/>
						</ErrorBoundary>
					),
				)}
				{tail}
			</div>
			<SelectionQuote scroller={scroller} onQuote={actions.quote} />
		</div>
	);
}

function EmptyThread({
	bot,
	name,
	onPick,
	onSetup,
}: {
	bot: Bot | undefined;
	name: string | undefined;
	onPick: ((text: string) => void) | undefined;
	onSetup: ((text?: string) => void) | undefined;
}) {
	if (bot) return <BotIntro bot={bot} {...(onPick ? { onPick } : {})} {...(onSetup ? { onSetup } : {})} />;
	return (
		<div className="kb-transcript__empty" data-ref="transcript-empty">
			<p className="kb-transcript__empty-title">{name ? `Start a chat with ${name}` : "Start the conversation"}</p>
			<p className="kb-transcript__empty-hint">Ask a question, or hand over a task to work on.</p>
		</div>
	);
}
