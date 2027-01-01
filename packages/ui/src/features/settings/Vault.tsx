import type { VaultItem } from "@heygofer/protocol";
import { ChevronDown, KeyRound, LogIn, Plus, Search, Terminal, Trash2, X } from "../../primitives/icons/index.ts";
import { type ReactNode, useRef, useState } from "react";
import { formatDay } from "../../framework/time.ts";
import { Button } from "../../primitives/Button.tsx";
import { Dialog } from "../../primitives/Dialog.tsx";
import { Input } from "../../primitives/Input.tsx";
import { Menu, MenuItem } from "../../primitives/Menu.tsx";
import { Select } from "../../primitives/Select.tsx";
import { navigate, useViewParam } from "../../framework/routes.ts";
import { answerInTime, useResource, useStore } from "../../client/store.ts";
import { NotLoaded, SettingsCard, SettingsRow, SettingsSection } from "../../primitives/settings-parts.tsx";
import { Confirm, DiscardChanges } from "../../primitives/Confirm.tsx";

const KINDS: { value: VaultItem["kind"] | "all"; label: string }[] = [
	{ value: "all", label: "All" },
	{ value: "api", label: "API keys" },
	{ value: "login", label: "Logins" },
	{ value: "env", label: "Variables" },
];

export function NewVaultItem() {
	return (
		<Menu
			label="New vault item"
			align="end"
			trigger={
				<Button variant="primary" size="sm" className="kb-set-header-button">
					New item <ChevronDown size={16} />
				</Button>
			}
		>
			{NEW_KINDS.map((k) => (
				<MenuItem key={k.value} icon={k.icon} onSelect={() => navigate(`/settings/vault?new=${k.value}`)}>
					{k.label}
				</MenuItem>
			))}
		</Menu>
	);
}

const NEW_KINDS: { value: VaultItem["kind"]; label: string; icon: ReactNode }[] = [
	{ value: "api", label: "API key", icon: <KeyRound size={14} /> },
	{ value: "login", label: "Login", icon: <LogIn size={14} /> },
	{ value: "env", label: "Variable", icon: <Terminal size={14} /> },
];

export function Vault() {
	const store = useStore();
	const { data, error, reload } = useResource("vault", (api) => api.listVault({}));
	const [kind, setKind] = useState<VaultItem["kind"] | "all">("all");
	const [query, setQuery] = useState("");
	const [deleting, setDeleting] = useState<VaultItem>();
	const creating = useViewParam("new");
	const items = data?.items ?? [];
	const needle = query.trim().toLowerCase();
	const shown = items.filter(
		(i) =>
			(kind === "all" || i.kind === kind) && (!needle || `${i.name} ${i.origin ?? ""}`.toLowerCase().includes(needle)),
	);
	const count = (k: VaultItem["kind"] | "all") =>
		k === "all" ? items.length : items.filter((i) => i.kind === k).length;
	return (
		<>
			<div className="kb-vault__bar">
				<div className="kb-vault__tabs" role="tablist" aria-label="Item type" data-ref="type-tabs">
					{KINDS.map((k, i) => (
						<button
							key={k.value}
							type="button"
							role="tab"
							aria-selected={kind === k.value}
							className="kb-vault__tab"
							data-ref={
								kind === k.value ? "type-tab-active" : i === 1 || (i === 0 && kind !== "all") ? "type-tab" : undefined
							}
							onClick={() => setKind(k.value)}
						>
							<span className="kb-vault__tab-label">{k.label}</span>
							{data && <span className="kb-vault__tab-count">{count(k.value)}</span>}
						</button>
					))}
				</div>
				<label className="kb-vault__search">
					<Search size={14} aria-hidden />
					<input
						type="search"
						aria-label="Search the vault"
						placeholder="Search Vault"
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						data-ref="search"
					/>
				</label>
			</div>
			{!data ? (
				<NotLoaded error={error} onRetry={reload} />
			) : shown.length === 0 ? (
				<p className="kb-set-section__hint kb-vault__empty">
					{items.length === 0 ? "Nothing saved yet. Bots ask for a credential when they need one." : "No items match."}
				</p>
			) : (
				<SettingsCard>
					{shown.map((item) => (
						<SettingsRow
							key={item.id}
							title={item.name}
							hint={[
								KINDS.find((k) => k.value === item.kind)?.label,
								item.origin,
								item.fields && item.fields.length > 2 ? `${item.fields.length} fields` : undefined,
								`added ${formatDay(item.createdAt)}`,
							]
								.filter(Boolean)
								.join(" · ")}
							control={
								<button
									type="button"
									className="kb-hover-actions__button"
									aria-label={`Delete ${item.name}`}
									title={`Delete ${item.name}`}
									onClick={() => setDeleting(item)}
								>
									<Trash2 size={14} />
								</button>
							}
						/>
					))}
				</SettingsCard>
			)}
			<SettingsSection
				title="Command variables"
				hint="Exported to a bot's own shell. The bot's commands can read them."
			>
				<div>
					<button
						type="button"
						className="kb-browser__more kb-vault__add"
						onClick={() => navigate("/settings/vault?new=env")}
					>
						<Plus size={12} /> Add variable
					</button>
				</div>
			</SettingsSection>
			{creating !== null && (
				<VaultEditor
					initialKind={NEW_KINDS.some((k) => k.value === creating) ? (creating as VaultItem["kind"]) : "api"}
					onClose={() => navigate("/settings/vault")}
				/>
			)}
			{deleting && (
				<Confirm
					danger
					title={`Delete ${deleting.name}?`}
					action="Delete"
					pending="Deleting…"
					onConfirm={() => store.api.deleteVault({ id: deleting.id }).then(() => store.reload("vault"))}
					onClose={() => setDeleting(undefined)}
				>
					Bots can no longer use it. This cannot be undone.
				</Confirm>
			)}
		</>
	);
}

