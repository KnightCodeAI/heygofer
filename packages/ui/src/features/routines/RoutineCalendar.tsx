import { useEscapeLayer } from "../../framework/escape.ts";
// The look and the cell-to-card expansion are adapted from the MIT-licensed "Cell-to-Card Calendar Expansion"
// component (Cue Foundations), rewritten for this app's tokens, data and keyboard use.
import {
	type Bot,
	type Routine,
	type RoutineColor,
	type RoutineRunEntry,
	type Run,
	type Trigger,
} from "@heygofer/protocol";
import { type CSSProperties, type ReactNode, type RefObject, useMemo, useRef, useState } from "react";
import { BotAvatar } from "../../primitives/avatar/BotAvatar.tsx";
import { RunSource } from "../../shared/routines/RoutineRun.tsx";
import { routineColor } from "../../shared/routines/routine-color.ts";
import {
	ChevronLeft,
	ChevronRight,
	CircleAlert,
	CircleCheck,
	CircleMinus,
	CalendarClock,
	Copy,
	Link,
	MessageCircle,
	SquarePen,
	X,
} from "../../primitives/icons/index.ts";
import { Button } from "../../primitives/Button.tsx";
import { NotLoaded } from "../../primitives/settings-parts.tsx";
import { Dialog } from "../../primitives/Dialog.tsx";
import { Input } from "../../primitives/Input.tsx";
import { Popover } from "../../primitives/Popover.tsx";
import { useToast } from "../../primitives/Toast.tsx";
import { useCopy } from "../../primitives/use-copy.ts";
import { navigate } from "../../framework/routes.ts";
import { useBots, useResource, useStore, useReloadOnOpen } from "../../client/store.ts";
import { runDuration } from "../../shared/routines/RunHistory.tsx";
import { triggerWords } from "../../framework/schedule-words.ts";
import { useInterval, useDerivedState, useLayoutMeasure, useMediaQuery, useTimeout } from "../../framework/hooks.ts";

export function monthStart(time: number): number {
	const day = new Date(time);
	day.setHours(0, 0, 0, 0);
	day.setDate(1);
	return day.getTime();
}

function addMonths(start: number, months: number): number {
	const day = new Date(start);
	day.setMonth(day.getMonth() + months);
	return day.getTime();
}

export function monthCells(start: number): (number | undefined)[] {
	const first = new Date(start);
	const lead = (first.getDay() + 6) % 7;
	const days = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
	const cells: (number | undefined)[] = Array.from({ length: lead }, () => undefined);
	for (let date = 1; date <= days; date++) cells.push(new Date(first.getFullYear(), first.getMonth(), date).getTime());
	while (cells.length < 42) cells.push(undefined);
	return cells;
}

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

type Slot = { key: string; routineId: string; botId: string; at: number; done?: Run };

export type RunState = "failed" | "next" | "stopped" | "done";
export function slotState(slot: Pick<Slot, "done">): RunState {
	if (!slot.done || slot.done.status === "running" || slot.done.status === "queued") return "next";
	if (slot.done.status === "failed" || slot.done.status === "stopped") return slot.done.status;
	return "done";
}
export function dayState(slots: readonly Pick<Slot, "done">[]): RunState | undefined {
	if (slots.length === 0) return undefined;
	const states = slots.map(slotState);
	return (["failed", "next", "stopped"] as const).find((state) => states.includes(state)) ?? "done";
}

export function byRoutine(slots: readonly Slot[]): { routineId: string; slots: Slot[] }[] {
	const groups = new Map<string, Slot[]>();
	for (const slot of slots) groups.set(slot.routineId, [...(groups.get(slot.routineId) ?? []), slot]);
	return [...groups].map(([routineId, list]) => ({ routineId, slots: list }));
}

const paint = (color: RoutineColor) => ({ "--kb-routine": `var(--kb-routine-${color})` }) as CSSProperties;
const time = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
const moment = (at: number) =>
	new Date(at).toLocaleString(undefined, {
		weekday: "short",
		month: "short",
		day: "numeric",
		hour: "numeric",
		minute: "2-digit",
	});
