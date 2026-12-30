import { type Bot, isReminder, type Routine } from "@heygofer/protocol";
import { CalendarClock, Plus } from "../../primitives/icons/index.ts";
import { Toggle } from "../../primitives/Toggle.tsx";
import { useToast } from "../../primitives/Toast.tsx";
import { NotLoaded } from "../../primitives/settings-parts.tsx";
import { navigate, setViewParam } from "../../framework/routes.ts";
import { useResource, useStore } from "../../client/store.ts";
import { triggerWords } from "../../framework/schedule-words.ts";
import { PHONE_QUERY } from "../../framework/platform.ts";

export function routineState(routine: Routine): string {
	if (routine.ended && !routine.active) return "Ended";
	if (routine.active)
		return routine.endsAt
			? `On, until ${new Date(routine.endsAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}`
			: "On";
	return isReminder(routine.triggers) && routine.lastRunAt ? "Done" : "Paused";
}

const routinePath = (botId: string, id = "new") =>
	`/bots/${encodeURIComponent(botId)}/routines/${encodeURIComponent(id)}`;

export function RoutineList({ bot }: { bot: Bot }) {
	const { data, error, reload } = useResource(`routines:${bot.id}`, (api) => api.listRoutines({ botId: bot.id }));
	const routines = data?.routines ?? [];
	const head = (
		<div className="kb-group__title kb-group__title--action">
			<span>Routines</span>
			<span className="kb-group__actions">
				<button type="button" className="kb-browser__more" onClick={() => navigate({ name: "routines" })}>
					<CalendarClock size={12} /> Calendar
				</button>
				<button type="button" className="kb-browser__more" onClick={() => navigate(routinePath(bot.id))}>
					<Plus size={12} /> New routine
				</button>
			</span>
		</div>
	);
	if (data === undefined)
		return (
			<section className="kb-group">
				{head}
				<NotLoaded error={error} onRetry={reload} what="the routines" />
			</section>
		);
	if (routines.length === 0)
		return (
			<section className="kb-group">
				{head}
				<p className="kb-pane__empty">
					Routines are recurring tasks this bot runs on a schedule. Add one here, or ask it in chat.
				</p>
			</section>
		);
	return (
		<section className="kb-group">
			{head}
			<ul className="kb-group__list" data-bot-color={bot.avatar.color}>
				{routines.map((routine) => (
					<RoutineRow key={routine.id} bot={bot} routine={routine} />
				))}
			</ul>
		</section>
	);
}

export function whenLine(routine: Routine, names?: ReadonlyMap<string, string>): string {
	const schedule = routine.triggers.find((trigger) => trigger.kind === "schedule");
	const first = schedule ?? routine.triggers[0];
	const after = routine.chain?.after?.[0];
	const base = first
		? triggerWords(first)
		: after
			? `After “${names?.get(after) ?? "another routine"}”`
			: "When you run it";
	if (!routine.watch) return base;
	const host = (() => {
		try {
			return new URL(routine.watch.url).hostname;
		} catch {
			return routine.watch.url;
		}
	})();
	const what =
		routine.watch.kind === "price"
			? `the price on ${host}`
			: routine.watch.kind === "feed"
				? `new posts on ${host}`
				: host;
	return `${base}, if ${what} changed`;
}

function RoutineRow({ bot, routine }: { bot: Bot; routine: Routine }) {
	const store = useStore();
	const toast = useToast();
	const state = routineState(routine);
	const hint = routine.active ? whenLine(routine) : state;
	return (
		<li className="kb-routine-row">
			<button
				type="button"
				className="kb-routine-row__open"
				aria-label={`Open the ${routine.name} conversation, ${hint}`}
				onClick={() =>
					matchMedia(PHONE_QUERY).matches
						? navigate(`/bots/${encodeURIComponent(bot.id)}?routine=${encodeURIComponent(routine.id)}`)
						: setViewParam("routine", routine.id)
				}
			>
				<span className="kb-routine-row__name">{routine.name}</span>
				<span className="kb-routine-row__when">{hint}</span>
			</button>
			<Toggle
				label={routine.active ? `Pause ${routine.name}` : `Turn on ${routine.name}`}
				checked={routine.active}
				onCheckedChange={(active) =>
					void store.api.updateRoutine({ id: routine.id, active }).then(
						() => {
							store.reload(`routines:${bot.id}`);
							store.reload("routines:all");
							store.reloadAll("routine-calendar:");
						},
						(error: unknown) =>
							toast({
								text: `Couldn't ${active ? "turn on" : "pause"} ${routine.name}`,
								detail: error instanceof Error ? error.message : undefined,
								tone: "warning",
							}),
					)
				}
			/>
		</li>
	);
}
