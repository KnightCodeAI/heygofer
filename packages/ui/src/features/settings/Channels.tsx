import type { Account, Bot, ChannelLink, ModelRef } from "@heygofer/protocol";
import { Trash2, X } from "../../primitives/icons/index.ts";
import { useState } from "react";
import { ModelPicker, modelKey, useModels } from "../../shared/models/ModelPicker.tsx";
import { formatTime } from "../../framework/time.ts";
import { useTakenParam } from "../../framework/routes.ts";
import { Button } from "../../primitives/Button.tsx";
import { CopyButton } from "../../primitives/CopyButton.tsx";
import { Alert } from "../../primitives/Feedback.tsx";
import { Input } from "../../primitives/Input.tsx";
import { Select } from "../../primitives/Select.tsx";
import { Toggle } from "../../primitives/Toggle.tsx";
import { useToast } from "../../primitives/Toast.tsx";
import { useBots, useResource, useStore } from "../../client/store.ts";
import { useLeave } from "../../framework/hooks.ts";
import { ChatApps } from "./ChatApps.tsx";
import { NotLoaded, SettingsCard, SettingsRow, SettingsSection } from "../../primitives/settings-parts.tsx";
const CHANNEL_NAMES: Record<ChannelLink["channel"], string> = {
	telegram: "Telegram",
	slack: "Slack",
	email: "Email",
	discord: "Discord",
	whatsapp: "WhatsApp",
	teams: "Teams",
	googlechat: "Google Chat",
	imessage: "iMessage",
};

const SLACK_NOT_CONNECTED = new Map([
	["failed", "Slack did not finish the install."],
	["cancelled", "You cancelled on Slack's page."],
	["expired", "The install link had expired or was not valid."],
	["signed_out", "You were signed out of HeyGofer in this browser when Slack sent you back."],
	[
		"other_account",
		"This install was started in another HeyGofer account. If it was meant for that one, sign in to it and start there.",
	],
]);

const NO_CODE = "No code could be made";

