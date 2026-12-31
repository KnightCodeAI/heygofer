import { passkeyCreationOptions, passkeyCredentialJson } from "../../client/passkey.ts";
import { confirmWithPasskey } from "../../client/spend.ts";
import { KeyRound, Trash2 } from "../../primitives/icons/index.ts";
import { CopyButton } from "../../primitives/CopyButton.tsx";
import { useRef, useState } from "react";
import { ModelPicker, useModels } from "../../shared/models/ModelPicker.tsx";
import { Button } from "../../primitives/Button.tsx";
import { Dialog } from "../../primitives/Dialog.tsx";
import { Alert } from "../../primitives/Feedback.tsx";
import { Input } from "../../primitives/Input.tsx";
import { Select } from "../../primitives/Select.tsx";
import { useToast } from "../../primitives/Toast.tsx";
import { BOTS, useResource, useStore } from "../../client/store.ts";
import { getThemePreference, setThemePreference, type ThemePreference } from "../../framework/theme.ts";
import { formatDay } from "../../framework/time.ts";
import { useDesktopHost, usePlatform } from "../../framework/platform.ts";
import { type Prefs, setPref, usePref } from "../../framework/prefs.ts";
import { Toggle } from "../../primitives/Toggle.tsx";
import { useTakenParam } from "../../framework/routes.ts";
import { signOut } from "../../client/sign-out.ts";
import { UnsentMessages } from "../../client/unsent.ts";
import { importAccount, readAccountExport } from "./account-import.ts";
import { DevicePush } from "./DevicePush.tsx";
import { SignedInDevices } from "./Devices.tsx";
import { NotLoaded, SettingsCard, SettingsRow, SettingsSection } from "../../primitives/settings-parts.tsx";
import { playReplySound } from "../../framework/reply-sound.ts";
import { useDerivedState, useLeave } from "../../framework/hooks.ts";
import { saveFrom } from "../../framework/save-file.ts";

const ZONES = [
	"UTC",
	"America/New_York",
	"America/Chicago",
	"America/Los_Angeles",
	"Europe/London",
	"Europe/Berlin",
	"Asia/Kolkata",
	"Asia/Singapore",
	"Asia/Tokyo",
	"Australia/Sydney",
];

const PROVIDERS = { github: "GitHub", google: "Google" } as const;

const notLinked = (reason: string, name: string) => {
	if (reason === "elsewhere") return `That ${name} sign-in already opens another HeyGofer account.`;
	if (reason === "denied") return "You cancelled. Choose Link under Sign-in below to start again.";
	if (reason === "unverified")
		return `Your email address on ${name} is not verified. Verify it there, then choose Link again.`;
	if (reason === "other_browser")
		return "It was started in another tab or browser, or too long ago. Choose Link under Sign-in below to start again.";
	if (reason === "state") return "It took too long. Choose Link under Sign-in below to start again.";
	return `${name} did not finish the sign-in. Choose Link under Sign-in below to try again.`;
};

