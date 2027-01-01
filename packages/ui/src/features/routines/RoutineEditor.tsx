import {
	ApiError,
	type Bot,
	freeRoutineColor,
	type Grant,
	ROUTINE_COLORS,
	type Routine,
	type RoutineColor,
	type RoutineWatch,
	type Trigger,
} from "@heygofer/protocol";
import { type CSSProperties, useRef, useState, type Ref, useImperativeHandle } from "react";
import { createPortal } from "react-dom";
import { ModelPicker } from "../../shared/models/ModelPicker.tsx";
import { Button } from "../../primitives/Button.tsx";
import { Sheet } from "../../primitives/Sheet.tsx";
import { Input, Textarea } from "../../primitives/Input.tsx";
import { Toggle } from "../../primitives/Toggle.tsx";
import { useToast } from "../../primitives/Toast.tsx";
import { NotLoaded } from "../../primitives/settings-parts.tsx";
import { useViewParam } from "../../framework/routes.ts";
import { useResource, useStore, useReloadOnOpen } from "../../client/store.ts";
import { GrantEditor } from "./GrantEditor.tsx";
import { RunHistory } from "../../shared/routines/RunHistory.tsx";
import { AddTrigger, TriggerCard } from "./TriggerPicker.tsx";
import { Confirm, DiscardChanges } from "../../primitives/Confirm.tsx";
import { Select } from "../../primitives/Select.tsx";
import { ChevronRight } from "../../primitives/icons/index.ts";
import { mainSchedule, WhenPicker } from "./WhenPicker.tsx";

const EMPTY_GRANT: Grant = { actions: [], targets: [], limits: {} };