export function Channels() {
	const store = useStore();
	const toast = useToast();
	const { data, error, reload } = useResource("channels", (api) => api.getChannels({}));
	const slackReturn = useTakenParam("slack", data !== undefined);
	const [startedAgain, setStartedAgain] = useState(false);
	const { data: bots } = useBots();
	const active = (bots?.bots ?? []).filter((b) => !b.archived);
	const [code, setCode] = useState<{ code: string; expiresAt: number }>();
	const [slackCode, setSlackCode] = useState<{ code: string; expiresAt: number }>();
	const refresh = () => store.reload("channels");
	const name = (botId: string) => (bots?.bots ?? []).find((b) => b.id === botId)?.name ?? botId;
	const orSay = (text: string, work: () => Promise<unknown>) =>
		void work().catch((cause: unknown) =>
			toast({ text, detail: cause instanceof Error ? cause.message : undefined, tone: "error" }),
		);
	if (!data) return <NotLoaded error={error} onRetry={reload} />;
	const slackButton = data.slackInstalled ? "Reinstall" : "Add to Slack";
	const notConnected = SLACK_NOT_CONNECTED.get(slackReturn ?? "");
	return (
		<>
			{notConnected && !startedAgain && !data.slackOff && (
				<Alert tone={slackReturn === "cancelled" ? "neutral" : "danger"} title="Slack was not connected">
					{notConnected} Choose {slackButton} below to{" "}
					{slackReturn === "other_account" ? "connect this account" : "start again"}.
				</Alert>
			)}
			{slackReturn === "installed" && data.slackInstalled && (
				<Alert tone="accent" title="Slack is connected">
					Choose Link DMs below to message your bots there.
				</Alert>
			)}
			<SettingsSection
				title="How messages find a bot"
				hint='Each app is linked once, and all your bots answer through it. Name a bot to reach it ("Ada, ..." or "@Ada"); otherwise each message goes to the bot it is for. Pin a conversation below to keep it with one bot.'
			>
				<RouterModel bots={active} />
			</SettingsSection>
			<SettingsSection
				title="Email"
				hint="Your bots share one address. Each sends under its own name, a reply goes back to the bot that wrote, and new mail goes to the bot it is for."
			>
				<SettingsCard>
					{data.address ? (
						<SettingsRow
							title="Your bots' address"
							hint={<Address address={data.address} />}
							control={<CopyAddress text={data.address} />}
						/>
					) : data.emailOff ? (
						<SettingsRow
							title="Email is not set up on this server"
							hint="Its owner turns it on with the server's mail settings; until then bots have no email address."
						/>
					) : (
						<SettingsRow
							title="No address yet"
							hint="Reload HeyGofer to choose your handle: your address is your handle at the bots' mail domain."
						/>
					)}
				</SettingsCard>
			</SettingsSection>
			{!data.telegramOff && (
				<SettingsSection title="Telegram" hint="Get a code and send it to the HeyGofer Telegram bot within 10 minutes.">
					<SettingsCard>
						<SettingsRow
							title="Link a chat"
							control={
								<Button
									variant="subtle"
									size="sm"
									onClick={() => orSay(NO_CODE, () => store.api.createTelegramCode({}).then(setCode))}
								>
									Get code
								</Button>
							}
						/>
						{code && (
							<div className="kb-set-pad">
								<span className="kb-code-chip" data-ref="telegram-code">
									{code.code}
								</span>
								<span className="kb-set-row__hint">Valid until {formatTime(code.expiresAt)}.</span>
							</div>
						)}
					</SettingsCard>
				</SettingsSection>
			)}
			{!data.slackOff && (
				<SettingsSection title="Slack">
					<SettingsCard>
						<SettingsRow
							title={data.slackInstalled ? "Installed" : "Not installed"}
							hint={
								data.slackInstalled
									? "Reinstall to add another workspace, or once if your bots can't open files, hear private channels or answer under their own names."
									: undefined
							}
							control={
								<Button
									variant="subtle"
									size="sm"
									onClick={() =>
										orSay("Slack could not be opened", async () => {
											const { url } = await store.api.slackInstall({});
											window.open(url, "_blank", "noopener");
											setStartedAgain(true);
										})
									}
								>
									{slackButton}
								</Button>
							}
						/>
						{data.slackInstalled && (
							<SettingsRow
								title="Your direct messages"
								hint="Your DMs with the app reach your bots, in every workspace installed so far."
								control={
									<Button
										variant="subtle"
										size="sm"
										onClick={() =>
											orSay("Your direct messages were not linked", () => store.api.linkSlackDms({}).then(refresh))
										}
									>
										Link DMs
									</Button>
								}
							/>
						)}
						{data.slackInstalled && (
							<SettingsRow
								title="A channel"
								hint="Get a code, then mention the app with it in the channel, within 10 minutes."
								control={
									<Button
										variant="subtle"
										size="sm"
										onClick={() => orSay(NO_CODE, () => store.api.createSlackChannelCode({}).then(setSlackCode))}
									>
										Get code
									</Button>
								}
							/>
						)}
						{slackCode && (
							<div className="kb-set-pad">
								<span className="kb-code-chip" data-ref="slack-code">
									{slackCode.code}
								</span>
								<span className="kb-set-row__hint">Valid until {formatTime(slackCode.expiresAt)}.</span>
							</div>
						)}
					</SettingsCard>
				</SettingsSection>
			)}
			<ChatApps data={data} />
			{data.links.some((link) => !link.mode && link.channel !== "email") && (
				<SettingsSection title="Routines">
					<RoutinesInChat />
				</SettingsSection>
			)}
			{data.links.length > 0 && (
				<SettingsSection title="Linked conversations">
					<SettingsCard>
						{data.links.map((link) => (
							<LinkRow
								key={link.id}
								link={link}
								bots={active}
								botName={link.botId ? name(link.botId) : undefined}
								onChange={refresh}
							/>
						))}
					</SettingsCard>
				</SettingsSection>
			)}
		</>
	);
}

function Address({ address }: { address: string }) {
	const [local, ...domain] = address.split("@");
	return (
		<span className="kb-set-address">
			<span className="kb-set-address__part">{local}</span>
			<wbr />
			<span className="kb-set-address__part">@{domain.join("@")}</span>
		</span>
	);
}

function CopyAddress({ text }: { text: string }) {
	return <CopyButton text={text} label={`Copy ${text}`} title="Copy address" />;
}

