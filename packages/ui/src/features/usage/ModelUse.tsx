import { useEscapeLayer } from "../../framework/escape.ts";
import type { Account as AccountData, Bot, CapLimits, CapState, UsageCaps as Caps, UsageRow } from "@heygofer/protocol";
import { useId, useRef, useState } from "react";
import { BotAvatarView } from "../../primitives/avatar/BotAvatarView.tsx";
import { Users } from "../../primitives/icons/index.ts";
import { Button } from "../../primitives/Button.tsx";
import { Input } from "../../primitives/Input.tsx";
import { Select } from "../../primitives/Select.tsx";
import { NotLoaded, SettingsSection } from "../../primitives/settings-parts.tsx";
import { BOTS, type BotList, useResource, useStore } from "../../client/store.ts";
import { around, capPeriod, paceOf } from "./pace.ts";
import { PaceMark } from "./PaceMark.tsx";
import { limitsOf } from "../../shared/UsageCaps.tsx";
import { useLayoutMeasure } from "../../framework/hooks.ts";
import { downloadCsv, routineNamer, usageCsv } from "./usage-csv.ts";

type Field = keyof CapLimits;
type Draft = Record<Field, string>;

const FIELDS: { field: Field; unit: "usd" | "tokens"; period: "day" | "month" }[] = [
	{ field: "dailyUsd", unit: "usd", period: "day" },
	{ field: "monthlyUsd", unit: "usd", period: "month" },
	{ field: "dailyTokens", unit: "tokens", period: "day" },
	{ field: "monthlyTokens", unit: "tokens", period: "month" },
];

const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const wholeMoney = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
const plural = new Intl.PluralRules("en-US");

const runs = (n: number) => `${compact.format(n)} ${plural.select(n) === "one" ? "run" : "runs"}`;
const capAmount = (unit: "usd" | "tokens", value: number) =>
	unit === "usd" ? (Number.isInteger(value) ? wholeMoney : money).format(value) : `${compact.format(value)} tokens`;

const capWords = (unit: "usd" | "tokens", period: "day" | "month", value: number) =>
	`${capAmount(unit, value)} a ${period}`;

function capsInWords(limits: CapLimits | undefined): string[] {
	return FIELDS.flatMap(({ field, unit, period }) => {
		const value = limits?.[field];
		return value ? [capWords(unit, period, value)] : [];
	});
}

const draftOf = (limits: CapLimits | undefined): Draft =>
	Object.fromEntries(FIELDS.map(({ field }) => [field, limits?.[field] ? String(limits[field]) : ""])) as Draft;

interface Totals {
	runs: number;
	tokens: number;
	cost: number;
}

type Who = { kind: "account" } | { kind: "bot"; bot: Bot } | { kind: "gone"; id: string; name: string; bot?: Bot };

const possessive = (name: string) => (name.endsWith("s") ? `${name}'` : `${name}'s`);

const keyOf = (who: Who) => (who.kind === "account" ? "account" : who.kind === "bot" ? who.bot.id : `gone:${who.id}`);
const nameOf = (who: Who) => (who.kind === "account" ? "All bots" : who.kind === "bot" ? who.bot.name : who.name);

