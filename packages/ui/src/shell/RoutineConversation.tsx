import type { Bot, ConversationView, Entry, Routine } from "@heygofer/protocol";
import { type CSSProperties, useMemo, useState } from "react";
import { BotAvatar } from "../primitives/avatar/BotAvatar.tsx";
import { Thread } from "../features/chat/Thread.tsx";
import { ChevronRight, Pause, Pencil, Play } from "../primitives/icons/index.ts";
import { RoutineMark } from "../shared/routines/RoutineRun.tsx";
import { Button } from "../primitives/Button.tsx";
import { useToast } from "../primitives/Toast.tsx";
import { navigate, setViewParam, useRedirect, withoutViewParam } from "../framework/routes.ts";
import { type Gap, holds, pageBefore, type ShownChat } from "../client/older-messages.ts";
import { useResource, useStore } from "../client/store.ts";
import { busyInRoutine, routineEntries } from "../features/routines/conversation.ts";
import { routineColor } from "../shared/routines/routine-color.ts";
import { routineState } from "../features/routines/RoutineList.tsx";
import { triggerWords } from "../framework/schedule-words.ts";
import { useEscapeLayer } from "../framework/escape.ts";
import { useDerivedState, usePromise } from "../framework/hooks.ts";

function useConversationRoutine(botId: string, routineId: string) {
	const { data } = useResource(`routines:${botId}`, (api) => api.listRoutines({ botId }));
	const routine = data?.routines.find((candidate) => candidate.id === routineId);
	const color = routineColor(routine);
	return { routine, color, loaded: data !== undefined };
}

const paint = (color: string) => ({ "--kb-routine": `var(--kb-routine-${color})` }) as CSSProperties;

export const closeRoutineConversation = () => navigate(withoutViewParam("routine", "entry"));

export const openRoutineConversation = (routineId: string) => setViewParam("routine", routineId);

export function RoutineHeader({ bot, routineId }: { bot: Bot; routineId: string }) {
	const { routine, color } = useConversationRoutine(bot.id, routineId);
	return (
		<div role="group" data-ref="chat-header" style={{ display: "flex", justifyContent: "center", minWidth: 0 }}>
			<div
				role="heading"
				aria-level={1}
				aria-label={routine ? `${routine.name}, a routine of ${bot.name}` : bot.name}
				className="kb-identity kb-exchange-head kb-routine-head"
				data-ref="routine-header"
				style={paint(color)}
			>
				<button
					type="button"
					className="kb-routine-head__back"
					aria-label={`Back to the chat with ${bot.name}`}
					onClick={closeRoutineConversation}
				>
					<BotAvatar bot={bot} size={24} />
					<span className="kb-identity__name">{bot.name}</span>
				</button>
				{routine && (
					<span className="kb-exchange-head__tail">
						<span className="kb-exchange-head__tail-inner">
							<span className="kb-routine-head__sep" aria-hidden="true">
								<ChevronRight size={14} strokeWidth={2} />
							</span>
							<span className="kb-routine-head__routine">
								<RoutineMark routine={routine} size={16} />
								<span className="kb-identity__name" title={routine.name}>
									{routine.name}
								</span>
							</span>
						</span>
					</span>
				)}
			</div>
		</div>
	);
}

function nextRunWords(at: number, now = Date.now()): string {
	const soon = at - now < 6 * 86_400_000;
	return new Date(at).toLocaleString(undefined, {
		weekday: "short",
		...(soon ? {} : { month: "short", day: "numeric" }),
		hour: "numeric",
		minute: "2-digit",
	});
}

function RoutineIntro({
	bot,
	routine,
	empty,
	onChanged,
}: {
	bot: Bot;
	routine: Routine;
	empty: boolean | undefined;
	onChanged: () => void;
}) {
	const store = useStore();
	const toast = useToast();
	const [busy, setBusy] = useState<"run" | "pause" | undefined>();
	const when = routine.triggers.length
		? routine.triggers.map((trigger) => triggerWords(trigger)).join(" · ")
		: "No trigger yet";
	const next = routine.active && routine.nextRunAt ? `Next ${nextRunWords(routine.nextRunAt)}` : undefined;
	const runNow = async () => {
		setBusy("run");
		try {
			await store.api.testRoutine({ id: routine.id });
			toast({ text: `Running "${routine.name}" now`, detail: "Its run shows here.", tone: "success", bot });
		} catch (error) {
			toast({ text: "It did not run", detail: (error as Error).message, tone: "error", bot });
		} finally {
			setBusy(undefined);
		}
	};
	const togglePause = async () => {
		setBusy("pause");
		try {
			await store.api.updateRoutine({ id: routine.id, active: !routine.active });
			onChanged();
		} catch (error) {
			toast({ text: "It did not change", detail: (error as Error).message, tone: "error", bot });
		} finally {
			setBusy(undefined);
		}
	};
	return (
		<header className="kb-entry kb-routine-intro" data-ref="routine-intro">
			<span className="kb-routine-intro__badge" aria-hidden="true">
				<RoutineMark routine={routine} size={24} />
			</span>
			<h2 className="kb-routine-intro__name">{routine.name}</h2>
			<p className="kb-routine-intro__when">
				{when}
				{next ? ` · ${next}` : ""}
			</p>
			<p className="kb-routine-intro__state" data-state={routine.active ? "on" : "off"}>
				{routineState(routine)}
			</p>
			<div className="kb-routine-intro__actions">
				<Button size="sm" variant="secondary" disabled={busy !== undefined} onClick={() => void runNow()}>
					<Play size={14} /> Run now
				</Button>
				<Button
					size="sm"
					variant="secondary"
					onClick={() =>
						navigate(
							`/bots/${encodeURIComponent(bot.id)}/routines/${encodeURIComponent(routine.id)}?routine=${encodeURIComponent(routine.id)}`,
						)
					}
				>
					<Pencil size={14} /> Edit
				</Button>
				<Button size="sm" variant="secondary" disabled={busy !== undefined} onClick={() => void togglePause()}>
					{routine.active ? (
						<>
							<Pause size={14} /> Pause
						</>
					) : (
						<>
							<Play size={14} /> Resume
						</>
					)}
				</Button>
			</div>
			<p className="kb-routine-intro__hint">
				{empty
					? `No runs yet. Each run and anything you say about it collects here; your chat with ${bot.name} shows a line for each run.`
					: `Each run and anything you say about it collects here. ${bot.name} knows which routine you mean.`}
			</p>
			{empty === undefined && (
				<span className="kb-typing kb-routine-intro__loading" role="status" aria-label="Loading its runs">
					<span />
					<span />
					<span />
				</span>
			)}
		</header>
	);
}

