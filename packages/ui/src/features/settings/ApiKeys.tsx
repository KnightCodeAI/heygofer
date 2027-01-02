import type { ApiKey, ApiTask } from "@heygofer/protocol";
import { useState } from "react";
import { formatAge } from "../../framework/time.ts";
import { Plus } from "../../primitives/icons/index.ts";
import { CopyButton } from "../../primitives/CopyButton.tsx";
import { Badge } from "../../primitives/Badge.tsx";
import { Button } from "../../primitives/Button.tsx";
import { Checkbox } from "../../primitives/Checkbox.tsx";
import { Confirm } from "../../primitives/Confirm.tsx";
import { Dialog } from "../../primitives/Dialog.tsx";
import { Input } from "../../primitives/Input.tsx";
import { RadioGroup } from "../../primitives/RadioGroup.tsx";
import { useToast } from "../../primitives/Toast.tsx";
import { Toggle } from "../../primitives/Toggle.tsx";
import { answerInTime, useBots, useLive, useResource, useStore } from "../../client/store.ts";
import { NotLoaded, SettingsCard, SettingsRow, SettingsSection } from "../../primitives/settings-parts.tsx";

const KEYS = "api-keys";
const TASKS = "api-tasks";
const MADE = "made-api-keys";

type MadeKey = { key: string; apiKey: ApiKey };

export function ApiKeys() {
	const store = useStore();
	const { data, error, reload } = useResource(KEYS, (api) => api.listApiKeys({}));
	const { data: bots } = useBots();
	const [making, setMaking] = useState<object>();
	const [revoking, setRevoking] = useState<ApiKey>();
	const keys = data?.keys ?? [];
	const botName = (id: string) => (bots ? (bots.bots.find((bot) => bot.id === id)?.name ?? "a removed bot") : "");
	return (
		<>
			<SettingsSection
				title="API keys"
				hint="Scripts and other agents reach your bots with a key. Approvals still come to you here, and a key never answers one, reads your vault or changes a setting."
			>
				<NotLoaded error={data ? undefined : error} onRetry={reload} what="your keys" />
				<SettingsCard>
					{keys.map((key) => (
						<SettingsRow
							key={key.id}
							title={key.name}
							hint={keyHint(key, botName)}
							control={
								<Button variant="subtle" size="sm" aria-label={`Revoke ${key.name}`} onClick={() => setRevoking(key)}>
									Revoke
								</Button>
							}
						/>
					))}
					<SettingsRow
						title={!data ? "New key" : keys.length === 0 ? "No keys yet" : "Another key"}
						hint={
							data?.keys.length === 0
								? "Make one for each script or agent, so you can revoke one without the others."
								: undefined
						}
						control={
							<Button variant="subtle" size="sm" onClick={() => setMaking({})}>
								<Plus size={14} aria-hidden /> Make a key
							</Button>
						}
					/>
				</SettingsCard>
			</SettingsSection>
			<UseIt />
			<RecentWork botName={botName} />
			{making && (
				<MakeKeyDialog
					onClose={() => setMaking(undefined)}
					onMade={(result) => {
						setMaking((open) => (open === making ? undefined : open));
						store.set<MadeKey[]>(MADE, (all) => [...(all ?? []), result]);
						store.reload(KEYS);
					}}
				/>
			)}
			{revoking && (
				<Confirm
					title={`Revoke ${revoking.name}?`}
					action="Revoke"
					pending="Revoking…"
					danger
					onConfirm={() => store.api.revokeApiKey({ id: revoking.id }).then(() => store.reload(KEYS))}
					onClose={() => setRevoking(undefined)}
				>
					Anything using the key ending {revoking.hint} stops reaching your bots at once. Work it already sent goes on.
				</Confirm>
			)}
		</>
	);
}

export function MadeKeys() {
	const store = useStore();
	const made = useLive<MadeKey[]>(MADE)?.[0];
	if (!made) return null;
	return (
		<ShowKeyDialog
			key={made.apiKey.id}
			made={made}
			onClose={() => store.set<MadeKey[]>(MADE, (all) => all?.slice(1))}
		/>
	);
}

