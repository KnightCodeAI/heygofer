import { GITHUB_EVENTS, type Trigger } from "@heygofer/protocol";
import {
	AtSign,
	CalendarClock,
	Eye,
	GitBranch,
	Hash,
	Mail,
	Plus,
	Webhook,
	X,
	Zap,
} from "../../primitives/icons/index.ts";
import { type ReactNode, useState } from "react";
import { Button } from "../../primitives/Button.tsx";
import { Input, Textarea } from "../../primitives/Input.tsx";
import { Menu, MenuItem } from "../../primitives/Menu.tsx";
import { Select } from "../../primitives/Select.tsx";
import { useResource, useStore } from "../../client/store.ts";
import { Checkbox } from "../../primitives/Checkbox.tsx";
import { useToast } from "../../primitives/Toast.tsx";
import { usePromise } from "../../framework/hooks.ts";

type Kind = Trigger["kind"];

const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

export const TRIGGER_KINDS: { kind: Kind; label: string; icon: ReactNode; start: () => Trigger }[] = [
	{
		kind: "schedule",
		label: "Schedule",
		icon: <CalendarClock size={14} />,
		start: () => ({ kind: "schedule", cron: "0 8 * * 1-5", timeZone: ZONE }),
	},
	{
		kind: "github",
		label: "GitHub",
		icon: <GitBranch size={14} />,
		start: () => ({ kind: "github", repo: "", events: ["pr.opened"] }),
	},
	{ kind: "slack", label: "Slack", icon: <Hash size={14} />, start: () => ({ kind: "slack", match: "mention" }) },
	{ kind: "email", label: "Email", icon: <Mail size={14} />, start: () => ({ kind: "email" }) },
	{
		kind: "composio",
		label: "App event",
		icon: <Zap size={14} />,
		start: () => ({ kind: "composio", appId: "", event: "" }),
	},
	{ kind: "webhook", label: "Webhook", icon: <Webhook size={14} />, start: () => ({ kind: "webhook" }) },
	{
		kind: "watch",
		label: "Watch an app, file or command",
		icon: <Eye size={14} />,
		start: () => ({ kind: "watch", target: "connector", source: "", everyMinutes: 60, postNoChanges: false }),
	},
];

const label = (kind: Kind) => TRIGGER_KINDS.find((k) => k.kind === kind)!.label;

export function AddTrigger({ onAdd }: { onAdd: (trigger: Trigger) => void }) {
	return (
		<Menu
			label="Trigger kinds"
			trigger={
				<button type="button" className="kb-browser__more" aria-label="Add trigger">
					<Plus size={12} /> Add trigger
				</button>
			}
		>
			{TRIGGER_KINDS.map((k) => (
				<MenuItem key={k.kind} icon={k.icon} onSelect={() => onAdd(k.start())}>
					{k.label}
				</MenuItem>
			))}
		</Menu>
	);
}

export function TriggerCard({
	trigger,
	onChange,
	onRemove,
	routineId,
	onSaved,
}: {
	trigger: Trigger;
	onChange: (t: Trigger) => void;
	onRemove: () => void;
	routineId?: string;
	onSaved?: (updatedAt: number) => void;
}) {
	return (
		<div className="kb-trigger" role="group" aria-label={`${label(trigger.kind)} trigger`}>
			<div className="kb-trigger__head">
				<span className="kb-trigger__kind">{label(trigger.kind)}</span>
				<button
					type="button"
					className="kb-chip__remove"
					aria-label={`Remove ${label(trigger.kind)} trigger`}
					onClick={onRemove}
				>
					<X size={12} />
				</button>
			</div>
			<TriggerFields trigger={trigger} onChange={onChange} routineId={routineId} {...(onSaved ? { onSaved } : {})} />
			{WORD_KINDS.has(trigger.kind) ? <WordsField trigger={trigger} onChange={onChange} /> : null}
		</div>
	);
}

const WORD_KINDS = new Set<Trigger["kind"]>(["github", "slack", "email", "composio", "webhook"]);

function WordsField({ trigger, onChange }: { trigger: Trigger; onChange: (t: Trigger) => void }) {
	const saved = "words" in trigger ? (trigger.words ?? []) : [];
	const [text, setText] = useState(saved.join(", "));
	const [seen, setSeen] = useState(saved.join("|"));
	if (seen !== saved.join("|")) {
		setSeen(saved.join("|"));
		if ((splitList(text) ?? []).join("|") !== saved.join("|")) setText(saved.join(", "));
	}
	return (
		<div className="kb-trigger__fields">
			<Input
				aria-label="Only when it mentions"
				placeholder="Only when it mentions any of these words (optional, comma separated)"
				value={text}
				onChange={(e) => {
					setText(e.target.value);
					onChange({ ...trigger, words: splitList(e.target.value) } as Trigger);
				}}
			/>
			{saved.length > 0 && (
				<span className="kb-settings__hint">Starts only when the event mentions one of these words, in any case.</span>
			)}
		</div>
	);
}