export function ModelUse({
	bots,
	archived,
	rows,
}: {
	bots: readonly Bot[];
	archived: readonly Bot[] | undefined;
	rows: UsageRow[] | undefined;
}) {
	const store = useStore();
	const {
		data: account,
		error: accountError,
		reload: reloadAccount,
	} = useResource("account", (api) => api.getAccount({}));
	const {
		data: states,
		error: statesError,
		reload: reloadStates,
	} = useResource("usage-caps", (api) => api.usageCaps({}));
	const { data: routines } = useResource("routines:all", (api) => api.listRoutines({}));
	const [editing, setEditing] = useState<string>();
	if (!account) return <NotLoaded error={accountError} onRetry={reloadAccount} what="your caps" />;
	const caps: Caps = account.usageCaps ?? {};

	const totals = new Map<string, Totals>();
	const all: Totals = { runs: 0, tokens: 0, cost: 0 };
	for (const row of rows ?? []) {
		const total = totals.get(row.botId) ?? { runs: 0, tokens: 0, cost: 0 };
		const tokens = row.inputTokens + row.outputTokens;
		total.runs += row.runs;
		total.tokens += tokens;
		total.cost += row.costUsd;
		all.runs += row.runs;
		all.tokens += tokens;
		all.cost += row.costUsd;
		totals.set(row.botId, total);
	}
	const gone = archived ? "A deleted bot" : "An archived or deleted bot";
	const live = [...bots].sort((a, b) => (totals.get(b.id)?.cost ?? -1) - (totals.get(a.id)?.cost ?? -1));
	const goneBots: Who[] = [...totals.keys()]
		.filter((id) => !bots.some((bot) => bot.id === id))
		.map((id) => {
			const bot = archived?.find((b) => b.id === id);
			return { kind: "gone", id, name: bot ? `${bot.name} (archived)` : gone, bot };
		});
	const who: Who[] = [{ kind: "account" }, ...live.map((bot): Who => ({ kind: "bot", bot })), ...goneBots];

	const saveCaps = (change: Caps) =>
		store.save<AccountData>(
			"account",
			(current) => ({ ...current, usageCaps: { ...current.usageCaps, ...change } }),
			({ usageCaps }) => store.api.updateAccount({ usageCaps }),
		);
	const saveAccount = async (next: CapLimits) => {
		await saveCaps({ account: next });
		store.reload("usage-caps");
	};
	const saveBot = async (bot: Bot, next: CapLimits) => {
		const saved = await store.api.updateBot({ botId: bot.id, caps: next });
		store.set<BotList>(
			BOTS,
			(list) => list && { ...list, bots: list.bots.map((b) => (b.id === saved.id ? saved : b)) },
		);
		await store.reload("usage-caps");
	};
	const statesOf = (w: Who) =>
		(states?.caps ?? []).filter((cap) =>
			w.kind === "account"
				? cap.scope === "account"
				: cap.scope === "bot" && cap.botId === (w.kind === "bot" ? w.bot.id : w.id),
		);

	return (
		<SettingsSection
			title="Model use"
			hint="The last 30 days, at your providers' listed prices; you pay them directly. Caps stop model use at a daily or monthly amount."
		>
			<div className="kb-set-card kb-use" data-ref="usage-caps">
				{who.map((w) => {
					const key = keyOf(w);
					const limits = w.kind === "account" ? caps.account : w.kind === "bot" ? w.bot.caps : undefined;
					return (
						<UseRow
							key={key}
							who={w}
							totals={w.kind === "account" ? all : totals.get(w.kind === "bot" ? w.bot.id : w.id)}
							known={rows !== undefined}
							limits={limits}
							states={statesOf(w)}
							open={editing === key}
							onOpen={() => setEditing(key)}
							onClose={() => setEditing(undefined)}
							onSave={
								w.kind === "account" ? saveAccount : w.kind === "bot" ? (next) => saveBot(w.bot, next) : undefined
							}
						/>
					);
				})}
			</div>
			{!states && <NotLoaded error={statesError} onRetry={reloadStates} what="how much of each cap is used" />}
			<div className="kb-set-card">
				<div className="kb-set-row">
					<div className="kb-set-row__copy">
						<span className="kb-set-row__title">When a cap is reached</span>
						<span className="kb-set-row__hint">Work already running finishes either way.</span>
					</div>
					<div className="kb-set-row__control">
						<Select
							label="When a cap is reached"
							dataRef="caps-stops"
							value={caps.stops ?? "unattended"}
							onValueChange={(stops) => void saveCaps({ stops: stops as Caps["stops"] })}
							options={[
								{ value: "unattended", label: "Stop work nobody waits on" },
								{ value: "everything", label: "Stop everything" },
							]}
						/>
					</div>
				</div>
			</div>
			<div className="kb-use__export">
				<Button
					variant="subtle"
					size="sm"
					disabled={!rows?.length}
					onClick={() => {
						if (!rows) return;
						const names = new Map([...bots, ...(archived ?? [])].map((bot) => [bot.id, bot.name]));
						downloadCsv(
							`usage-${new Date().toISOString().slice(0, 10)}.csv`,
							usageCsv(rows, (id) => names.get(id) ?? gone, routineNamer(routines?.routines)),
						);
					}}
				>
					Download as CSV
				</Button>
			</div>
			<p className="kb-set-section__hint kb-use__note">
				Work nobody waits on is routines, messages from other bots, automatic preparation and other people in your chat
				apps. Days and months run in UTC, and models with no listed price count only in tokens.
			</p>
		</SettingsSection>
	);
}