export function keyHint(key: ApiKey, botName: (id: string) => string, now = Date.now()): string {
	const reach = !key.bots ? "every bot" : key.bots.length === 1 ? botName(key.bots[0]!) : `${key.bots.length} bots`;
	const used = key.lastUsedAt
		? `used ${formatAge(key.lastUsedAt, now) === "now" ? "just now" : `${formatAge(key.lastUsedAt, now)} ago`}`
		: "not used yet";
	return [
		key.scope === "work" ? "Sends work" : "Reads only",
		reach,
		key.outside ? "outside text" : undefined,
		`ends ${key.hint}`,
		used,
	]
		.filter(Boolean)
		.join(" · ");
}

function MakeKeyDialog({ onClose, onMade }: { onClose: () => void; onMade: (made: MadeKey) => void }) {
	const store = useStore();
	const { data: bots } = useBots();
	const [name, setName] = useState("");
	const [scope, setScope] = useState<ApiKey["scope"]>("work");
	const [everyBot, setEveryBot] = useState(true);
	const [chosen, setChosen] = useState<string[]>([]);
	const [outside, setOutside] = useState(false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string>();
	const complete = name.trim() !== "" && (everyBot || chosen.length > 0);
	const make = async () => {
		setSaving(true);
		setError(undefined);
		try {
			onMade(
				await answerInTime(
					store.api.createApiKey({ name: name.trim(), scope, outside, ...(everyBot ? {} : { bots: chosen }) }),
					(late) => (late ? onMade(late) : store.reload(KEYS)),
				),
			);
		} catch (cause) {
			setError(cause instanceof Error && cause.message ? cause.message : "The key was not made. Try again.");
			setSaving(false);
		}
	};
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !saving && onClose()}
			title="Make an API key"
			width={480}
			dataRef="make-api-key"
			footer={
				<>
					<Button variant="secondary" disabled={saving} onClick={onClose}>
						Cancel
					</Button>
					<Button variant="primary" disabled={!complete || saving} onClick={() => void make()}>
						{saving ? "Making…" : "Make key"}
					</Button>
				</>
			}
		>
			<div className="kb-dialog__body kb-settings">
				<label className="kb-settings__field">
					<span className="kb-settings__label">Name</span>
					<Input
						aria-label="Key name"
						placeholder="Nightly report script"
						maxLength={60}
						value={name}
						onChange={(e) => setName(e.target.value)}
					/>
					<span className="kb-settings__hint">What uses it, so you know which key to revoke.</span>
				</label>
				<div className="kb-settings__field">
					<RadioGroup
						label="What it may do"
						value={scope}
						onValueChange={(value) => setScope(value as ApiKey["scope"])}
						options={[
							{ value: "work", label: "Send work and read the answers" },
							{ value: "read", label: "Only read: list bots, read chats and work" },
						]}
					/>
				</div>
				<div className="kb-settings__field">
					<span className="kb-settings__label">Bots it reaches</span>
					<Checkbox checked={everyBot} onCheckedChange={setEveryBot} label="Every bot, including new ones" />
					{!everyBot &&
						(bots?.bots ?? []).map((bot) => (
							<Checkbox
								key={bot.id}
								checked={chosen.includes(bot.id)}
								onCheckedChange={(on) =>
									setChosen((current) => (on ? [...current, bot.id] : current.filter((id) => id !== bot.id)))
								}
								label={bot.name}
							/>
						))}
				</div>
				{scope === "work" && (
					<div className="kb-settings__field kb-set-inline kb-set-between">
						<span>
							<span className="kb-settings__label">Treat what it sends as outside text</span>
							<span className="kb-settings__hint">
								For an agent that passes on other people's words. Bots then ask you before acting on it, as with an
								email from a stranger.
							</span>
						</span>
						<Toggle checked={outside} onCheckedChange={setOutside} label="Treat what it sends as outside text" />
					</div>
				)}
				{error && (
					<p className="kb-settings__hint" role="alert">
						{error}
					</p>
				)}
			</div>
		</Dialog>
	);
}