const cellDots = (runs: number, narrow: boolean) => (narrow ? (runs > 6 ? 4 : 6) : 8);

function Dot({ state, color, picked }: { state: RunState; color?: RoutineColor; picked?: boolean }) {
	return (
		<span
			className="kb-calendar__dot"
			data-state={state}
			data-picked={picked || undefined}
			style={color ? paint(color) : undefined}
			aria-hidden
		/>
	);
}

export function slotSource(
	slot: Pick<Slot, "done">,
	routine: Pick<Routine, "triggers"> | undefined,
): Pick<RoutineRunEntry, "source" | "appId"> {
	const by = slot.done?.startedBy;
	if (by === "email") return { source: "email" };
	if (by === "webhook") return { source: "webhook" };
	if (by === "channel") return { source: "slack" };
	if (by === "user") return { source: "test" };
	const triggers = routine?.triggers ?? [];
	const schedule = triggers.find((trigger) => trigger.kind === "schedule");
	if (schedule) return { source: schedule.at ? "reminder" : "schedule" };
	for (const trigger of triggers) {
		if (trigger.kind === "github") return { source: "github" };
		if (trigger.kind === "composio") return { source: "app", appId: trigger.appId };
		if (trigger.kind === "slack") return { source: "slack" };
		if (trigger.kind === "email") return { source: "email" };
		if (trigger.kind === "webhook") return { source: "webhook" };
	}
	return { source: "schedule" };
}

function RunTile({
	slot,
	routine,
	state,
	size,
}: {
	slot: Slot;
	routine: Routine | undefined;
	state: RunState;
	size: number;
}) {
	return (
		<>
			<RunSource run={slotSource(slot, routine)} size={size} />
			{state === "failed" && (
				<span className="kb-calendar__alert" aria-hidden>
					<CircleAlert size={12} />
				</span>
			)}
		</>
	);
}