export function Account() {
	const store = useStore();
	const toast = useToast();
	const { data: account, error, reload } = useResource("account", (api) => api.getAccount({}));
	const {
		data: signIn,
		error: signInError,
		reload: reloadSignIn,
	} = useResource("sign-in", (api) => api.listSignInMethods({}));
	const models = useModels();
	const [name, setName] = useDerivedState(account?.name ?? "");
	const [theme, setTheme] = useState<ThemePreference>(getThemePreference);
	const [deleting, setDeleting] = useState(false);
	const [leaving, setLeaving] = useState(false);
	const web = usePlatform() === "web";
	const desktop = useDesktopHost();
	const onWeb = (step: string) => {
		desktop?.openOnWeb("/settings/account");
		toast({
			text: "Continue in your browser",
			detail: `${step} in Settings there: passkeys work in your browser, not in the app.${account?.email ? ` Sign in as ${account.email}.` : ""}`,
		});
	};
	const linkReason = useTakenParam("link_error", signIn !== undefined);
	const linkTried = useTakenParam("link", signIn !== undefined);
	const update = (patch: Parameters<typeof store.api.updateAccount>[0]) =>
		void store.api.updateAccount(patch).then(() => store.reload("account"));
	const leaveName = useLeave<HTMLInputElement>(() => name.trim() && update({ name: name.trim() }));
	const zone = account ? (account.timeZone ?? "UTC") : "";
	const zones = !zone || ZONES.includes(zone) ? ZONES : [zone, ...ZONES];
	const exportData = async () => {
		if (desktop) return onWeb("Export your data");
		try {
			const { challenge } = await store.api.exportChallenge({});
			let passkey: unknown;
			if (challenge) {
				passkey = await confirmWithPasskey(challenge);
				if (passkey === undefined)
					return toast({ text: "Export cancelled", detail: "The passkey check did not finish.", tone: "warning" });
			}
			const { fileId } = await store.api.exportAccount(passkey === undefined ? {} : { passkey });
			const { url } = await store.api.getFile({ id: fileId });
			saveFrom(url);
		} catch (cause) {
			toast({
				text: "Your data could not be exported",
				detail: cause instanceof Error ? cause.message : undefined,
				tone: "error",
			});
		}
	};
	const leave = async () => {
		setLeaving(true);
		try {
			if (desktop) {
				await desktop.signOut();
				new UnsentMessages().forget();
			} else await signOut();
		} catch (cause) {
			setLeaving(false);
			toast({
				text: "You could not be signed out",
				detail: cause instanceof Error ? cause.message : undefined,
				tone: "error",
			});
		}
	};
	const importFile = useRef<HTMLInputElement>(null);
	const [importing, setImporting] = useState(false);
	const importData = async (file: File) => {
		setImporting(true);
		try {
			const data = readAccountExport(await file.text());
			const done = await importAccount(store.api, data);
			store.reload(BOTS);
			store.reload("skills:all");
			const { chats, files, pages } = data.leftBehind;
			const kept = chats + files + pages > 0 ? "Chats, files and pages stay in the export file." : "";
			const missed = done.failed.length ? `Not brought back: ${done.failed.join(", ")}.` : "";
			toast({
				text: `Imported ${done.bots} ${done.bots === 1 ? "bot" : "bots"} and ${done.skills} ${done.skills === 1 ? "skill" : "skills"}`,
				detail: [kept, missed].filter(Boolean).join(" ") || undefined,
				tone: done.failed.length ? "warning" : "success",
			});
		} catch (cause) {
			toast({
				text: "That export could not be read",
				detail: cause instanceof Error ? cause.message : undefined,
				tone: "error",
			});
		} finally {
			setImporting(false);
		}
	};
	const addPasskey = async () => {
		if (desktop) return onWeb("Add the passkey");
		const { options } = await store.api.beginPasskey({});
		const credential = (await navigator.credentials
			?.create({ publicKey: passkeyCreationOptions(options) })
			.catch(() => null)) as PublicKeyCredential | null;
		if (!credential) return toast({ text: "Passkey not added", tone: "warning" });
		await store.api.addPasskey({ name: "This device", response: passkeyCredentialJson(credential) });
		store.reload("sign-in");
	};
	const tried = linkTried === "github" || linkTried === "google" ? PROVIDERS[linkTried] : undefined;
	return (
		<>
			{linkReason && tried && signIn && (
				<Alert tone={linkReason === "denied" ? "neutral" : "danger"} title={`${tried} was not linked`}>
					{notLinked(linkReason, tried)}
				</Alert>
			)}
			<NotLoaded error={account ? undefined : error} onRetry={reload} />
			<SettingsSection title="Account">
				<SettingsCard>
					<div className="kb-account-card">
						<span className="kb-account-card__avatar" aria-hidden>
							{account && (account.name || account.email || "?").slice(0, 1).toUpperCase()}
						</span>
						<div className="kb-account-card__body">
							{account?.name ? (
								<span className="kb-account-card__name" data-ref="account-card-name">
									{account.name}
								</span>
							) : (
								<input
									className="kb-account-card__name"
									aria-label="Your name"
									placeholder="Enter your name"
									value={name}
									disabled={!account}
									onChange={(e) => setName(e.target.value)}
									onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
									{...leaveName}
								/>
							)}
							<span className="kb-account-card__meta">
								{account?.email}
								{account?.handle && ` · ${account.handle}`}
								{account?.email && <CopyButton text={account.email} label="Copy email address" size={13} />}
							</span>
						</div>
						<div className="kb-account-card__actions">
							<Button variant="secondary" onClick={() => void exportData()}>
								Export data
							</Button>
							<Button variant="secondary" disabled={importing} onClick={() => importFile.current?.click()}>
								{importing ? "Importing…" : "Import data"}
							</Button>
							<input
								ref={importFile}
								type="file"
								accept=".json,application/json"
								hidden
								aria-label="Pick an account export"
								onChange={(event) => {
									const file = event.target.files?.[0];
									event.target.value = "";
									if (file) void importData(file);
								}}
							/>
							{(web || desktop) && (
								<Button variant="secondary" disabled={leaving} onClick={() => void leave()}>
									{leaving ? "Signing out…" : "Sign out"}
								</Button>
							)}
						</div>
					</div>
				</SettingsCard>
			</SettingsSection>
			<SettingsSection title="How bots talk to you">
				<SettingsCard>
					<SettingsRow
						first
						title="Talking style"
						hint="How every bot sounds when it writes to you. Your instructions to a bot still win."
						control={
							<Select
								label="Talking style"
								value={account ? (account.talkingStyle ?? "native") : ""}
								disabled={!account}
								onValueChange={(next) => update({ talkingStyle: next as "native" | "warm" | "casual" })}
								options={[
									{ value: "native", label: "Plain" },
									{ value: "warm", label: "Warm" },
									{ value: "casual", label: "Casual" },
								]}
							/>
						}
					/>
					<SettingsRow
						title="Quick updates while working"
						hint="A short note when a bot starts a longer job, and what you'll get. Written in the bot's voice."
						control={
							<Toggle
								label="Quick updates while working"
								checked={account !== undefined && account.quickUpdates !== false}
								disabled={!account}
								onCheckedChange={(next) => update({ quickUpdates: next })}
							/>
						}
					/>
					<SettingsRow
						title="Your messages"
						hint="The colour of what you send in a bot's chat."
						control={<BubbleColor />}
					/>
				</SettingsCard>
			</SettingsSection>
			<SettingsSection title="Appearance">
				<SettingsCard>
					{web && (
						<SettingsRow
							first
							title="Theme"
							control={
								<Select
									label="Theme"
									value={theme}
									onValueChange={(next) => {
										setTheme(next as ThemePreference);
										setThemePreference(next as ThemePreference);
									}}
									options={[
										{ value: "system", label: "System" },
										{ value: "light", label: "Light" },
										{ value: "dark", label: "Dark" },
									]}
								/>
							}
						/>
					)}
				</SettingsCard>
			</SettingsSection>
			<SettingsSection title="Defaults">
				<SettingsCard>
					<SettingsRow
						first={!web}
						title="Time zone"
						control={
							<Select
								label="Time zone"
								value={zone}
								disabled={!account}
								options={zones.map((z) => ({ value: z, label: z.replace(/_/g, " ") }))}
								onValueChange={(timeZone) => update({ timeZone })}
							/>
						}
					/>
					<SettingsRow
						title="Model for new bots"
						hint="Set from the first provider you connect. Change it any time."
						control={
							account && models.length > 0 ? (
								<ModelPicker
									label="Model for new bots"
									value={account.defaultModel ?? null}
									onChange={(picked) => picked && update({ defaultModel: picked })}
								/>
							) : undefined
						}
					/>
				</SettingsCard>
			</SettingsSection>
			<SettingsSection title="Chat">
				<SettingsCard>
					<ChoiceRow
						name="sendWithEnter"
						title="Send messages with"
						hint="The key that sends. The other starts a new line."
						on="Enter"
						off="Ctrl+Enter"
					/>
					<ChoiceRow
						name="waitWhileBusy"
						title="Sending while a bot works"
						hint="What happens to a message you send while a bot is busy."
						on="Send it when the bot is done"
						off="Add it to what the bot is doing"
					/>
					<PrefRow
						name="streamReplies"
						title="Stream replies"
						hint="Show a reply as it is written. Off: it appears when it is finished."
					/>
					<PrefRow
						name="confirmLinks"
						title="Ask before opening links"
						hint="Show where a link to another site goes before it opens."
					/>
					<PrefRow
						name="modelInComposer"
						title="Model in the message box"
						hint="Show the bot's model and thinking beside Send in a chat with one bot, and change them there."
					/>
					<PrefRow
						name="replySound"
						title="Sound when a bot answers"
						hint="A short sound when a reply finishes in a chat you are not looking at."
						onChange={(next) => next && playReplySound()}
					/>
				</SettingsCard>
			</SettingsSection>
			<SettingsSection title="Sign-in">
				<NotLoaded error={signIn ? undefined : signInError} onRetry={reloadSignIn} what="your sign-in methods" />
				<SettingsCard>
					{(signIn?.methods ?? []).map((method) => (
						<SettingsRow
							key={method.kind + method.label}
							title={method.label}
							hint={method.kind === "email" ? "One-time email code" : undefined}
						/>
					))}
					{web &&
						signIn &&
						signIn.linkable
							.filter((kind) => !signIn.methods.some((method) => method.kind === kind))
							.map((kind) => (
								<SettingsRow
									key={`link-${kind}`}
									title={PROVIDERS[kind]}
									hint="Not linked"
									control={
										<form method="post" action={`/auth/${kind}/link?next=${encodeURIComponent("/settings/account")}`}>
											<Button variant="subtle" size="sm" type="submit">
												Link
											</Button>
										</form>
									}
								/>
							))}
					{(signIn?.passkeys ?? []).map((passkey) => (
						<SettingsRow
							key={passkey.id}
							title={
								<span className="kb-set-inline">
									<KeyRound size={14} /> {passkey.name}
								</span>
							}
							hint={`Added ${formatDay(passkey.createdAt)}${passkey.lastUsedAt ? ` · last used ${formatDay(passkey.lastUsedAt)}` : ""}`}
							control={
								<button
									type="button"
									className="kb-hover-actions__button"
									aria-label={`Remove ${passkey.name}`}
									onClick={() => void store.api.deletePasskey({ id: passkey.id }).then(() => store.reload("sign-in"))}
								>
									<Trash2 size={14} />
								</button>
							}
						/>
					))}
					<SettingsRow
						title="Passkeys"
						hint="Sign in, and confirm spending, with your device."
						control={
							<Button variant="subtle" size="sm" onClick={() => void addPasskey()}>
								Add a passkey
							</Button>
						}
					/>
				</SettingsCard>
			</SettingsSection>
			<SignedInDevices />
			<DevicePush />
			<SettingsSection title="Your data">
				<SettingsCard>
					<SettingsRow
						title="Export everything"
						hint="Your bots, chats, memory, pages and files, as one archive."
						control={
							<Button variant="subtle" size="sm" onClick={() => void exportData()}>
								Export
							</Button>
						}
					/>
					<SettingsRow
						title="Delete account"
						hint="Deletes your bots, their computer and everything they made. This cannot be undone."
						control={
							<Button variant="subtle" size="sm" onClick={() => setDeleting(true)}>
								Delete
							</Button>
						}
					/>
				</SettingsCard>
			</SettingsSection>
			{deleting && account?.handle && <DeleteAccount handle={account.handle} onClose={() => setDeleting(false)} />}
		</>
	);
}

