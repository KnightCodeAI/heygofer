import type { CSSProperties, ReactNode, RefObject } from "react";
import type { Bot, Entry } from "@heygofer/protocol";
import { useMemo, useRef } from "react";
import type { Gap, ShownChat } from "../../client/older-messages.ts";
import { ErrorBoundary } from "../../primitives/ErrorBoundary.tsx";
import { BotIntro } from "./BotIntro.tsx";
import { layoutEntries, type Row } from "./layout.ts";
import { OlderMessages } from "./OlderMessages.tsx";
import { formatStamp, timeZoneName } from "../../framework/time.ts";
import { type ChatActions, Message, type MessageFacts } from "./Message.tsx";
import { SelectionQuote } from "./SelectionQuote.tsx";
import { useLayoutMeasure, useResizeObserver, useSteady } from "../../framework/hooks.ts";

export interface TranscriptProps {
	view: ShownChat | undefined;
	bots: ReadonlyMap<string, Bot>;
	botId?: string;
	botName?: string;
	actions: ChatActions;
	facts?: MessageFacts;
	focus?: string | null;
	onOlder?: (gap: Gap) => Promise<() => void>;
	finding?: boolean;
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

interface Standing extends ScrollSeen {
	viewEnd: number;
}

function standing(el: HTMLElement, pinned: boolean): Standing {
	const viewEnd = el.clientHeight - parseFloat(getComputedStyle(el).scrollPaddingBottom);
	return { pinned, top: el.scrollTop, height: el.scrollHeight, viewEnd };
}

function fieldInView(el: HTMLElement, matching: string, viewEnd: number): Element | undefined {
	const active = document.activeElement;
	if (!active || !el.contains(active) || !active.matches(matching)) return undefined;
	const box = active.getBoundingClientRect();
	const { top } = el.getBoundingClientRect();
	const start = top + parseFloat(getComputedStyle(el).scrollPaddingTop);
	const end = top + viewEnd;
	const shown = Math.min(box.bottom, end) - Math.max(box.top, start);
	const whole = Math.min(box.height, end - start);
	return shown >= (active.matches("iframe") ? whole / 2 : whole - 1) ? active : undefined;
}

function toEnd(el: HTMLElement, field: Element | undefined): Standing {
	el.scrollTop = el.scrollHeight;
	field?.scrollIntoView({ block: "nearest" });
	return standing(el, !field || atBottom(el));
}

export function Transcript({
	view,
	bots,
	botId,
	botName,
	actions: given,
	facts,
	focus,
	onOlder,
	finding,
	tail,
	scrollerRef,
	onAtBottom,
	intro,
	composerBody,
}: TranscriptProps) {
	const steady = useSteady(given);
	const actions = useMemo(() => ({ ...steady, prepared: given.prepared }), [steady, given.prepared]);
	const ownScroller = useRef<HTMLDivElement>(null);
	const scroller = scrollerRef ?? ownScroller;
	const seen = useRef<Standing>({ pinned: true, top: 0, height: 0, viewEnd: 0 });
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
	const gapAt = useMemo(() => gapRows(rows, view), [rows, view]);
	const held = useRef<{ row: string; top: number; focus: boolean } | undefined>(undefined);
	const showOlder = async (gap: Gap) => {
		const add = await onOlder!(gap);
		const el = scroller.current;
		const button = el && gapElement(el, gap);
		const row = rowAfter(button);
		if (el && row)
			held.current = {
				row: row.dataset.entry!,
				top: row.getBoundingClientRect().top,
				focus: button?.contains(document.activeElement) === true,
			};
		add();
	};
	const follow = (el: HTMLElement, matching: string) => {
		const field = fieldInView(el, matching, seen.current.viewEnd);
		seen.current = toEnd(el, field);
		if (field) onAtBottom?.(seen.current.pinned);
	};
	useLayoutMeasure(
		scroller,
		(el) => {
			const kept = held.current;
			const row = kept && el.querySelector<HTMLElement>(`[data-entry="${CSS.escape(kept.row)}"]`);
			held.current = undefined;
			if (row) {
				el.scrollTop += row.getBoundingClientRect().top - kept.top;
				if (kept.focus) {
					row.tabIndex = -1;
					row.focus({ preventScroll: true });
				}
				seen.current = standing(el, atBottom(el));
				return;
			}
			if (focus && focused.current !== focus) {
				const target = el.querySelector(`[data-entry="${CSS.escape(focus)}"]`);
				if (target) {
					focused.current = focus;
					target.setAttribute("data-highlighted", "");
					target.scrollIntoView({ block: "center" });
					seen.current = standing(el, false);
					return;
				}
			}
			if (stayPinned(seen.current, el.scrollTop, el.clientHeight, el.scrollHeight)) follow(el, FIELDS);
			else seen.current = standing(el, false);
		},
		[view, composerBody],
	);
	useResizeObserver(scroller, ({ target: el }) => {
		if (stayPinned(seen.current, el.scrollTop, el.clientHeight, el.scrollHeight))
			follow(el as HTMLElement, `${FIELDS}, iframe`);
	});
	const timeZone = timeZoneName();
	return (
		<div
			ref={scroller}
			className="kb-transcript"
			role="log"
			aria-label="Conversation transcript"
			data-ref="transcript"
			{...(composerBody ? { style: { "--kb-composer-body": `${composerBody}px` } as CSSProperties } : {})}
			onScroll={(event) => {
				const el = event.currentTarget;
				const unmoved = el.scrollTop === seen.current.top && seen.current.pinned;
				seen.current = standing(el, unmoved || atBottom(el));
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
				{rows.flatMap((row) => [
					...(onOlder ? (gapAt.get(row.key) ?? []) : []).map((gap) => (
						<OlderMessages
							key={`older-${gap.between}`}
							gap={gap}
							finding={finding === true && !gap.between}
							onLoad={showOlder}
						/>
					)),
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
								replyText={
									row.entry.kind === "message" && row.entry.replyTo
										? (texts.get(row.entry.replyTo) ?? row.entry.replyText)
										: undefined
								}
								updatedBelow={updatedBelow.has(row.entry.id)}
								run={row.run}
								runs={row.runs}
								timeZone={timeZone}
								{...factsOf(row.entry, facts)}
							/>
						</ErrorBoundary>
					),
				])}
				{onOlder &&
					(gapAt.get("end") ?? []).map((gap) => (
						<OlderMessages key={`older-${gap.between}`} gap={gap} finding={finding === true} onLoad={showOlder} />
					))}
				{tail}
			</div>
			<SelectionQuote scroller={scroller} onQuote={actions.quote} />
		</div>
	);
}

function gapRows(rows: readonly Row[], view: ShownChat | undefined): Map<string, Gap[]> {
	const at = new Map<string, Gap[]>();
	for (const gap of view?.gaps ?? []) {
		const index = rows.findIndex(
			(row) =>
				row.kind === "entry" &&
				[row.entry, ...(row.run ?? []), ...(row.runs ?? [])].some(({ id }) => id === gap.before),
		);
		const key = index < 0 ? "end" : rows[rows[index - 1]?.kind === "day" ? index - 1 : index]!.key;
		at.set(key, [...(at.get(key) ?? []), gap]);
	}
	return at;
}

function gapElement(el: HTMLElement, gap: Gap): HTMLElement | null {
	return el.querySelector(`[data-gap="${CSS.escape(gap.page)}"]`);
}

function rowAfter(gap: HTMLElement | null): HTMLElement | undefined {
	for (let row = gap?.nextElementSibling; row; row = row.nextElementSibling)
		if (row instanceof HTMLElement && row.dataset.entry) return row;
	return undefined;
}

function factsOf(entry: Entry, facts: MessageFacts | undefined) {
	const answered =
		entry.kind === "message" && entry.role !== "user" && !entry.streaming ? facts?.runAnswered?.(entry.id) : undefined;
	const run = entry.kind === "routine-run" ? entry : answered;
	return {
		answered,
		pinned: entry.kind === "message" ? facts?.pinned?.(entry.id) : undefined,
		replies: run ? facts?.routineReplies?.(run.id) : undefined,
	};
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
