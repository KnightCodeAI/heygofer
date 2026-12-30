import {
	Activity as ActivityIcon,
	BarChart3,
	GitPullRequest,
	KeyRound,
	Lightbulb,
	MessageCircle,
	Mic,
	Monitor,
	Settings,
	ShieldCheck,
	Sparkles,
	Terminal,
} from "../primitives/icons/index.ts";
import { type ReactNode, useState } from "react";
import { Activity } from "../features/activity/Activity.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { decoded, navigate, type SettingsSection } from "../framework/routes.ts";
import { Usage } from "../features/usage/Usage.tsx";
import { Account } from "../features/settings/Account.tsx";
import { Approvals } from "../features/settings/Approvals.tsx";
import { Billing } from "../features/settings/Billing.tsx";
import { ApiKeys } from "../features/settings/ApiKeys.tsx";
import { Channels } from "../features/settings/Channels.tsx";
import { BackupModels } from "../features/settings/BackupModels.tsx";
import { ComputerModel } from "../features/settings/ComputerModel.tsx";
import { AddGitHubApp, GitHub } from "../features/settings/GitHub.tsx";
import { ConnectProviders } from "../features/settings/ConnectProviders.tsx";
import { LocalModels } from "../features/settings/LocalModels.tsx";
import { HomeRouting } from "../features/settings/HomeRouting.tsx";
import { Preparation } from "../features/settings/Preparation.tsx";
import { Tailscale } from "../features/settings/Tailscale.tsx";
import { ThisComputer } from "../features/settings/ThisComputer.tsx";
import { NewVaultItem, Vault } from "../features/settings/Vault.tsx";
import { VoiceSettings } from "../features/settings/Voice.tsx";
import { Select } from "../primitives/Select.tsx";
import { useAnimationFrame } from "../framework/hooks.ts";

export type SettingsView = SettingsSection | "activity";

type NavId = Exclude<SettingsView, "billing">;

export const SETTINGS_NAV: {
	id: NavId;
	label: string;
	icon: ReactNode;
	page: () => ReactNode;
	action?: () => ReactNode;
	groupStart?: true;
}[] = [
	{ id: "account", label: "General", icon: <Settings size={15} />, page: () => <Account /> },
	{ id: "computer", label: "Computer", icon: <Monitor size={15} />, page: () => <ComputerSettings /> },
	{ id: "approvals", label: "Approvals", icon: <ShieldCheck size={15} />, page: () => <Approvals /> },
	{ id: "preparation", label: "Preparation", icon: <Lightbulb size={15} />, page: () => <Preparation /> },
	{ id: "vault", label: "Vault", icon: <KeyRound size={15} />, page: () => <Vault />, action: () => <NewVaultItem /> },
	{
		id: "usage",
		label: "Usage & billing",
		icon: <BarChart3 size={15} />,
		groupStart: true,
		page: () => (
			<>
				<Usage />
				<Billing />
			</>
		),
	},
	{
		id: "channels",
		label: "Chat apps",
		icon: <MessageCircle size={15} />,
		page: () => <Channels />,
		groupStart: true,
	},
	{ id: "voice", label: "Voice", icon: <Mic size={15} />, page: () => <VoiceSettings /> },
	{ id: "providers", label: "AI providers", icon: <Sparkles size={15} />, page: () => <ProviderSettings /> },
	{
		id: "github",
		label: "GitHub",
		icon: <GitPullRequest size={15} />,
		page: () => <GitHub />,
		action: () => <AddGitHubApp />,
	},
	{ id: "api", label: "API & agents", icon: <Terminal size={15} />, page: () => <ApiKeys /> },
	{
		id: "activity",
		label: "Activity",
		icon: <ActivityIcon size={15} />,
		page: () => <Activity />,
		groupStart: true,
	},
];

const open = (id: NavId) => navigate(id === "activity" ? { name: "activity" } : { name: "settings", section: id });

export function SettingsDialog({ view, onClose }: { view: SettingsView; onClose: () => void }) {
	const id: NavId = view === "billing" ? "usage" : view;
	const current = SETTINGS_NAV.find((item) => item.id === id) ?? SETTINGS_NAV[0]!;
	const firstOther = SETTINGS_NAV.find((item) => item.id !== current.id)?.id;
	const [scrolledFor, setScrolledFor] = useState<string>();
	useAnimationFrame(() => {
		const anchor = decoded(location.hash.slice(1));
		if (anchor) document.getElementById(anchor)?.scrollIntoView({ block: "center" });
		setScrolledFor(current.id);
		return false;
	}, scrolledFor !== current.id);
	return (
		<Dialog
			open
			onOpenChange={(isOpen) => !isOpen && onClose()}
			title="Settings"
			bare
			width={900}
			className="kb-settings-dialog"
			dataRef="dialog"
		>
			<div className="kb-settings-dialog__layout">
				<nav className="kb-settings-nav" aria-label="Settings sections" data-ref="settings-nav">
					{SETTINGS_NAV.map((item) => {
						const active = item.id === current.id;
						const ref = active ? "nav-item-active" : item.id === firstOther ? "nav-item" : undefined;
						return (
							<button
								key={item.id}
								type="button"
								className="kb-settings-nav__item"
								aria-current={active ? "page" : undefined}
								data-ref={ref}
								data-group-start={item.groupStart ? "" : undefined}
								onClick={() => open(item.id)}
							>
								<span className="kb-settings-nav__icon" aria-hidden>
									{item.icon}
								</span>
								<span className="kb-settings-nav__label">{item.label}</span>
							</button>
						);
					})}
				</nav>
				<div className="kb-settings-picker">
					<Select
						label="Settings section"
						value={current.id}
						onValueChange={(id) => open(id as NavId)}
						options={SETTINGS_NAV.map((item) => ({ value: item.id, label: item.label }))}
					/>
				</div>
				<section className="kb-settings-panel" aria-labelledby="kb-settings-title" data-ref="panel">
					<header
						className={
							current.action
								? "kb-settings-panel__header kb-settings-panel__header--action"
								: "kb-settings-panel__header"
						}
						data-ref="pane-header"
					>
						<h2 className="kb-settings-panel__title" id="kb-settings-title">
							{current.label}
						</h2>
						{current.action?.()}
					</header>
					<div className="kb-settings-panel__body" data-ref="settings-body" key={current.id}>
						<div className="kb-settings-panel__content">{current.page()}</div>
					</div>
				</section>
			</div>
		</Dialog>
	);
}

function ProviderSettings() {
	return (
		<>
			<ConnectProviders />
			<LocalModels />
			<BackupModels />
			<ComputerModel />
		</>
	);
}

function ComputerSettings() {
	return (
		<>
			<ThisComputer />
			<HomeRouting />
			<Tailscale />
		</>
	);
}
