import type { CatalogEntry } from "@heygofer/protocol";
import { ChevronLeft, CircleAlert, CircleCheck, KeyRound, Sparkles, X } from "../../primitives/icons/index.ts";
import { useState } from "react";
import { formatAge } from "../../framework/time.ts";
import { Button } from "../../primitives/Button.tsx";
import { Input } from "../../primitives/Input.tsx";
import { navigate, useViewParam } from "../../framework/routes.ts";
import { useResource, useStore } from "../../client/store.ts";
import { AppAccounts } from "./AppAccounts.tsx";
import { catalogHref } from "./Catalog.tsx";
import { AppTile } from "../../primitives/browser.tsx";
import { NotLoaded } from "../../primitives/settings-parts.tsx";
import { ConnectFlow } from "./ConnectFlow.tsx";
import { ConnectorPermissions } from "./ConnectorPermissions.tsx";
import { USAGE_NOTE_MAX, UsageNote } from "./UsageNote.tsx";
import { Confirm } from "../../primitives/Confirm.tsx";
import { Dialog } from "../../primitives/Dialog.tsx";
import { useEventListener, useDerivedState, useLeave, pageWindow } from "../../framework/hooks.ts";

function StillAllowed({ name, done, onClose }: { name: string; done: string; onClose: () => void }) {
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title={`${done} here only`}
			width={420}
			footer={
				<Button variant="primary" onClick={onClose}>
					Got it
				</Button>
			}
		>
			<div className="kb-dialog__body kb-settings">
				<p className="kb-clear-chat__text">
					Bots can no longer use {name}, but it did not confirm that the sign-in ended. To be sure, remove its access in{" "}
					{name}'s settings.
				</p>
			</div>
		</Dialog>
	);
}

export function ConnectorPage({ appId }: { appId: string }) {
	const store = useStore();
	const key = `catalog:${appId}`;
	const { data: entry, error, reload } = useResource(key, (api) => api.getCatalogEntry({ appId }));
	const [connecting, setConnecting] = useState(useViewParam("connect") !== null);
	const [leaving, setLeaving] = useState(false);
	const [stillAllowed, setStillAllowed] = useState(false);
	const refresh = () => {
		store.reload(key);
		store.reload("catalog");
		store.reloadAll("skills:");
	};
	const waiting = entry?.connection?.status === "reconnect";
	useEventListener(waiting ? pageWindow : null, "focus", () => refresh());
	const back = (
		<button type="button" className="kb-browser__back" onClick={() => navigate(catalogHref())}>
			<ChevronLeft size={14} />
			<span>All apps</span>
		</button>
	);
	if (!entry)
		return (
			<div className="kb-browser__scroll kb-connector">
				{back}
				<NotLoaded error={error} onRetry={reload} gone="This app does not exist, or it was removed." />
			</div>
		);
	const connected = entry.connection?.status === "connected";
	const disconnect = async () => {
		setLeaving(true);
		try {
			setStillAllowed((await store.api.disconnectApp({ appId })).stillAllowed === true);
			refresh();
		} finally {
			setLeaving(false);
		}
	};
	return (
		<div className="kb-browser__scroll kb-connector">
			{back}
			<div className="kb-connector__head">
				<AppTile entry={entry} size={56} />
				<div className="kb-connector__title">
					<h3 className="kb-connector__name">{entry.name}</h3>
					{entry.maker !== entry.name && <p className="kb-connector__maker">{entry.maker}</p>}
				</div>
				{!connected && !connecting && (
					<Button variant="primary" onClick={() => setConnecting(true)}>
						{entry.connection?.status === "reconnect" ? "Reconnect" : "Connect"}
					</Button>
				)}
				{entry.connection && !connecting && (
					<Button variant="secondary" disabled={leaving} onClick={() => void disconnect()}>
						{leaving ? "Disconnecting…" : "Disconnect"}
					</Button>
				)}
			</div>
			{waiting && !connecting && (
				<p className="kb-connector__notice" role="status">
					<CircleAlert size={14} aria-hidden />
					{entry.name} needs you to sign in again before bots can use it.
				</p>
			)}
			{entry.description.trim() && (
				<p className="kb-connector__description">
					{/[.!?]$/.test(entry.description.trim()) ? entry.description : `${entry.description.trim()}.`}
				</p>
			)}
			{entry.url && (
				<p className="kb-connector__address" data-ref="server-address">
					{entry.url}
				</p>
			)}
			{!connected && !connecting && entry.skills.length > 0 && (
				<section className="kb-settings__field" data-ref="app-adds">
					<div className="kb-settings__label">What it adds</div>
					<ul className="kb-knowledge__list">
						{entry.skills.map((skill) => (
							<li key={`${skill.description}:${skill.name}`} className="kb-knowledge__item kb-connector__adds">
								<Sparkles size={14} aria-hidden />
								<span className="kb-knowledge__name">{skill.description || skill.name}</span>
							</li>
						))}
					</ul>
				</section>
			)}
			{(connected || entry.custom) && (entry.health || entry.custom) && (
				<ServerHealth entry={entry} onChange={refresh} />
			)}
			{connecting && !connected && (
				<ConnectFlow
					entry={entry}
					onCancel={() => setConnecting(false)}
					onConnected={() => {
						setConnecting(false);
						refresh();
					}}
				/>
			)}
			{connected && <Connected entry={entry} onChange={refresh} />}
			{stillAllowed && <StillAllowed name={entry.name} done="Disconnected" onClose={() => setStillAllowed(false)} />}
		</div>
	);
}