function ShowKeyDialog({ made, onClose }: { made: MadeKey; onClose: () => void }) {
	const [leaving, setLeaving] = useState(false);
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && setLeaving(true)}
			title={`${made.apiKey.name} is ready`}
			width={520}
			dataRef="api-key-made"
			footer={
				<Button variant="primary" onClick={onClose}>
					Done
				</Button>
			}
		>
			<div className="kb-dialog__body kb-settings">
				<p className="kb-settings__hint">
					Copy the key now. It is not shown again; if you lose it, revoke it and make another.
				</p>
				<CopyBlock text={made.key} label="API key" />
			</div>
			{leaving && (
				<Confirm
					title="Close without the key?"
					action="Close"
					pending="Closing…"
					keep="Back to the key"
					danger
					onConfirm={async () => onClose()}
					onClose={() => setLeaving(false)}
				>
					The key for {made.apiKey.name} is shown only this once. If you have not copied it, go back.
				</Confirm>
			)}
		</Dialog>
	);
}

function CopyBlock({ text, label }: { text: string; label: string }) {
	const toast = useToast();
	return (
		<div className="kb-api-code">
			<pre aria-label={label}>{text}</pre>
			<CopyButton
				text={text}
				label={`Copy ${label.toLowerCase()}`}
				title="Copy"
				onBlocked={() =>
					toast({ text: "Copying was blocked", detail: "Select the text and copy it.", tone: "warning" })
				}
			/>
		</div>
	);
}

function UseIt() {
	const [way, setWay] = useState<"mcp" | "http">("mcp");
	const { data: bots } = useBots();
	const origin = location.origin;
	const name = bots?.bots[0]?.name ?? "Smoke";
	const text =
		way === "mcp"
			? JSON.stringify(
					{
						mcpServers: {
							heygofer: {
								type: "http",
								url: `${origin}/v1/mcp`,
								headers: { Authorization: "Bearer kcb_…" },
							},
						},
					},
					null,
					2,
				)
			: `curl -X POST ${origin}/v1/bots/${encodeURIComponent(name)}/work \\\n  -H "Authorization: Bearer kcb_…" -H "content-type: application/json" \\\n  -d '{"text": "Summarise today\\'s unread mail", "wait": 60}'`;
	return (
		<SettingsSection
			title="Use a key"
			hint={
				way === "mcp"
					? "Add this to an agent's MCP settings. It gets list_bots, read_chat, send_work, check_work and list_work."
					: "Send work with wait (seconds, up to 120) to get the answer in the same request, or read it later at /v1/work/<id>."
			}
		>
			<div className="kb-set-inline" role="tablist" aria-label="How to use a key">
				{(
					[
						["mcp", "MCP server"],
						["http", "HTTP"],
					] as const
				).map(([id, label]) => (
					<Button
						key={id}
						role="tab"
						aria-selected={way === id}
						variant={way === id ? "secondary" : "subtle"}
						size="sm"
						onClick={() => setWay(id)}
					>
						{label}
					</Button>
				))}
			</div>
			<CopyBlock text={text} label={way === "mcp" ? "MCP settings" : "Request"} />
		</SettingsSection>
	);
}

function RecentWork({ botName }: { botName: (id: string) => string }) {
	const { data } = useResource(TASKS, (api) => api.listApiTasks({}));
	const tasks = data?.tasks ?? [];
	if (tasks.length === 0) return null;
	return (
		<SettingsSection
			title="Recent work"
			hint="Work your keys sent, newest first. Each piece is also in that bot's chat."
		>
			<SettingsCard>
				{tasks.map((task) => (
					<SettingsRow
						key={task.id}
						title={<span className="kb-api-task">{task.text}</span>}
						hint={`${botName(task.botId) || "…"} · ${formatAge(task.createdAt) === "now" ? "just now" : `${formatAge(task.createdAt)} ago`}${task.note && task.status !== "done" ? ` · ${task.note.split("\n")[0]}` : ""}`}
						control={<Badge tone={task.status === "waiting" ? "accent" : "neutral"}>{TASK_STATES[task.status]}</Badge>}
					/>
				))}
			</SettingsCard>
		</SettingsSection>
	);
}

const TASK_STATES: Record<ApiTask["status"], string> = {
	queued: "Queued",
	working: "Working",
	waiting: "Needs you",
	done: "Done",
	failed: "Not taken",
};