const SCHEDULES = [
	{ value: "0 8 * * 1-5", label: "Weekdays at 8:00" },
	{ value: "0 8 * * *", label: "Every day at 8:00" },
	{ value: "0 9 * * 1", label: "Mondays at 9:00" },
	{ value: "0 * * * *", label: "Every hour" },
	{ value: "custom", label: "Custom (cron)" },
];

function TriggerFields({
	trigger,
	onChange,
	routineId,
	onSaved,
}: {
	trigger: Trigger;
	onChange: (t: Trigger) => void;
	routineId?: string;
	onSaved?: (updatedAt: number) => void;
}) {
	switch (trigger.kind) {
		case "schedule": {
			const preset = SCHEDULES.some((s) => s.value === trigger.cron) ? trigger.cron! : "custom";
			return (
				<div className="kb-trigger__fields">
					<Select
						label="When"
						value={preset}
						options={SCHEDULES}
						onValueChange={(cron) => onChange({ ...trigger, cron: cron === "custom" ? (trigger.cron ?? "") : cron })}
					/>
					{preset === "custom" && (
						<Input
							aria-label="Cron expression"
							placeholder="0 8 * * 1-5"
							value={trigger.cron ?? ""}
							onChange={(e) => onChange({ ...trigger, cron: e.target.value })}
						/>
					)}
					<span className="kb-settings__hint">
						In {trigger.timeZone}. A missed run still happens after an outage, marked late.
					</span>
				</div>
			);
		}
		case "github":
			return (
				<div className="kb-trigger__fields">
					<Input
						aria-label="Repository"
						placeholder="owner/repo"
						value={trigger.repo}
						onChange={(e) => onChange({ ...trigger, repo: e.target.value })}
					/>
					<div className="kb-trigger__checks" role="group" aria-label="GitHub events">
						{GITHUB_EVENTS.map(([value, text]) => (
							<label key={value} className="kb-recipe__check">
								<Checkbox
									checked={trigger.events.includes(value)}
									onCheckedChange={(checked) =>
										onChange({
											...trigger,
											events: checked ? [...trigger.events, value] : trigger.events.filter((v) => v !== value),
										})
									}
								/>
								<span>{text}</span>
							</label>
						))}
					</div>
					{trigger.events.some((e) => e.startsWith("ci.")) && (
						<Input
							aria-label="Branch"
							placeholder="Branch (optional)"
							value={trigger.branch ?? ""}
							onChange={(e) => onChange({ ...trigger, branch: e.target.value || undefined })}
						/>
					)}
					<Input
						aria-label="Only events by"
						placeholder="Only events by these GitHub users (optional, comma separated)"
						value={(trigger.users ?? []).join(", ")}
						onChange={(e) => onChange({ ...trigger, users: splitList(e.target.value) })}
					/>
				</div>
			);
		case "slack":
			return (
				<div className="kb-trigger__fields">
					<Input
						aria-label="Channel"
						placeholder="#channel, or leave empty for any channel it is in"
						value={trigger.channel ?? ""}
						onChange={(e) => onChange({ ...trigger, channel: e.target.value || undefined })}
					/>
					<Select
						label="Fires on"
						value={trigger.match}
						onValueChange={(match) => onChange({ ...trigger, match: match as typeof trigger.match })}
						options={[
							{ value: "mention", label: "A mention" },
							{ value: "keyword", label: "A message with a keyword" },
							{ value: "reaction", label: "An emoji reaction" },
							{ value: "any", label: "Any message" },
						]}
					/>
					{trigger.match !== "reaction" && (
						<Select
							label="Posts by other bots"
							value={trigger.bots ?? "ignore"}
							onValueChange={(bots) =>
								onChange({ ...trigger, bots: bots === "ignore" ? undefined : (bots as "include" | "act") })
							}
							options={[
								{ value: "ignore", label: "Ignore posts by other bots" },
								{ value: "include", label: "Hand them over with the next person's message" },
								{ value: "act", label: "Act on each post by another bot" },
							]}
						/>
					)}
					{trigger.match === "keyword" && (
						<Input
							aria-label="Keyword"
							value={trigger.keyword ?? ""}
							onChange={(e) => onChange({ ...trigger, keyword: e.target.value })}
						/>
					)}
					{trigger.match === "reaction" && (
						<>
							<Input
								aria-label="Emoji"
								placeholder=":eyes:"
								value={trigger.emoji ?? ""}
								onChange={(e) => onChange({ ...trigger, emoji: e.target.value })}
							/>
							<label className="kb-recipe__check">
								<Checkbox
									checked={trigger.ownReactionsOnly ?? false}
									onCheckedChange={(checked) => onChange({ ...trigger, ownReactionsOnly: checked })}
								/>
								<span>Only my own reactions</span>
							</label>
						</>
					)}
				</div>
			);
		case "email":
			return (
				<div className="kb-trigger__fields">
					<Input
						aria-label="From"
						placeholder="Only mail from (optional)"
						value={trigger.from ?? ""}
						onChange={(e) => onChange({ ...trigger, from: e.target.value || undefined })}
					/>
					<label className="kb-recipe__check">
						<Checkbox
							checked={trigger.allowUnauthenticated ?? false}
							onCheckedChange={(checked) => onChange({ ...trigger, allowUnauthenticated: checked })}
						/>
						<span>Also fire on mail whose sender is not proven</span>
					</label>
				</div>
			);
		case "composio":
			return <AppEventFields trigger={trigger} onChange={onChange} />;
		case "webhook":
			return (
				<WebhookFields trigger={trigger} onChange={onChange} routineId={routineId} {...(onSaved ? { onSaved } : {})} />
			);
		case "watch":
			return <WatchFields trigger={trigger} onChange={onChange} />;
	}
}