function UseRow({
	who,
	totals,
	known,
	limits,
	states,
	open,
	onOpen,
	onClose,
	onSave,
}: {
	who: Who;
	totals: Totals | undefined;
	known: boolean;
	limits: CapLimits | undefined;
	states: CapState[];
	open: boolean;
	onOpen: () => void;
	onClose: () => void;
	onSave?: (next: CapLimits) => Promise<unknown>;
}) {
	const name = nameOf(who);
	const words = capsInWords(limits);
	const editorId = useId();
	const trigger = useRef<HTMLButtonElement>(null);
	const wasOpen = useRef(open);
	useLayoutMeasure(
		trigger,
		(button) => {
			if (wasOpen.current && !open) button.focus();
			wasOpen.current = open;
		},
		[open],
	);
	const nearest = [...states].sort((a, b) => b.percent - a.percent)[0];
	const used = totals && (totals.tokens > 0 || totals.cost > 0);
	const avatar = who.kind === "account" ? undefined : who.kind === "bot" ? who.bot : who.bot;
	return (
		<div
			className="kb-use__row"
			data-open={open ? "" : undefined}
			data-ref={who.kind === "bot" ? "bot-caps" : undefined}
		>
			<div className="kb-use__head">
				<span className="kb-use__mark" aria-hidden>
					{avatar ? (
						<BotAvatarView
							shape={avatar.avatar.shape}
							color={avatar.avatar.color}
							size={24}
							isInteractive={false}
							isFollowingPointer={false}
						/>
					) : (
						<Users size={14} />
					)}
				</span>
				<div className="kb-use__copy">
					<span className="kb-use__name">{name}</span>
					<span className="kb-use__stats">
						{used ? (
							<>
								<span className="kb-use__cost">{money.format(totals.cost)}</span>
								<span aria-hidden> · </span>
								{compact.format(totals.tokens)} tokens
								<span aria-hidden> · </span>
								{runs(totals.runs)}
							</>
						) : known ? (
							"No model use in the last 30 days"
						) : (
							"Model use did not load"
						)}
					</span>
				</div>
				{onSave && (
					<button
						ref={trigger}
						type="button"
						className="kb-use__caps"
						data-set={words.length ? "" : undefined}
						aria-expanded={open}
						aria-controls={open ? editorId : undefined}
						aria-label={words.length ? `${possessive(name)} caps: ${words.join(", ")}. Edit` : `Add a cap for ${name}`}
						onClick={open ? onClose : onOpen}
					>
						{words.length === 0
							? "Add cap"
							: words.length > 2
								? `${words.slice(0, 2).join(" · ")} +${words.length - 2}`
								: words.join(" · ")}
					</button>
				)}
			</div>
			{nearest && <CapMeter cap={nearest} />}
			{open && onSave && (
				<CapEditor id={editorId} name={name} limits={limits} states={states} onSave={onSave} onClose={onClose} />
			)}
		</div>
	);
}

const resetsAt = (cap: CapState) =>
	new Date(cap.resetsAt).toLocaleString(undefined, {
		weekday: cap.period === "day" ? "short" : undefined,
		month: cap.period === "month" ? "short" : undefined,
		day: cap.period === "month" ? "numeric" : undefined,
		hour: "numeric",
		minute: "2-digit",
	});

function CapMeter({ cap }: { cap: CapState }) {
	const tone = cap.reached ? "reached" : cap.warn ? "close" : undefined;
	const width = Math.min(100, cap.percent);
	const when = cap.period === "day" ? "today" : "this month";
	const [now] = useState(Date.now);
	const pace = paceOf({ ...capPeriod(cap.period, cap.resetsAt), now, used: cap.used, total: cap.limit });
	return (
		<div className="kb-use__meter" data-tone={tone} data-ref="usage-cap">
			<div
				className="kb-usage-meter__track"
				role="meter"
				aria-label={`${capAmount(cap.unit, cap.limit)} cap ${when}: ${cap.percent}% used`}
				aria-valuemin={0}
				aria-valuemax={100}
				aria-valuenow={width}
			>
				<span className="kb-usage-meter__fill kb-caps__fill" style={{ width: `${width}%` }} />
				{!cap.reached && <PaceMark percent={pace.percent} period={cap.period} />}
			</div>
			<span className="kb-use__meter-line">
				{cap.reached ? "Cap reached: " : ""}
				{capAmount(cap.unit, cap.used)} of {capAmount(cap.unit, cap.limit)} {when}
				{!cap.reached && pace.runsOutAt ? `, reaching it ${around(pace.runsOutAt, cap.period)} at this pace` : ""}
				{". "}Resets {resetsAt(cap)}.
			</span>
		</div>
	);
}