export function RoutineCalendar({ onClose }: { onClose: () => void }) {
	const [start, setStart] = useState(() => monthStart(Date.now()));
	const [now, setNow] = useState(() => Date.now());
	useInterval(() => setNow(Date.now()), 60_000);
	const narrow = useMediaQuery("(max-width: 760px)");
	const end = useMemo(() => addMonths(start, 1), [start]);
	const cells = useMemo(() => monthCells(start), [start]);
	const from = Math.max(start, Math.min(now, end - 1));
	const { data: bots } = useBots();
	useReloadOnOpen(["routines:all", "routine-calendar:", "runs:month:"]);
	const routinesRead = useResource("routines:all", (api) => api.listRoutines({}));
	const upcomingRead = useResource(now < end ? `routine-calendar:month:${start}` : null, (api) =>
		api.routineCalendar({ from, to: end }),
	);
	const historyRead = useResource(start <= now ? `runs:month:${start}` : null, (api) =>
		api.listRuns({ from: start, to: end }),
	);
	const missed = [routinesRead, upcomingRead, historyRead].filter((read) => read.error && read.data === undefined);
	const list = routinesRead.data;
	const upcoming = upcomingRead.data;
	const history = historyRead.data;
	const routines = new Map((list?.routines ?? []).map((routine) => [routine.id, routine] as const));
	const colorOf = (id: string) => routineColor(routines.get(id));
	const botOf = (id: string) => bots?.bots.find((bot) => bot.id === id);
	const slots: Slot[] = [
		...(history?.runs ?? [])
			.filter((run) => run.routineId && routines.has(run.routineId))
			.map((run) => ({
				key: `run:${run.id}`,
				routineId: run.routineId!,
				botId: run.botId,
				at: run.startedAt,
				done: run,
			})),
		...(upcoming?.runs ?? [])
			.filter((run) => run.at >= now)
			.map((run) => ({ key: `next:${run.routineId}:${run.at}`, ...run })),
	].sort((a, b) => a.at - b.at);
	const monthRoutines = [...new Set(slots.map((slot) => slot.routineId))];
	const [only, setOnly] = useDerivedState<string | undefined>(undefined, [start]);
	const [pointed, setPointed] = useState<string>();
	const shown = only ? slots.filter((slot) => slot.routineId === only) : slots;
	const picked = pointed ?? only;
	const byDay = new Map<number, Slot[]>();
	for (const slot of shown) {
		const day = new Date(slot.at).setHours(0, 0, 0, 0);
		byDay.set(day, [...(byDay.get(day) ?? []), slot]);
	}
	const onEvents = (list?.routines ?? []).filter(
		(routine) =>
			routine.active && routine.triggers.length > 0 && routine.triggers.every((trigger) => trigger.kind !== "schedule"),
	);
	const today = new Date(now).setHours(0, 0, 0, 0);
	const thisMonth = monthStart(now) === start;
	const todayColumn = thisMonth ? (new Date(now).getDay() + 6) % 7 : undefined;
	const label = new Date(start).toLocaleDateString(undefined, { month: "long", year: "numeric" });
	const open = (routine: Pick<Routine, "id" | "botId">) =>
		navigate(`/bots/${encodeURIComponent(routine.botId)}/routines/${encodeURIComponent(routine.id)}`);
	const loading =
		list === undefined || (now < end && upcoming === undefined) || (start <= now && history === undefined);

	const root = useRef<HTMLDivElement>(null);
	const [card, setCard] = useDerivedState<{ day: number; cell: HTMLButtonElement } | undefined>(undefined, [start]);

	return (
		<Dialog
			open
			onOpenChange={(isOpen) => !isOpen && onClose()}
			title="Routines"
			width={780}
			className="kb-calendar-dialog"
			dataRef="routine-calendar"
		>
			<div className="kb-calendar" ref={root}>
				<div className="kb-calendar__bar">
					<span className="kb-calendar__label" aria-live="polite">
						{label}
					</span>
					<div className="kb-calendar__tools">
						<div className="kb-calendar__stepper" role="group" aria-label="Month">
							<button
								type="button"
								className="kb-calendar__tool"
								aria-label="Previous month"
								onClick={() => setStart((current) => addMonths(current, -1))}
							>
								<ChevronLeft size={15} />
							</button>
							<button
								type="button"
								className="kb-calendar__tool kb-calendar__today"
								disabled={thisMonth}
								onClick={() => setStart(monthStart(Date.now()))}
							>
								Today
							</button>
							<button
								type="button"
								className="kb-calendar__tool"
								aria-label="Next month"
								onClick={() => setStart((current) => addMonths(current, 1))}
							>
								<ChevronRight size={15} />
							</button>
						</div>
						<CalendarFeed />
					</div>
				</div>
				<NotLoaded
					error={missed[0]?.error}
					onRetry={() => missed.forEach((read) => read.reload())}
					what="everything in this month"
				/>
				<div className="kb-calendar__key" role="group" aria-label="Routines this month">
					<div className="kb-calendar__key-list">
						{monthRoutines.length === 0 && (
							<span className="kb-calendar__key-empty">{loading ? "" : "No routines run this month"}</span>
						)}
						{monthRoutines.map((id) => {
							const routine = routines.get(id);
							return (
								<button
									key={id}
									type="button"
									className="kb-calendar__key-item"
									style={paint(colorOf(id))}
									aria-pressed={only === id}
									data-dim={(picked !== undefined && picked !== id) || undefined}
									title={`${routine?.name ?? "Routine"} · ${botOf(routine?.botId ?? "")?.name ?? "A bot"}`}
									onPointerEnter={() => setPointed(id)}
									onPointerLeave={() => setPointed(undefined)}
									onFocus={() => setPointed(id)}
									onBlur={() => setPointed(undefined)}
									onClick={() => setOnly((current) => (current === id ? undefined : id))}
								>
									<span className="kb-calendar__swatch" aria-hidden />
									{routine?.name ?? "Routine"}
								</button>
							);
						})}
					</div>
					<span className="kb-calendar__marks" aria-hidden>
						<span>
							<Dot state="next" /> To come
						</span>
						<span>
							<Dot state="done" /> Ran
						</span>
						<span>
							<Dot state="stopped" /> Stopped
						</span>
						<span>
							<Dot state="failed" /> Failed
						</span>
					</span>
				</div>
				<div className="kb-calendar__month" data-loading={loading || undefined}>
					<div className="kb-calendar__weekdays" aria-hidden>
						{WEEKDAYS.map((name, column) => (
							<span key={name} className="kb-calendar__weekday" data-today={column === todayColumn || undefined}>
								{name}
							</span>
						))}
					</div>
					<div key={start} className="kb-calendar__grid">
						{cells.map((day, index) => {
							if (day === undefined)
								return <span key={`blank-${index}`} className="kb-calendar__cell" data-blank="" aria-hidden />;
							const inDay = byDay.get(day) ?? [];
							const groups = byRoutine(inDay);
							const dots = cellDots(groups.length, narrow);
							const failed = inDay.some((slot) => slotState(slot) === "failed");
							const date = new Date(day);
							const name = date.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" });
							const common = {
								className: "kb-calendar__cell",
								"data-today": day === today || undefined,
								"data-past": day < today || undefined,
								"data-busy": groups.length > 0 || undefined,
								"data-dim": (picked !== undefined && !groups.some((group) => group.routineId === picked)) || undefined,
								style: { animationDelay: `${index * 12}ms` },
							};
							const face = (
								<>
									{groups.length > 0 && (
										<span className="kb-calendar__dots">
											{groups.slice(0, dots).map((group) => (
												<Dot
													key={group.routineId}
													state={dayState(group.slots)!}
													color={colorOf(group.routineId)}
													picked={picked === group.routineId}
												/>
											))}
											{groups.length > dots && <span className="kb-calendar__more">+{groups.length - dots}</span>}
										</span>
									)}
									<span className="kb-calendar__num">{date.getDate()}</span>
									{failed && (
										<span className="kb-calendar__alert" aria-hidden>
											!
										</span>
									)}
								</>
							);
							const said = groups
								.map(
									(group) =>
										`${routines.get(group.routineId)?.name ?? "Routine"}${group.slots.length > 1 ? ` ${group.slots.length} times` : ""}`,
								)
								.join(", ");
							return inDay.length === 0 ? (
								<span key={day} {...common} aria-label={`${name}: nothing`}>
									{face}
								</span>
							) : (
								<button
									key={day}
									type="button"
									{...common}
									data-day={day}
									aria-label={`${name}: ${said}${failed ? "; a run failed" : ""}`}
									aria-haspopup="dialog"
									onClick={(event) => setCard({ day, cell: event.currentTarget })}
								>
									{face}
								</button>
							);
						})}
					</div>
				</div>
				{onEvents.length > 0 && (
					<section className="kb-calendar__events">
						<h3 className="kb-calendar__events-title">Starts on an event</h3>
						<ul className="kb-calendar__event-list">
							{onEvents.map((routine) => (
								<li key={routine.id}>
									<button
										type="button"
										className="kb-calendar__event"
										style={paint(colorOf(routine.id))}
										onClick={() => open(routine)}
									>
										<span className="kb-calendar__name">
											<span className="kb-calendar__swatch" aria-hidden />
											{routine.name}
										</span>
										<span className="kb-calendar__bot">
											{botOf(routine.botId)?.name ?? "A bot"} · {eventWords(routine.triggers)}
										</span>
									</button>
								</li>
							))}
						</ul>
					</section>
				)}
				{!loading && (list?.routines.length ?? 0) === 0 && (
					<p className="kb-calendar__empty">
						No routines yet. Ask a bot to do something on a schedule, or add one from its details.
					</p>
				)}
				{card && (
					<DayCard
						root={root}
						cell={card.cell}
						day={card.day}
						slots={byDay.get(card.day) ?? []}
						routines={routines}
						colorOf={colorOf}
						botOf={botOf}
						now={now}
						onOpen={open}
						onClosed={() => setCard(undefined)}
					/>
				)}
			</div>
		</Dialog>
	);
}