function AppEventFields({
	trigger,
	onChange,
}: {
	trigger: Extract<Trigger, { kind: "composio" }>;
	onChange: (t: Trigger) => void;
}) {
	const { data } = useResource("catalog", (api) => api.listCatalog({}));
	const apps = (data?.entries ?? []).filter((e) => e.connection?.status === "connected");
	const { data: events } = useResource(`events:${trigger.appId}`, (api) =>
		trigger.appId ? api.listAppEvents({ appId: trigger.appId }) : Promise.resolve({ events: [] }),
	);
	const chosen = trigger.event ? events?.events.find((e) => e.id === trigger.event) : undefined;
	if (apps.length === 0) return <p className="kb-settings__hint">Connect an app that offers events first.</p>;
	return (
		<div className="kb-trigger__fields">
			<Select
				label="App"
				value={trigger.appId || " "}
				onValueChange={(appId) => onChange({ ...trigger, appId, event: "" })}
				options={[{ value: " ", label: "Choose an app" }, ...apps.map((a) => ({ value: a.id, label: a.name }))]}
			/>
			{trigger.appId && events?.events.length === 0 && (
				<p className="kb-settings__hint">This app has no events HeyGofer can use yet.</p>
			)}
			{trigger.appId && events?.events.length !== 0 && (
				<Select
					label="Event"
					value={trigger.event || " "}
					onValueChange={(event) => onChange({ ...trigger, event: event.trim() })}
					options={[
						{ value: " ", label: "Choose an event" },
						...(events?.events ?? []).map((e) => ({ value: e.id, label: e.name })),
					]}
				/>
			)}
			{chosen?.description && <p className="kb-settings__hint">{chosen.description}</p>}
		</div>
	);
}

type WebhookTrigger = Extract<Trigger, { kind: "webhook" }>;

const filterLines = (trigger: WebhookTrigger) =>
	(trigger.filters ?? []).map((f) => `${f.path} = ${f.equals}`).join("\n");

function parseFilters(text: string): NonNullable<WebhookTrigger["filters"]> {
	return text
		.split("\n")
		.flatMap((line) => {
			const at = line.indexOf("=");
			const path = at > 0 ? line.slice(0, at).trim() : "";
			return path
				? [
						{
							path: path.slice(0, 200),
							equals: line
								.slice(at + 1)
								.trim()
								.slice(0, 500),
						},
					]
				: [];
		})
		.slice(0, 20);
}