export function dayOf(at: number): string {
	const date = new Date(at);
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function newEnd(day: string, saved: number | undefined): number | null | undefined {
	if (day === (saved ? dayOf(saved) : "")) return undefined;
	return day ? endOfDay(day) : null;
}

export function endOfDay(day: string): number {
	const [year, month, date] = day.split("-").map(Number);
	return new Date(year!, month! - 1, date! + 1).getTime() - 1;
}

const NAME_CHARS = 48;

export function autoRoutineName(prompt: string): string {
	const clause =
		prompt
			.trim()
			.replace(/^please\s+/i, "")
			.split(/[.!?\n:;]/)[0]
			?.trim() ?? "";
	if (!clause) return "";
	const named = clause.charAt(0).toLocaleUpperCase() + clause.slice(1);
	if (named.length <= NAME_CHARS) return named;
	const cut = named.slice(0, NAME_CHARS);
	const space = cut.lastIndexOf(" ");
	return `${(space > 16 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

const watchable = (url: string) => {
	try {
		return ["http:", "https:"].includes(new URL(url.trim()).protocol);
	} catch {
		return false;
	}
};

const WATCH_KINDS = [
	{ value: "page", label: "A page" },
	{ value: "feed", label: "A feed" },
	{ value: "price", label: "A price" },
];

export function endedText(routine: Pick<Routine, "ended" | "endsAt">): string {
	if (routine.ended?.startsWith("Reached: ")) return `Ended: ${routine.ended.slice("Reached: ".length)}`;
	return routine.endsAt
		? `Ended after ${new Date(routine.endsAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}`
		: "Ended";
}

export function RoutineEditor({ bot, routineId, onClose }: { bot: Bot; routineId?: string; onClose: () => void }) {
	const {
		data: existing,
		error,
		reload,
	} = useResource(`routine:${routineId ?? "new"}`, (api) =>
		routineId ? api.getRoutine({ id: routineId }) : Promise.resolve(undefined),
	);
	useReloadOnOpen(routineId ? [`routine:${routineId}`] : []);
	const [footer, setFooter] = useState<HTMLDivElement | null>(null);
	const editor = useRef<EditorHandle>(null);
	const [leaving, setLeaving] = useState(false);
	const close = () => (editor.current?.dirty ? setLeaving(true) : onClose());
	const ready = !routineId || existing !== undefined;
	return (
		<Sheet
			open
			onOpenChange={(open) => !open && close()}
			title={routineId ? (existing?.name ?? "Routine") : "New routine"}
			subtitle={bot.name}
			width={520}
			className="kb-routine-sheet"
			dataRef="routine-sheet"
			footer={<div ref={setFooter} className="kb-routine__footer" />}
		>
			{!ready && <NotLoaded error={error} onRetry={reload} gone="This routine does not exist, or it was deleted." />}
			{ready && (
				<Editor
					key={routineId ?? "new"}
					bot={bot}
					routine={existing}
					footer={footer}
					handle={editor}
					onClose={onClose}
				/>
			)}
			{leaving && (
				<DiscardChanges onDiscard={onClose} onClose={() => setLeaving(false)}>
					What you changed in this routine has not been saved.
				</DiscardChanges>
			)}
		</Sheet>
	);
}

function formOf(routine: Routine | undefined, bot: Bot, skill: string | null) {
	return {
		name: routine?.name ?? "",
		prompt: routine?.prompt ?? (skill ? `Use the "${skill}" skill.` : ""),
		triggers: routine?.triggers ?? [{ kind: "schedule" as const, cron: "0 9 * * *", timeZone: localZone() }],
		grant: routine?.grant ?? EMPTY_GRANT,
		active: routine?.active ?? true,
		ownModel: routine?.model !== undefined,
		model: routine?.model ?? bot.model,
		endDate: routine?.endsAt ? dayOf(routine.endsAt) : "",
		until: routine?.until ?? "",
		tellOnly: routine?.tellOnly === true,
		beside: routine?.whenBusy !== "wait",
		color: routine?.color,
		watching: routine?.watch !== undefined,
		watch: routine?.watch ?? ({ kind: "page", url: "" } as RoutineWatch),
	};
}
const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
type Form = ReturnType<typeof formOf>;

interface EditorHandle {
	dirty: boolean;
}

function Editor({
	bot,
	routine,
	footer,
	handle,
	onClose,
}: {
	bot: Bot;
	routine?: Routine;
	footer: HTMLDivElement | null;
	handle: Ref<EditorHandle>;
	onClose: () => void;
}) {
	const store = useStore();
	const toast = useToast();
	const [requestId] = useState(() => crypto.randomUUID());
	const skill = useViewParam("skill");
	const start = formOf(routine, bot, skill);
	const [name, setName] = useState(start.name);
	const [prompt, setPrompt] = useState(start.prompt);
	const [triggers, setTriggers] = useState<Trigger[]>(start.triggers);
	const [grant, setGrant] = useState<Grant>(start.grant);
	const [active, setActive] = useState(start.active);
	const [ownModel, setOwnModel] = useState(start.ownModel);
	const [model, setModel] = useState(start.model);
	const [endDate, setEndDate] = useState(start.endDate);
	const [until, setUntil] = useState(start.until);
	const [tellOnly, setTellOnly] = useState(start.tellOnly);
	const [beside, setBeside] = useState(start.beside);
	const [watching, setWatching] = useState(start.watching);
	const [watch, setWatch] = useState<RoutineWatch>(start.watch);
	const [more, setMore] = useState(
		() =>
			start.triggers.some((t) => t.kind !== "schedule") ||
			start.grant.actions.length > 0 ||
			start.grant.targets.length > 0 ||
			start.ownModel ||
			Boolean(start.endDate || start.until) ||
			start.tellOnly ||
			!start.beside,
	);
	const { data: everyRoutine } = useResource("routines:all", (api) => api.listRoutines({}));
	const [color, setColor] = useState<RoutineColor | undefined>(start.color);
	const shownColor =
		color ?? freeRoutineColor((everyRoutine?.routines ?? []).filter((r) => r.id !== routine?.id).map((r) => r.color));
	const [busy, setBusy] = useState(false);
	const [testing, setTesting] = useState(false);
	const [deleting, setDeleting] = useState(false);
	const [today] = useState(() => dayOf(Date.now()));
	const [version, setVersion] = useState(routine?.updatedAt);
	const [base, setBase] = useState<Form>(start);
	const [newer, setNewer] = useState<Routine>();
	const runsKey = `runs:routine:${routine?.id}`;
	const { data: runs } = useResource(runsKey, (api) =>
		routine ? api.listRuns({ routineId: routine.id }) : Promise.resolve({ runs: [] }),
	);
	const current: Form = {
		name,
		prompt,
		triggers,
		grant,
		active,
		ownModel,
		model,
		endDate,
		until,
		tellOnly,
		beside,
		color,
		watching,
		watch,
	};
	const dirty = JSON.stringify(current) !== JSON.stringify(base);
	useImperativeHandle(handle, () => ({ dirty }), [dirty]);
	const take = (next: Routine) => {
		const form = formOf(next, bot, skill);
		setBase(form);
		setName(form.name);
		setPrompt(form.prompt);
		setTriggers(form.triggers);
		setGrant(form.grant);
		setActive(form.active);
		setOwnModel(form.ownModel);
		setModel(form.model);
		setEndDate(form.endDate);
		setUntil(form.until);
		setTellOnly(form.tellOnly);
		setBeside(form.beside);
		setColor(form.color);
		setWatching(form.watching);
		setWatch(form.watch);
		setVersion(next.updatedAt);
		setNewer(undefined);
	};
	const [seenAt, setSeenAt] = useState<number>();
	if (routine?.updatedAt !== undefined && routine.updatedAt !== seenAt) {
		setSeenAt(routine.updatedAt);
		if (routine.updatedAt !== version) {
			if (dirty) setNewer(routine);
			else take(routine);
		}
	}

	const scheduled = mainSchedule(triggers) !== -1;
	const watchOn = watching && scheduled;
	const watchBad = watchOn && !watchable(watch.url);
	const fields = {
		name: name.trim() || autoRoutineName(prompt),
		prompt,
		triggers,
		grant,
		active,
		color: shownColor,
		model: ownModel ? model : routine?.model ? null : undefined,
		tellOnly,
		whenBusy: beside ? ("alongside" as const) : ("wait" as const),
		endsAt: newEnd(endDate, (newer ?? routine)?.endsAt),
		until: until.trim() || (routine?.until ? null : undefined),
		watch: watchOn ? { ...watch, url: watch.url.trim() } : routine?.watch ? null : undefined,
	};
	const canSave = Boolean(prompt.trim() && fields.name) && !watchBad && !busy;
	const save = async (over?: number, stay?: boolean): Promise<boolean> => {
		setBusy(true);
		const seen = over ?? version;
		try {
			if (routine) {
				const saved = await store.api.updateRoutine({
					id: routine.id,
					...fields,
					...(seen === undefined ? {} : { ifUpdatedAt: seen }),
				});
				setBase(current);
				setVersion(saved.updatedAt);
				setNewer(undefined);
				store.reload(`routine:${routine.id}`);
			} else {
				await store.api.createRoutine({ botId: bot.id, ...fields, requestId });
			}
			store.reload(`routines:${bot.id}`);
			store.reload("routines:all");
			store.reloadAll("routine-calendar:");
			store.reloadAll("runs:");
			if (stay) return true;
			toast({ text: `Saved "${fields.name}"`, tone: "success", bot, mood: "approving" });
			onClose();
			return true;
		} catch (error) {
			if (!(error instanceof ApiError && error.status === 409) || !routine) throw error;
			const latest = await store.api.getRoutine({ id: routine.id });
			setNewer(latest);
			return false;
		} finally {
			setBusy(false);
		}
	};
	const testRun = async (id: string) => {
		if (testing) return;
		setTesting(true);
		const edited = dirty;
		let saved = false;
		try {
			if (edited && !(await save(undefined, true))) return;
			saved = edited;
			await store.api.testRoutine({ id });
			store.reload(runsKey);
			toast({
				text: edited ? "Saved, and test run started" : "Test run started",
				detail: `"${fields.name}" shows in the chat and in Run history.`,
				tone: "success",
				bot,
				mood: "working",
			});
		} catch (error) {
			if (!saved || !(error instanceof ApiError) || error.status === 401) throw error;
			toast({ text: "Saved, but the test run did not start", detail: error.message, tone: "error" });
		} finally {
			setTesting(false);
		}
	};
	return (
		<div className="kb-routine">
			<label className="kb-settings__field">
				<span className="kb-settings__label">Name</span>
				<Input
					placeholder={autoRoutineName(prompt) || "Named from what it does"}
					value={name}
					onChange={(e) => setName(e.target.value)}
				/>
			</label>
			<div className="kb-settings__field">
				<span className="kb-settings__label">When</span>
				<WhenPicker triggers={triggers} onChange={setTriggers} />
			</div>
			<label className="kb-settings__field">
				<span className="kb-settings__label">What to do</span>
				<Textarea
					placeholder="Summarise yesterday's merged pull requests and post them in #standup."
					rows={4}
					value={prompt}
					onChange={(e) => setPrompt(e.target.value)}
				/>
			</label>
			{routine?.note && <p className="kb-settings__hint">From the import: {routine.note}</p>}
			{scheduled && (
				<section className="kb-settings__field kb-routine__watch" aria-label="Watch">
					<div className="kb-routine__head">
						<span>Only wake the bot when this changes</span>
						<Toggle label="Only wake the bot when this changes" checked={watching} onCheckedChange={setWatching} />
					</div>
					{watching && (
						<>
							<div className="kb-when">
								<Select
									label="What to check"
									value={watch.kind}
									options={WATCH_KINDS}
									onValueChange={(kind) => setWatch({ ...watch, kind: kind as RoutineWatch["kind"] })}
								/>
								<Input
									type="url"
									inputMode="url"
									aria-label="Web address to check"
									placeholder="https://"
									className="kb-routine__watch-url"
									value={watch.url}
									onChange={(e) => setWatch({ ...watch, url: e.target.value })}
								/>
							</div>
							<p className="kb-settings__hint" data-tone={watchBad && watch.url.trim() ? "warning" : undefined}>
								{watchBad && watch.url.trim()
									? "That isn't a web address: it starts with https://."
									: "Checked in plain code at its times, at no cost. The bot runs only when something changed, and a check that keeps failing tells you."}
							</p>
						</>
					)}
				</section>
			)}
			<button
				type="button"
				className="kb-routine__more"
				aria-expanded={more}
				data-ref="routine-more"
				onClick={() => setMore((open) => !open)}
			>
				<ChevronRight size={12} className="kb-routine__more-chevron" aria-hidden />
				More options
			</button>
			{more && (
				<div className="kb-routine__options">
					<section className="kb-settings__field" aria-label="Triggers">
						<div className="kb-routine__head">
							<span className="kb-settings__label">Other triggers</span>
							<AddTrigger onAdd={(trigger) => setTriggers((list) => [...list, trigger])} />
						</div>
						<p className="kb-settings__hint">
							Also run it when something happens: a GitHub event, an email, a webhook.
						</p>
						{triggers.map(
							(trigger, i) =>
								i !== mainSchedule(triggers) && (
									<TriggerCard
										key={i}
										trigger={trigger}
										routineId={routine?.id}
										onSaved={setVersion}
										onChange={(next) => setTriggers((list) => list.map((t, j) => (j === i ? next : t)))}
										onRemove={() => setTriggers((list) => list.filter((_, j) => j !== i))}
									/>
								),
						)}
					</section>
					{(triggers.some((t) => t.kind !== "schedule") || grant.actions.length > 0 || grant.targets.length > 0) && (
						<GrantEditor value={grant} onChange={setGrant} />
					)}
					<RoutineColorField value={shownColor} onChange={setColor} />
					<section className="kb-settings__field">
						<div className="kb-routine__head">
							<span>Use its own model</span>
							<Toggle label="Use its own model" checked={ownModel} onCheckedChange={setOwnModel} />
						</div>
						{ownModel && <ModelPicker thinking value={model} onChange={(next) => next && setModel(next)} />}
					</section>
					<section className="kb-settings__field" aria-label="When it stops">
						<span className="kb-settings__label">When it stops</span>
						<div className="kb-routine__head">
							<span>Last day</span>
							<Input
								type="date"
								aria-label="Last day"
								className="kb-routine__date"
								min={today}
								value={endDate}
								onChange={(e) => setEndDate(e.target.value)}
							/>
						</div>
						<Input
							aria-label="Runs until"
							placeholder="Runs until… (the order ships)"
							maxLength={500}
							value={until}
							onChange={(e) => setUntil(e.target.value)}
						/>
						<p className="kb-settings__hint">
							{until.trim()
								? "The bot ends it once that happens, and says so in the chat."
								: "Leave both empty to run until you turn it off."}
						</p>
					</section>
					<section className="kb-settings__field">
						<div className="kb-routine__head">
							<span>Only tell me what it finds</span>
							<Toggle label="Only tell me what it finds" checked={tellOnly} onCheckedChange={setTellOnly} />
						</div>
						{tellOnly && (
							<p className="kb-settings__hint">It reports and changes nothing: any action asks you first.</p>
						)}
					</section>
					<section className="kb-settings__field">
						<div className="kb-routine__head">
							<span>Run on time when the bot is busy</span>
							<Toggle label="Run on time when the bot is busy" checked={beside} onCheckedChange={setBeside} />
						</div>
						<p className="kb-settings__hint">
							{beside
								? "If the bot is in the middle of something, this runs beside the chat and posts there when done."
								: "If the bot is in the middle of something, this waits, and joins that work after 5 minutes."}
						</p>
					</section>
					<div className="kb-routine__head">
						<span>Active</span>
						<Toggle label="Active" checked={active} onCheckedChange={setActive} />
					</div>
				</div>
			)}
			{routine?.ended && !active && <p className="kb-settings__hint">{endedText(routine)}</p>}
			{footer &&
				createPortal(
					<>
						{newer && (
							<div className="kb-routine__newer" role="status">
								<p>This routine was changed elsewhere (in another tab, or by {bot.name}) while you were editing it.</p>
								<div className="kb-routine__newer-actions">
									<Button variant="secondary" size="sm" onClick={() => take(newer)}>
										Use the latest
									</Button>
									<Button
										variant="secondary"
										size="sm"
										disabled={!canSave}
										onClick={() => {
											setVersion(newer.updatedAt);
											void save(newer.updatedAt);
										}}
									>
										Save my changes
									</Button>
								</div>
							</div>
						)}
						{routine ? (
							<Button variant="secondary" size="sm" className="kb-routine__delete" onClick={() => setDeleting(true)}>
								Delete
							</Button>
						) : (
							<Button variant="secondary" size="sm" className="kb-routine__delete" onClick={onClose}>
								Cancel
							</Button>
						)}
						{routine && (
							<Button
								variant="secondary"
								size="sm"
								disabled={testing || (dirty && (!canSave || newer !== undefined))}
								onClick={() => void testRun(routine.id)}
							>
								{testing ? "Starting…" : dirty ? "Save and test run" : "Test run"}
							</Button>
						)}
						<Button variant="primary" size="sm" disabled={!canSave} onClick={() => void save()}>
							Save routine
						</Button>
					</>,
					footer,
				)}
			{routine && (
				<section className="kb-settings__field" aria-label="Run history">
					<span className="kb-settings__label">Run history</span>
					{runs !== undefined && <RunHistory runs={runs.runs} onChange={() => store.reload(runsKey)} />}
				</section>
			)}
			{routine && deleting && (
				<Confirm
					danger
					title={`Delete ${routine.name}?`}
					action="Delete"
					pending="Deleting…"
					onConfirm={() =>
						store.api.deleteRoutine({ id: routine.id }).then(() => {
							store.reload(`routines:${bot.id}`);
							store.reload("routines:all");
							onClose();
						})
					}
					onClose={() => setDeleting(false)}
				>
					It will no longer run. This cannot be undone.
				</Confirm>
			)}
		</div>
	);
}

function RoutineColorField({ value, onChange }: { value: RoutineColor; onChange: (color: RoutineColor) => void }) {
	return (
		<div className="kb-settings__field">
			<span className="kb-settings__label" id="routine-color-label">
				Colour on the calendar
			</span>
			<div className="kb-swatches" role="radiogroup" aria-labelledby="routine-color-label">
				{ROUTINE_COLORS.map((color) => (
					<button
						key={color}
						type="button"
						role="radio"
						aria-checked={value === color}
						aria-label={color}
						className="kb-swatch"
						style={{ "--kb-swatch": `var(--kb-routine-${color})` } as CSSProperties}
						onClick={() => onChange(color)}
					/>
				))}
			</div>
		</div>
	);
}