function eventWords(triggers: readonly Trigger[]): string {
	const words: Record<string, string> = {
		github: "GitHub events",
		slack: "Slack messages",
		email: "email",
		composio: "app events",
		webhook: "a webhook",
		watch: "a watch",
	};
	return [
		...new Set(
			triggers.flatMap((trigger) => (trigger.kind === "schedule" ? [] : [words[trigger.kind] ?? trigger.kind])),
		),
	].join(", ");
}

function placeOf(root: HTMLElement, cell: HTMLElement) {
	const outer = root.getBoundingClientRect();
	const inner = cell.getBoundingClientRect();
	return { top: inner.top - outer.top, left: inner.left - outer.left, width: inner.width, height: inner.height };
}

function placeBox(box: HTMLElement, place: ReturnType<typeof placeOf>, transition: string) {
	box.style.transition = transition;
	Object.assign(box.style, {
		top: `${place.top}px`,
		left: `${place.left}px`,
		width: `${place.width}px`,
		height: `${place.height}px`,
	});
}

const CARD_WIDTH = 380;
const CARD_MAX_HEIGHT = 480;
const CLOSE_MS = 440;

function cardPlace(root: HTMLElement, height: number) {
	const bounds = root.getBoundingClientRect();
	const visibleTop = Math.max(bounds.top, 0);
	const visibleBottom = Math.min(bounds.bottom, window.innerHeight);
	const width = Math.min(CARD_WIDTH, bounds.width - 32);
	const shown = Math.min(CARD_MAX_HEIGHT, height) + 2;
	return {
		top: Math.max(8, (visibleTop + visibleBottom) / 2 - bounds.top - shown / 2),
		left: (bounds.width - width) / 2,
		width,
		height: shown,
	};
}