function WebhookFields({
	trigger,
	onChange,
	routineId,
	onSaved,
}: {
	trigger: WebhookTrigger;
	onChange: (t: Trigger) => void;
	routineId?: string;
	onSaved?: (updatedAt: number) => void;
}) {
	const store = useStore();
	const toast = useToast();
	const [url, setUrl] = useState<string>();
	const [lines, setLines] = useState(() => filterLines(trigger));
	const [testing, setTesting] = useState(false);
	const without = <K extends "eventType" | "filters">(key: K): WebhookTrigger => {
		const { [key]: _dropped, ...rest } = trigger;
		return rest as WebhookTrigger;
	};
	const test = async () => {
		if (!routineId) return;
		setTesting(true);
		try {
			const result = await store.api.testWebhook({ id: routineId });
			toast(
				result.fired > 0
					? { text: "Test event sent", detail: "The routine is running.", tone: "success" }
					: { text: "Nothing ran", detail: result.ignored, tone: "warning" },
			);
			store.reload(`runs:routine:${routineId}`);
		} catch (error) {
			toast({
				text: "The test event was not sent",
				detail: error instanceof Error ? error.message : String(error),
				tone: "error",
			});
		} finally {
			setTesting(false);
		}
	};
	return (
		<div className="kb-trigger__fields">
			{!routineId ? (
				<p className="kb-settings__hint">Save the routine to get its webhook URL.</p>
			) : url ? (
				<>
					<Input aria-label="Webhook URL" readOnly value={url} onFocus={(e) => e.currentTarget.select()} />
					<span className="kb-settings__hint">Copy it now: it is shown only once. It works like a password.</span>
				</>
			) : (
				<Button
					variant="secondary"
					size="sm"
					onClick={() =>
						void store.api.mintWebhook({ id: routineId }).then((r) => {
							setUrl(r.url);
							if (r.trigger.kind === "webhook" && r.trigger.id) onChange({ ...trigger, id: r.trigger.id });
							if (r.updatedAt !== undefined) onSaved?.(r.updatedAt);
						})
					}
				>
					<AtSign size={14} /> {trigger.id ? "Get a new webhook URL" : "Get webhook URL"}
				</Button>
			)}
			<Input
				aria-label="Event type"
				placeholder="Only events of this type (optional), such as deployment.completed"
				value={trigger.eventType ?? ""}
				onChange={(e) =>
					onChange(e.target.value.trim() ? { ...trigger, eventType: e.target.value } : without("eventType"))
				}
				onBlur={(e) =>
					onChange(e.target.value.trim() ? { ...trigger, eventType: e.target.value.trim() } : without("eventType"))
				}
			/>
			<Textarea
				aria-label="Only when"
				placeholder={"Only when (optional), one per line:\nenvironment = production"}
				rows={2}
				value={lines}
				onChange={(e) => setLines(e.target.value)}
				onBlur={() => {
					const filters = parseFilters(lines);
					onChange(filters.length ? { ...trigger, filters } : without("filters"));
					setLines(filterLines({ ...trigger, filters }));
				}}
			/>
			<span className="kb-settings__hint">
				The type is the body's &quot;type&quot; or the sender's event header. A path reads the JSON body, such as
				data.environment.
			</span>
			{routineId && trigger.id && (
				<Button variant="secondary" size="sm" disabled={testing} onClick={() => void test()}>
					<Webhook size={14} /> Send test event
				</Button>
			)}
		</div>
	);
}

const EVERY = [
	{ value: "5", label: "Every 5 minutes" },
	{ value: "15", label: "Every 15 minutes" },
	{ value: "60", label: "Every hour" },
	{ value: "360", label: "Every 6 hours" },
	{ value: "1440", label: "Every day" },
];

function WatchFields({
	trigger,
	onChange,
}: {
	trigger: Extract<Trigger, { kind: "watch" }>;
	onChange: (t: Trigger) => void;
}) {
	const store = useStore();
	const needsComputer = trigger.target !== "connector";
	const estimate = usePromise(
		() => store.api.estimateWatch({ trigger }).then((r) => r.computerHoursPerMonth),
		needsComputer ? [store, trigger] : null,
	);
	const hours = needsComputer ? estimate.data : undefined;
	return (
		<div className="kb-trigger__fields">
			<label className="kb-field">
				<span className="kb-field__label">What to watch</span>
				<select
					className="kb-native-select"
					aria-label="What to watch"
					value={trigger.target}
					onChange={(e) => onChange({ ...trigger, target: e.target.value as typeof trigger.target })}
				>
					<option value="connector">A connected app</option>
					<option value="file">A file or folder</option>
					<option value="command">A command's output</option>
				</select>
			</label>
			<Input
				aria-label="Source"
				placeholder={
					trigger.target === "connector"
						? "Which read, for example Gmail: unread from my boss"
						: trigger.target === "file"
							? "~/shared/reports"
							: "curl -s https://example.com/status"
				}
				value={trigger.source}
				onChange={(e) => onChange({ ...trigger, source: e.target.value })}
			/>
			<Select
				label="How often"
				value={String(trigger.everyMinutes)}
				options={EVERY}
				onValueChange={(v) => onChange({ ...trigger, everyMinutes: Number(v) })}
			/>
			<label className="kb-recipe__check">
				<Checkbox
					checked={trigger.postNoChanges}
					onCheckedChange={(checked) => onChange({ ...trigger, postNoChanges: checked })}
				/>
				<span>Post "No changes" each time</span>
			</label>
			{needsComputer && (
				<p className="kb-settings__hint" data-testid="computer-hours-estimate">
					Needs the computer: checks run when it is awake, otherwise at most hourly. About {hours ?? "…"} computer hours
					a month.
				</p>
			)}
		</div>
	);
}

function splitList(text: string): string[] | undefined {
	const list = text
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	return list.length ? list : undefined;
}