function DeleteAccount({ handle, onClose }: { handle: string; onClose: () => void }) {
	const store = useStore();
	const [confirm, setConfirm] = useState("");
	const [problem, setProblem] = useState<string>();
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="Delete your account?"
			width={440}
			footer={
				<>
					<Button variant="secondary" onClick={onClose}>
						Cancel
					</Button>
					<Button
						variant="primary"
						disabled={confirm !== handle}
						onClick={() =>
							void store.api
								.deleteAccount({ confirm })
								.then(() => {
									new UnsentMessages().forget();
									location.assign("/");
								})
								.catch((cause: unknown) =>
									setProblem(cause instanceof Error ? cause.message : "Could not delete the account. Try again."),
								)
						}
					>
						Delete everything
					</Button>
				</>
			}
		>
			<div className="kb-dialog__body kb-settings">
				<p className="kb-dialog__text">
					Type your handle, {handle}, to confirm. Your bots, their computer, chats, memory, pages and files are deleted.
				</p>
				<Input aria-label="Confirm handle" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
				{problem && <p className="kb-create__error">{problem}</p>}
			</div>
		</Dialog>
	);
}

function PrefRow({
	name,
	title,
	hint,
	onChange,
}: {
	name: keyof Prefs;
	title: string;
	hint: string;
	onChange?: (next: boolean) => void;
}) {
	const value = usePref(name);
	return (
		<SettingsRow
			title={title}
			hint={hint}
			control={
				<Toggle
					label={title}
					checked={value}
					onCheckedChange={(next) => {
						setPref(name, next);
						onChange?.(next);
					}}
				/>
			}
		/>
	);
}

function ChoiceRow({
	name,
	title,
	hint,
	on,
	off,
}: {
	name: keyof Prefs;
	title: string;
	hint: string;
	on: string;
	off: string;
}) {
	const value = usePref(name);
	return (
		<SettingsRow
			title={title}
			hint={hint}
			control={
				<Select
					label={title}
					value={value ? "on" : "off"}
					onValueChange={(next) => setPref(name, next === "on")}
					options={[
						{ value: "on", label: on },
						{ value: "off", label: off },
					]}
				/>
			}
		/>
	);
}

function BubbleColor() {
	const neutral = usePref("neutralBubbles");
	return (
		<Select
			label="Your messages"
			value={neutral ? "neutral" : "bot"}
			onValueChange={(next) => setPref("neutralBubbles", next === "neutral")}
			options={[
				{ value: "bot", label: "The bot's colour" },
				{ value: "neutral", label: "Neutral" },
			]}
		/>
	);
}