function ServerHealth({ entry, onChange }: { entry: CatalogEntry; onChange: () => void }) {
	const store = useStore();
	const [busy, setBusy] = useState(false);
	const [confirming, setConfirming] = useState(false);
	const [removing, setRemoving] = useState<"now" | "still allowed">();
	const health = entry.health;
	const connected = entry.connection?.status === "connected";
	const check = async () => {
		setBusy(true);
		try {
			await store.api.checkConnection({ appId: entry.id });
		} finally {
			setBusy(false);
			onChange();
		}
	};
	const leave = () => {
		store.reload("catalog");
		navigate("/connectors");
	};
	const remove = async () => {
		setRemoving("now");
		try {
			if ((await store.api.removeCustomServer({ appId: entry.id })).stillAllowed) setRemoving("still allowed");
			else leave();
		} catch (error) {
			setRemoving(undefined);
			throw error;
		}
	};
	const state = !connected ? "idle" : busy ? "checking" : (health?.status ?? "idle");
	return (
		<div className="kb-server-health" data-ref="server-health">
			<p
				className="kb-server-status"
				data-state={state === "ok" ? "ok" : state === "signin" ? "signin" : state === "error" ? "error" : undefined}
				role="status"
			>
				{state === "ok" ? (
					<CircleCheck size={14} aria-hidden />
				) : state === "signin" ? (
					<KeyRound size={14} aria-hidden />
				) : state === "error" ? (
					<CircleAlert size={14} aria-hidden />
				) : null}
				<span>
					{state === "checking"
						? "Checking…"
						: state === "ok"
							? `Working · ${health?.toolCount ?? 0} ${health?.toolCount === 1 ? "tool" : "tools"} · checked ${age(health!.checkedAt)}`
							: state === "signin"
								? "Needs a new sign-in. Disconnect, then connect again."
								: state === "error"
									? `${health?.error ?? "Not responding."} Checked ${age(health!.checkedAt)}.`
									: "Not connected yet."}
				</span>
			</p>
			<span className="kb-server-health__actions">
				{connected && (
					<button type="button" className="kb-pill" disabled={busy} onClick={() => void check()}>
						Check now
					</button>
				)}
				{entry.custom && <RenameServer entry={entry} onChange={onChange} />}
				{entry.custom &&
					(confirming ? (
						<>
							<button
								type="button"
								className="kb-pill kb-pill--danger"
								disabled={removing !== undefined}
								onClick={() => void remove()}
							>
								{removing ? "Removing…" : "Remove for good"}
							</button>
							<button
								type="button"
								className="kb-pill"
								disabled={removing !== undefined}
								onClick={() => setConfirming(false)}
							>
								Keep
							</button>
						</>
					) : (
						<button type="button" className="kb-pill" onClick={() => setConfirming(true)}>
							Remove server
						</button>
					))}
			</span>
			{removing === "still allowed" && <StillAllowed name={entry.name} done="Removed" onClose={leave} />}
		</div>
	);
}