function DayCard({
	root,
	cell,
	day,
	slots,
	routines,
	colorOf,
	botOf,
	now,
	onOpen,
	onClosed,
}: {
	root: RefObject<HTMLDivElement | null>;
	cell: HTMLButtonElement;
	day: number;
	slots: readonly Slot[];
	routines: ReadonlyMap<string, Routine>;
	colorOf: (routineId: string) => RoutineColor;
	botOf: (id: string) => Bot | undefined;
	now: number;
	onOpen: (routine: Pick<Routine, "id" | "botId">) => void;
	onClosed: () => void;
}) {
	const card = useRef<HTMLDivElement>(null);
	const body = useRef<HTMLDivElement>(null);
	const close = useRef<HTMLButtonElement>(null);
	const [open, setOpen] = useState(false);
	const [shownSlot, setShownSlot] = useState<Slot | undefined>(slots.length === 1 ? slots[0] : undefined);
	const [closing, setClosing] = useState(false);
	const still = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

	useLayoutMeasure(
		card,
		(box) => {
			const outer = root.current;
			const content = body.current;
			if (!outer || !content) return;
			const from = placeOf(outer, cell);
			placeBox(box, from, "none");
			const to = cardPlace(outer, content.scrollHeight);
			void box.offsetHeight;
			placeBox(box, to, still ? "none" : "");
			setOpen(true);
			close.current?.focus({ preventScroll: true });
		},
		[root, cell, still],
	);

	useLayoutMeasure(
		card,
		(box) => {
			const outer = root.current;
			const content = body.current;
			if (!open || !outer || !content) return;
			const next = cardPlace(outer, content.scrollHeight);
			Object.assign(box.style, { top: `${next.top}px`, height: `${next.height}px` });
		},
		[root, open, shownSlot],
	);

	const shut = () => {
		const outer = root.current;
		const box = card.current;
		if (closing || !outer || !box) return;
		setClosing(true);
		setOpen(false);
		placeBox(box, placeOf(outer, cell), still ? "none" : "");
		box.dataset.closing = "";
		cell.focus({ preventScroll: true });
	};

	useEscapeLayer(shut);
	useTimeout(onClosed, closing ? (still ? 0 : CLOSE_MS) : null);

	const date = new Date(day);
	const dayName = date.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" });
	const failed = slots.filter((slot) => slotState(slot) === "failed").length;
	const isToday = day === new Date(now).setHours(0, 0, 0, 0);
	const nowAt = isToday ? slots.findIndex((slot) => slot.at > now) : -1;
	const closeButton = (
		<button ref={close} type="button" className="kb-calendar__close" aria-label="Close" onClick={shut}>
			<X size={14} />
		</button>
	);
	return (
		<>
			<div className="kb-calendar__scrim" data-open={open || undefined} onClick={shut} aria-hidden />
			<div
				ref={card}
				className="kb-calendar__card"
				data-open={open || undefined}
				role="dialog"
				aria-modal="false"
				aria-label={shownSlot ? `${routines.get(shownSlot.routineId)?.name ?? "Routine"}, ${dayName}` : dayName}
			>
				<div className="kb-calendar__card-body" ref={body} key={shownSlot?.key ?? "day"}>
					{shownSlot ? (
						<RunDetail
							slot={shownSlot}
							routine={routines.get(shownSlot.routineId)}
							color={colorOf(shownSlot.routineId)}
							bot={botOf(shownSlot.botId)}
							now={now}
							closeButton={closeButton}
							onBack={slots.length > 1 ? () => setShownSlot(undefined) : undefined}
							onOpen={onOpen}
						/>
					) : (
						<>
							<header className="kb-calendar__card-head" data-day="">
								<span className="kb-calendar__card-date">
									<span className="kb-calendar__card-day" data-today={isToday || undefined}>
										<span className="kb-calendar__card-month">
											{date.toLocaleDateString(undefined, { month: "short" })}
										</span>
										{date.getDate()}
									</span>
									<span className="kb-calendar__card-title">
										<span>{date.toLocaleDateString(undefined, { weekday: "long" })}</span>
										<span className="kb-calendar__card-sub">
											{isToday ? "Today · " : ""}
											{slots.length} {slots.length === 1 ? "run" : "runs"}
											{failed > 0 && <span className="kb-calendar__card-failed"> · {failed} failed</span>}
										</span>
									</span>
								</span>
								{closeButton}
							</header>
							<ul className="kb-calendar__runs">
								{slots.map((slot, index) => {
									const routine = routines.get(slot.routineId);
									const state = slotState(slot);
									const stagger = { animationDelay: `${120 + Math.min(index, 8) * 35}ms` };
									return [
										index === nowAt && index > 0 && (
											<li key="now" className="kb-calendar__now" style={stagger} aria-hidden>
												<span>Now</span>
											</li>
										),
										<li key={slot.key} style={stagger}>
											<button
												type="button"
												className="kb-calendar__run"
												data-state={state}
												style={paint(colorOf(slot.routineId))}
												onClick={() => setShownSlot(slot)}
											>
												<span className="kb-calendar__run-icon" aria-hidden>
													<RunTile slot={slot} routine={routine} state={state} size={16} />
												</span>
												<span className="kb-calendar__what">
													<span className="kb-calendar__name">{routine?.name ?? slot.done?.title ?? "Routine"}</span>
													<span className="kb-calendar__bot">
														{botOf(slot.botId)?.name ?? "A bot"} · {slot.done?.summary ?? stateWord(slot)}
													</span>
												</span>
												<span className="kb-calendar__time">{time(slot.at)}</span>
												<ChevronRight size={14} className="kb-calendar__chevron" aria-hidden />
											</button>
										</li>,
									];
								})}
							</ul>
						</>
					)}
				</div>
			</div>
		</>
	);
}