function CapEditor({
	id,
	name,
	limits,
	states,
	onSave,
	onClose,
}: {
	id: string;
	name: string;
	limits: CapLimits | undefined;
	states: CapState[];
	onSave: (next: CapLimits) => Promise<unknown>;
	onClose: () => void;
}) {
	const [draft, setDraft] = useState(() => draftOf(limits));
	const [problem, setProblem] = useState<string>();
	const [invalid, setInvalid] = useState<Field[]>([]);
	const [saving, setSaving] = useState(false);
	useEscapeLayer(onClose);
	const first = useRef<HTMLInputElement>(null);
	const inputs = useRef<Partial<Record<Field, HTMLInputElement | null>>>({});
	const problemId = useId();
	useLayoutMeasure(first, (field) => field.focus(), []);
	const hasCaps = capsInWords(limits).length > 0;
	const commit = async (next: CapLimits) => {
		setSaving(true);
		try {
			await onSave(next);
			onClose();
		} catch {
			setProblem("Your caps did not save. Check your connection and try again.");
		} finally {
			setSaving(false);
		}
	};
	const save = () => {
		const wrong = FIELDS.filter(({ field, unit }) => {
			const raw = draft[field].trim().replace(/[$,\s]/g, "");
			if (raw === "") return false;
			const value = Number(raw);
			return !Number.isFinite(value) || value < 0 || (unit === "tokens" && !Number.isInteger(value));
		});
		const next = wrong.length ? undefined : limitsOf(draft);
		if (!next) {
			const [bad] = wrong;
			setInvalid(wrong.map(({ field }) => field));
			if (bad) inputs.current[bad.field]?.focus();
			return setProblem(
				bad?.unit === "tokens"
					? `Tokens per ${bad.period} takes a whole number, like 500000.`
					: `Dollars per ${bad?.period ?? "day"} takes an amount, like 2.50.`,
			);
		}
		setProblem(undefined);
		setInvalid([]);
		void commit(next);
	};
	const field = (f: Field, unit: "usd" | "tokens", period: "day" | "month", isFirst = false) => {
		const state = states.find((cap) => cap.unit === unit && cap.period === period);
		return (
			<span className="kb-caps__input" data-unit={unit}>
				{unit === "usd" && <span className="kb-caps__prefix">$</span>}
				<Input
					ref={(element) => {
						inputs.current[f] = element;
						if (isFirst) first.current = element;
					}}
					aria-label={`${name}: ${unit === "usd" ? "dollars" : "tokens"} per ${period}`}
					aria-describedby={invalid.includes(f) ? problemId : undefined}
					aria-invalid={invalid.includes(f) || undefined}
					inputMode={unit === "usd" ? "decimal" : "numeric"}
					placeholder="None"
					value={draft[f]}
					title={state ? `${capAmount(unit, state.used)} used ${period === "day" ? "today" : "this month"}` : undefined}
					onChange={(event) => {
						setDraft((current) => ({ ...current, [f]: event.target.value }));
						setProblem(undefined);
						setInvalid([]);
					}}
					onKeyDown={(event) => {
						if (event.key === "Enter") save();
					}}
				/>
			</span>
		);
	};
	return (
		<div id={id} className="kb-cap-editor" role="group" aria-label={`${possessive(name)} caps`}>
			<div className="kb-cap-editor__grid">
				<span />
				<span className="kb-cap-editor__col">Per day</span>
				<span className="kb-cap-editor__col">Per month</span>
				<span className="kb-cap-editor__unit">Dollars</span>
				{field("dailyUsd", "usd", "day", true)}
				{field("monthlyUsd", "usd", "month")}
				<span className="kb-cap-editor__unit">Tokens</span>
				{field("dailyTokens", "tokens", "day")}
				{field("monthlyTokens", "tokens", "month")}
			</div>
			{problem && (
				<span id={problemId} className="kb-caps__problem" role="alert">
					{problem}
				</span>
			)}
			<div className="kb-cap-editor__foot">
				<span className="kb-cap-editor__hint">Leave a field empty for no cap.</span>
				{hasCaps && (
					<Button variant="subtle" size="sm" disabled={saving} onClick={() => void commit({})}>
						Remove caps
					</Button>
				)}
				<Button variant="secondary" size="sm" disabled={saving} onClick={onClose}>
					Cancel
				</Button>
				<Button variant="primary" size="sm" disabled={saving} onClick={save}>
					{saving ? "Saving…" : "Save caps"}
				</Button>
			</div>
		</div>
	);
}