function RenameServer({ entry, onChange }: { entry: CatalogEntry; onChange: () => void }) {
	const store = useStore();
	const [name, setName] = useState<string>();
	const [error, setError] = useState<string>();
	if (name === undefined)
		return (
			<button type="button" className="kb-pill" onClick={() => setName(entry.name)}>
				Rename
			</button>
		);
	const save = async () => {
		try {
			await store.api.updateConnection({ appId: entry.id, name: name.trim() });
			setName(undefined);
			setError(undefined);
			store.reload("catalog");
			onChange();
		} catch (failure) {
			setError(failure instanceof Error ? failure.message : String(failure));
		}
	};
	return (
		<form
			className="kb-set-inline"
			onSubmit={(event) => {
				event.preventDefault();
				void save();
			}}
		>
			<Input aria-label="Server name" autoFocus maxLength={60} value={name} onChange={(e) => setName(e.target.value)} />
			<button type="submit" className="kb-pill" disabled={!name.trim() || name.trim() === entry.name}>
				Save
			</button>
			<button type="button" className="kb-pill" onClick={() => setName(undefined)}>
				Cancel
			</button>
			{error && (
				<span className="kb-settings__hint" role="alert">
					{error}
				</span>
			)}
		</form>
	);
}

const age = (at: number) => {
	const text = formatAge(at);
	return text === "now" ? "just now" : `${text} ago`;
};

function Connected({ entry, onChange }: { entry: CatalogEntry; onChange: () => void }) {
	const store = useStore();
	const [note, setNote] = useDerivedState(entry.usageNote ?? "");
	const leaveNote = useLeave<HTMLTextAreaElement>((gone) => {
		if (gone && !store.peek<CatalogEntry>(`catalog:${entry.id}`)?.connection) return;
		if (note !== (entry.usageNote ?? "") && note.length <= USAGE_NOTE_MAX)
			void store.api.updateConnection({ appId: entry.id, usageNote: note }).then(onChange);
	});
	const [removing, setRemoving] = useState<{ id: string; name: string }>();
	const { data } = useResource("skills:all", (api) => api.listSkills({}));
	const skills = (data?.skills ?? []).filter((s) => s.appId === entry.id);
	const { data: helpers } = useResource(`helper-presets:${entry.id}`, (api) => api.listHelperPresets({}));
	const presets = (helpers?.presets ?? []).filter((preset) => preset.appId === entry.id);
	return (
		<>
			<section className="kb-settings__field">
				<div className="kb-settings__label">Usage note</div>
				<UsageNote value={note} onChange={setNote} {...leaveNote} />
			</section>
			{!entry.health && !entry.custom && <AppAccounts entry={entry} onChange={onChange} />}
			<section className="kb-settings__field">
				<div className="kb-settings__label">Permissions</div>
				<ConnectorPermissions
					value={entry.permissions}
					tools={entry.tools}
					onChange={(change) =>
						void store
							.save<CatalogEntry>(
								`catalog:${entry.id}`,
								(now) => ({ ...now, permissions: change(now.permissions) }),
								({ permissions }) => store.api.updateConnection({ appId: entry.id, permissions }),
							)
							.then(onChange)
					}
				/>
			</section>
			{skills.length > 0 && (
				<section className="kb-settings__field">
					<div className="kb-settings__label">Skills</div>
					<ul className="kb-knowledge__list">
						{skills.map((skill) => (
							<li key={skill.id} className="kb-knowledge__item">
								<span className="kb-knowledge__name">
									{skill.name}: {skill.description}
								</span>
								<button
									type="button"
									className="kb-chip__remove"
									aria-label={`Remove ${skill.name}`}
									onClick={() => setRemoving(skill)}
								>
									<X size={12} />
								</button>
							</li>
						))}
					</ul>
				</section>
			)}
			{presets.length > 0 && (
				<section className="kb-settings__field" data-ref="helper-presets">
					<div className="kb-settings__label">Helper presets</div>
					<p className="kb-settings__hint">Roles your bots can give a helper they start for a task.</p>
					<ul className="kb-knowledge__list">
						{presets.map((preset) => (
							<li key={preset.name} className="kb-knowledge__item">
								<span className="kb-knowledge__name">
									{preset.name}
									{preset.description ? `: ${preset.description}` : ""}
								</span>
							</li>
						))}
					</ul>
				</section>
			)}
			{removing && (
				<Confirm
					danger
					title={`Remove ${removing.name}?`}
					action="Remove"
					pending="Removing…"
					onConfirm={() => store.api.deleteSkill({ id: removing.id }).then(onChange)}
					onClose={() => setRemoving(undefined)}
				>
					Bots stop using this skill. {entry.name} stays connected.
				</Confirm>
			)}
		</>
	);
}