function stateWord(slot: Slot): string {
	if (slot.done?.status === "running") return "Running";
	if (slot.done?.status === "queued") return "Waiting to start";
	const state = slotState(slot);
	if (state === "stopped") return "Stopped";
	return state === "failed" ? "Failed" : state === "done" ? "Ran" : "To come";
}

function RunDetail({
	slot,
	routine,
	color,
	bot,
	now,
	closeButton,
	onBack,
	onOpen,
}: {
	slot: Slot;
	routine: Routine | undefined;
	color: RoutineColor;
	bot: Bot | undefined;
	now: number;
	closeButton: ReactNode;
	onBack?: () => void;
	onOpen: (routine: Pick<Routine, "id" | "botId">) => void;
}) {
	const state = slotState(slot);
	const run = slot.done;
	const status =
		run?.status === "running"
			? `Running since ${time(run.startedAt)}`
			: run?.status === "queued"
				? `Waiting to start, due ${time(slot.at)}`
				: run && state === "stopped"
					? `Ran at ${time(slot.at)}, stopped after ${runDuration(run, now)}`
					: state === "failed"
						? `Failed at ${time(slot.at)}${run ? ` after ${runDuration(run, now)}` : ""}`
						: state === "done"
							? `Ran at ${time(slot.at)}${run?.endedAt ? `, took ${runDuration(run, now)}` : ""}`
							: `Runs at ${time(slot.at)}`;
	const result = run?.summary
		? run.summary
		: state === "failed"
			? "It stopped without an answer. Open the chat to see what went wrong."
			: state === "stopped"
				? "It was stopped before it finished."
				: state === "done"
					? "It ran. Its answer is in the bot's chat."
					: run
						? "Its answer shows here once the run ends."
						: "Not run yet: its answer shows here after it runs.";
	const flags = [
		routine && !routine.active ? (routine.ended ? `Ended: ${routine.ended}` : "Paused") : undefined,
		routine?.tellOnly ? "Only tells you what it finds" : undefined,
		routine?.until ? `Runs until ${routine.until}` : undefined,
		routine?.endsAt
			? `Last day ${new Date(routine.endsAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}`
			: undefined,
		run?.late ? "Started late (catching up)" : undefined,
	].filter((flag): flag is string => flag !== undefined);
	return (
		<div className="kb-calendar__detail" style={paint(color)}>
			<header className="kb-calendar__card-head">
				<span className="kb-calendar__card-date">
					{onBack && (
						<button type="button" className="kb-calendar__close" aria-label="Back to the day" onClick={onBack}>
							<ChevronLeft size={14} />
						</button>
					)}
					<span className="kb-calendar__badge" data-state={state} aria-hidden>
						<RunTile slot={slot} routine={routine} state={state} size={18} />
					</span>
					<span className="kb-calendar__card-title">
						<span>{routine?.name ?? run?.title ?? "Routine"}</span>
						<span className="kb-calendar__card-sub kb-calendar__bot">
							{bot && (
								<BotAvatar bot={bot} size={14} isPlaying={false} isFollowingPointer={false} isInteractive={false} />
							)}
							{bot?.name ?? "A bot"}
						</span>
					</span>
				</span>
				{closeButton}
			</header>
			<div className="kb-calendar__facts">
				<p className="kb-calendar__status" data-state={state}>
					{state === "failed" ? (
						<CircleAlert size={14} />
					) : state === "stopped" ? (
						<CircleMinus size={14} />
					) : state === "done" ? (
						<CircleCheck size={14} />
					) : (
						<CalendarClock size={14} />
					)}
					<span>
						{status} ·{" "}
						{new Date(slot.at).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })}
					</span>
				</p>
				<section className="kb-calendar__fact">
					<h4>{state === "failed" ? "What happened" : "Result"}</h4>
					<p className="kb-calendar__result" data-empty={!run?.summary || undefined}>
						{result}
					</p>
				</section>
				{routine?.prompt && (
					<section className="kb-calendar__fact">
						<h4>What it does</h4>
						<p className="kb-calendar__prompt">{routine.prompt}</p>
					</section>
				)}
				{routine && (
					<section className="kb-calendar__fact">
						<h4>When it runs</h4>
						<ul className="kb-calendar__when">
							{routine.triggers.map((trigger, index) => (
								<li key={index}>{triggerWords(trigger)}</li>
							))}
							{routine.nextRunAt && routine.active && <li>Next: {moment(routine.nextRunAt)}</li>}
							{routine.lastRunAt && <li>Last ran: {moment(routine.lastRunAt)}</li>}
						</ul>
					</section>
				)}
				{flags.length > 0 && (
					<ul className="kb-calendar__flags">
						{flags.map((flag) => (
							<li key={flag}>{flag}</li>
						))}
					</ul>
				)}
			</div>
			<footer className="kb-calendar__card-actions">
				{run && (
					<Button size="sm" variant="secondary" onClick={() => navigate(`/bots/${encodeURIComponent(slot.botId)}`)}>
						<MessageCircle size={14} /> Open chat
					</Button>
				)}
				<Button size="sm" variant="primary" onClick={() => onOpen({ id: slot.routineId, botId: slot.botId })}>
					<SquarePen size={14} /> Open routine
				</Button>
			</footer>
		</div>
	);
}