function VaultEditor({ initialKind, onClose }: { initialKind: VaultItem["kind"]; onClose: () => void }) {
	const store = useStore();
	const [kind, setKind] = useState<VaultItem["kind"]>(initialKind);
	const [name, setName] = useState("");
	const [origin, setOrigin] = useState("");
	const [injection, setInjection] = useState<NonNullable<VaultItem["injection"]>>("bearer");
	const [header, setHeader] = useState("");
	const [value, setValue] = useState("");
	const [fields, setFields] = useState<{ name: string; value: string }[]>([
		{ name: "username", value: "" },
		{ name: "password", value: "" },
	]);
	const [problem, setProblem] = useState<string>();
	const [saving, setSaving] = useState(false);
	const needsOrigin = kind !== "env";
	const login = kind === "login";
	const [leaving, setLeaving] = useState(false);
	const typed = Boolean(
		name.trim() || value || header.trim() || (needsOrigin && origin.trim()) || fields.some((field) => field.value),
	);
	const names = fields.map((field) => field.name.trim().toLowerCase());
	const fieldsValid = fields.every((field) => field.name.trim() && field.value) && new Set(names).size === names.length;
	const valid =
		name.trim() &&
		(login ? fieldsValid : value) &&
		(!needsOrigin || origin.trim().startsWith("https://")) &&
		(kind !== "api" || injection !== "header" || header.trim());
	const pending = useRef(false);
	const save = async () => {
		if (pending.current) return;
		pending.current = true;
		setProblem(undefined);
		setSaving(true);
		try {
			await answerInTime(
				store.api.putVault({
					kind,
					name: name.trim(),
					origin: needsOrigin ? origin.trim() : undefined,
					injection: kind === "api" ? injection : undefined,
					header: kind === "api" && injection === "header" ? header.trim() : undefined,
					value: login
						? JSON.stringify(Object.fromEntries(fields.map((field) => [field.name.trim(), field.value])))
						: value,
				}),
				() => store.reload("vault"),
			);
		} catch (cause) {
			setProblem(cause instanceof Error ? cause.message : "Could not save.");
			setSaving(false);
			pending.current = false;
			return;
		}
		setValue("");
		setFields([]);
		store.reload("vault");
		onClose();
	};
	const setField = (index: number, patch: Partial<{ name: string; value: string }>) =>
		setFields(fields.map((field, i) => (i === index ? { ...field, ...patch } : field)));
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !saving && (typed ? setLeaving(true) : onClose())}
			title="New vault item"
			width={480}
			footer={
				<>
					<Button variant="secondary" disabled={saving} onClick={onClose}>
						Cancel
					</Button>
					<Button variant="primary" disabled={!valid || saving} onClick={() => void save()}>
						{saving ? "Saving…" : "Save"}
					</Button>
				</>
			}
		>
			<div className="kb-dialog__body kb-settings">
				<Select
					label="Kind"
					value={kind}
					onValueChange={(next) => setKind(next as VaultItem["kind"])}
					options={[
						{ value: "api", label: "API credential" },
						{ value: "login", label: "Website login" },
						{ value: "env", label: "Command variable" },
					]}
				/>
				<Input
					aria-label="Name"
					placeholder={kind === "env" ? "VARIABLE_NAME" : "Name"}
					value={name}
					onChange={(e) => setName(e.target.value)}
				/>
				{needsOrigin && (
					<Input
						aria-label="Origin"
						placeholder="https://api.example.com"
						value={origin}
						onChange={(e) => setOrigin(e.target.value)}
					/>
				)}
				{kind === "api" && (
					<Select
						label="Sent as"
						value={injection}
						onValueChange={(next) => setInjection(next as NonNullable<VaultItem["injection"]>)}
						options={[
							{ value: "bearer", label: "Bearer token" },
							{ value: "header", label: "A named header" },
							{ value: "basic", label: "Basic auth" },
						]}
					/>
				)}
				{kind === "api" && injection === "header" && (
					<Input
						aria-label="Header name"
						placeholder="X-Api-Key"
						value={header}
						onChange={(e) => setHeader(e.target.value)}
					/>
				)}
				{login ? (
					<div className="kb-vault-fields" data-ref="login-fields">
						{fields.map((field, index) => (
							<div className="kb-vault-fields__row" key={index}>
								<Input
									aria-label={`Field ${index + 1} name`}
									placeholder="Field name"
									maxLength={40}
									autoComplete="off"
									value={field.name}
									onChange={(e) => setField(index, { name: e.target.value })}
								/>
								<Input
									type={/pass|secret|pin|code|token/i.test(field.name) ? "password" : "text"}
									autoComplete="new-password"
									aria-label={`${field.name.trim() || `Field ${index + 1}`} value`}
									placeholder="Value"
									value={field.value}
									onChange={(e) => setField(index, { value: e.target.value })}
								/>
								<button
									type="button"
									className="kb-chip__remove"
									aria-label={`Remove ${field.name.trim() || `field ${index + 1}`}`}
									disabled={fields.length === 1}
									onClick={() => setFields(fields.filter((_, i) => i !== index))}
								>
									<X size={12} />
								</button>
							</div>
						))}
						{fields.length < 8 && (
							<button
								type="button"
								className="kb-pill kb-vault-fields__add"
								onClick={() => setFields([...fields, { name: "", value: "" }])}
							>
								<Plus size={12} aria-hidden /> Add a field
							</button>
						)}
					</div>
				) : (
					<Input
						type="password"
						autoComplete="new-password"
						aria-label="Value"
						placeholder="Value"
						value={value}
						onChange={(e) => setValue(e.target.value)}
					/>
				)}
				<p className="kb-set-row__hint">
					{kind === "env"
						? "The bot's own commands can read this variable."
						: login
							? "Filled only into pages on this origin. Values are never shown again, and the bot never sees them."
							: "Sent only to this origin. The value is never shown again, and the bot never sees it."}
				</p>
				{problem && (
					<p className="kb-server-status" data-state="error" role="alert">
						{problem}
					</p>
				)}
			</div>
			{leaving && (
				<DiscardChanges onDiscard={onClose} onClose={() => setLeaving(false)}>
					What you typed has not been saved to your vault.
				</DiscardChanges>
			)}
		</Dialog>
	);
}