function RouterModel({ bots }: { bots: Bot[] }) {
	const store = useStore();
	const models = useModels();
	const { data: account, error, reload } = useResource("account", (api) => api.getAccount({}));
	if (!account) return <NotLoaded error={error} onRetry={reload} what="the model that picks the bot" />;
	const current = account.helperModels.router;
	const main = bots.find((bot) => bot.main) ?? bots[0];
	const option = current ? models.find((model) => modelKey(model) === modelKey(current)) : undefined;
	const save = async (router: ModelRef | undefined) => {
		const { router: _, ...others } = account.helperModels;
		await store.api.updateAccount({ helperModels: router ? { ...others, router } : others });
		store.reload("account");
	};
	return (
		<SettingsCard>
			<SettingsRow
				title="Model that picks the bot"
				hint={
					current
						? `${option?.name ?? current.modelId}. A message naming no bot is read against what each bot is for; when it is unsure, ${main?.name ?? "your main bot"} answers.`
						: `${main ? `${main.name}'s own model` : "Your main bot's model"}. A small, fast model is enough; when it is unsure, ${main?.name ?? "your main bot"} answers.`
				}
				control={
					models.length > 0 ? (
						<span className="kb-backup__actions">
							<ModelPicker
								label="Model that picks the bot"
								placeholder={current ? "Change" : "Choose a model"}
								value={null}
								onChange={(picked) => picked && void save({ provider: picked.provider, modelId: picked.modelId })}
							/>
							{current && (
								<button
									type="button"
									className="kb-hover-actions__button"
									aria-label="Use the main bot's model to pick the bot"
									onClick={() => void save(undefined)}
								>
									<X size={14} />
								</button>
							)}
						</span>
					) : undefined
				}
			/>
		</SettingsCard>
	);
}

function RoutinesInChat() {
	const store = useStore();
	const toast = useToast();
	const { data: account, error, reload } = useResource("account", (api) => api.getAccount({}));
	if (!account) return <NotLoaded error={error} onRetry={reload} what="your routine settings" />;
	const save = (routinesInChat: boolean) =>
		void store
			.save<Account>(
				"account",
				(current) => ({ ...current, routinesInChat }),
				() => store.api.updateAccount({ routinesInChat }),
			)
			.catch((cause: unknown) =>
				toast({
					text: "That was not saved",
					detail: cause instanceof Error ? cause.message : undefined,
					tone: "error",
				}),
			);
	return (
		<SettingsCard>
			<SettingsRow
				title="Send results to my chat app"
				hint="What a routine finds, asks or could not do also goes to the direct chat you wrote from last. It always shows in HeyGofer too."
				control={
					<Toggle
						label="Send routine results to my chat app"
						checked={account.routinesInChat !== false}
						onCheckedChange={save}
					/>
				}
			/>
		</SettingsCard>
	);
}

const ANY_BOT = "any";

function LinkRow({
	link,
	bots,
	botName,
	onChange,
}: {
	link: ChannelLink;
	bots: Bot[];
	botName: string | undefined;
	onChange: () => void;
}) {
	const store = useStore();
	const [rules, setRules] = useState(link.rules ?? "");
	const leaveRules = useLeave<HTMLInputElement>((gone) => {
		const links = store.peek<{ links: ChannelLink[] }>("channels")?.links ?? [];
		if (gone && !links.some((other) => other.id === link.id)) return;
		if (rules !== (link.rules ?? "")) void store.api.updateChannelLink({ id: link.id, rules }).then(onChange);
	});
	const channel = CHANNEL_NAMES[link.channel];
	const choices =
		link.botId && !bots.some((bot) => bot.id === link.botId)
			? [...bots, { id: link.botId, name: botName ?? link.botId }]
			: bots;
	return (
		<div className="kb-set-pad kb-link-row">
			<SettingsRow
				title={`${channel} · ${link.label}`}
				hint={link.botId ? `Pinned to ${botName ?? "a bot"}` : "Each message goes to the bot it is for"}
				control={
					<div className="kb-set-inline">
						<Select
							label={`${channel} ${link.label} answered by`}
							value={link.botId ?? ANY_BOT}
							onValueChange={(value) =>
								void store.api
									.updateChannelLink({ id: link.id, botId: value === ANY_BOT ? null : value })
									.then(onChange)
							}
							options={[
								{ value: ANY_BOT, label: "Any bot" },
								...choices.map((bot) => ({ value: bot.id, label: `Only ${bot.name}` })),
							]}
						/>
						{link.mode && (
							<Select
								label={`${channel} ${link.label} mode`}
								value={link.mode}
								onValueChange={(mode) =>
									void store.api.updateChannelLink({ id: link.id, mode: mode as ChannelLink["mode"] }).then(onChange)
								}
								options={[
									{ value: "mentions", label: "Mentions only" },
									{ value: "listen", label: "Listen" },
								]}
							/>
						)}
						<button
							type="button"
							className="kb-hover-actions__button"
							aria-label={`Remove ${channel} ${link.label}`}
							onClick={() => void store.api.deleteChannelLink({ id: link.id }).then(onChange)}
						>
							<Trash2 size={14} />
						</button>
					</div>
				}
			/>
			{link.mode && (
				<Input
					aria-label={`${channel} ${link.label} room rules`}
					placeholder="Room rules in plain words (optional)"
					value={rules}
					onChange={(e) => setRules(e.target.value)}
					{...leaveRules}
				/>
			)}
		</div>
	);
}