const day = (at: number) => new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" });

function CalendarFeed() {
	const store = useStore();
	const toast = useToast();
	const copyText = useCopy();
	const { data: state, error, reload } = useResource("routine-feed", (api) => api.routineFeed({}));
	const [url, setUrl] = useState<string>();
	const [busy, setBusy] = useState(false);
	const [opened] = useState(Date.now);
	const make = async () => {
		setBusy(true);
		try {
			setUrl((await store.api.mintRoutineFeed({})).url);
			reload();
		} finally {
			setBusy(false);
		}
	};
	const stop = async () => {
		setBusy(true);
		try {
			await store.api.stopRoutineFeed({});
			setUrl(undefined);
			reload();
			toast({ text: "The calendar link is off", detail: "Calendars that used it stop updating.", tone: "success" });
		} finally {
			setBusy(false);
		}
	};
	const copy = async () => {
		if (!url) return;
		if (await copyText(url)) toast({ text: "Copied the calendar link", tone: "success" });
	};
	return (
		<Popover
			label="Subscribe in a calendar app"
			align="end"
			className="kb-feed"
			onOpenChange={(open) => (open ? reload() : setUrl(undefined))}
			trigger={
				<button type="button" className="kb-calendar__tool kb-calendar__subscribe">
					<Link size={14} /> Subscribe
				</button>
			}
		>
			<div className="kb-feed__body">
				<p className="kb-feed__title">See routines in your calendar</p>
				<p className="kb-settings__hint">
					Google Calendar, Apple Calendar and Outlook can subscribe to a private link that lists every scheduled run of
					the next 30 days. It names each routine and its bot, not what it does.
				</p>
				{url ? (
					<>
						<div className="kb-feed__link">
							<Input aria-label="Calendar link" readOnly value={url} onFocus={(e) => e.currentTarget.select()} />
							<Button size="sm" variant="secondary" aria-label="Copy calendar link" onClick={() => void copy()}>
								<Copy size={14} />
							</Button>
						</div>
						<p className="kb-settings__hint">
							Copy it now: it is shown only once, and it works like a password. In Google Calendar: Other calendars,
							then From URL.
						</p>
					</>
				) : state?.on ? (
					<p className="kb-settings__hint">
						A link is on since {day(state.createdAt ?? opened)}
						{state.lastReadAt
							? `; a calendar last read it ${day(state.lastReadAt)}`
							: ", and no calendar has read it yet"}
						.
					</p>
				) : (
					!state && <NotLoaded error={error} onRetry={reload} what="whether a link is on" />
				)}
				<div className="kb-feed__actions">
					{state?.on && (
						<Button size="sm" variant="subtle" disabled={busy} onClick={() => void stop()}>
							Turn off
						</Button>
					)}
					{state && (
						<Button size="sm" variant="primary" disabled={busy} onClick={() => void make()}>
							{state.on ? "Make a new link" : "Make a calendar link"}
						</Button>
					)}
				</div>
			</div>
		</Popover>
	);
}