export function RoutineSheet({
	bot,
	routineId,
	view,
}: {
	bot: Bot;
	routineId: string;
	view: ConversationView | undefined;
}) {
	const store = useStore();
	const { routine, color, loaded } = useConversationRoutine(bot.id, routineId);
	const history = usePromise(
		() =>
			store.api
				.getHistory({ botId: bot.id, routineId, limit: 200 })
				.catch((): ConversationView => ({ entries: [], running: false, hasEarlier: false })),
		[store, bot.id, routineId],
	);
	const [older, setOlder] = useDerivedState<ConversationView | undefined>(undefined, [history.data]);
	const past = history.loading ? undefined : (older ?? history.data);
	const pageFrom = (before: string, shows?: (entries: readonly Entry[]) => Entry[]) =>
		pageBefore((from) => store.api.getHistory({ botId: bot.id, routineId, before: from, limit: 200 }), before, shows);
	const keep = (page: ConversationView) => setOlder({ ...page, entries: [...page.entries, ...(past?.entries ?? [])] });
	const showOlder = async ({ page: before }: Gap) => {
		const page = await pageFrom(before);
		return () => keep(page);
	};
	const seek = async (entryId: string) => {
		const page = await pageFrom(past!.from!, (entries) => (holds(entries, entryId) ? [...entries] : []));
		const found = holds(page.entries, entryId);
		if (found) keep(page);
		return found;
	};
	const [closing, setClosing] = useState(false);
	const [first] = useState(routineId);
	const switched = routineId !== first;
	const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
	const close = () => (reducedMotion ? closeRoutineConversation() : setClosing(true));
	useEscapeLayer((event) => {
		if (event.target instanceof HTMLTextAreaElement && event.target.value !== "") return false;
		close();
	});
	useRedirect(loaded && !routine ? withoutViewParam("routine", "entry") : undefined);
	const refId = routine?.id ?? routineId;
	const refName = routine?.name ?? "";
	const shown = useMemo<ShownChat | undefined>(() => {
		const ref = { id: refId, name: refName };
		const from = past?.hasEarlier ? past.from : undefined;
		return (
			view && {
				...view,
				entries: routineEntries(view.entries, past?.entries ?? [], ref),
				running: busyInRoutine(view, ref),
				hasEarlier: from !== undefined,
				gaps: from === undefined ? undefined : [{ before: past?.entries[0]?.id ?? "", page: from, between: false }],
			}
		);
	}, [view, past, refId, refName]);
	const reload = () => {
		store.reload(`routines:${bot.id}`);
		store.reload("routines:all");
	};
	return (
		<section
			className="kb-exchange-sheet kb-routine-sheet"
			aria-label={routine ? `${routine.name} conversation` : "Routine conversation"}
			data-closing={closing ? "" : undefined}
			data-switched={switched ? "" : undefined}
			data-ref="routine-sheet"
			style={paint(color)}
			onAnimationEnd={(event) => closing && event.target === event.currentTarget && closeRoutineConversation()}
		>
			{routine && (
				<div key={routine.id} className="kb-routine-sheet__content">
					<Thread
						target={{ botId: bot.id }}
						view={shown}
						busy={view?.running}
						name={bot.name}
						botId={bot.id}
						routineId={routine.id}
						onOlder={showOlder}
						onSeek={seek}
						placeholder={`Message ${bot.name} about ${routine.name}`}
						intro={
							<RoutineIntro
								bot={bot}
								routine={routine}
								empty={past === undefined || !shown ? undefined : shown.entries.length === 0}
								onChanged={reload}
							/>
						}
					/>
				</div>
			)}
		</section>
	);
}
