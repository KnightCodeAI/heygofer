import { ApiError, type Bot, type Notify, SITE_RULES_MAX, type SiteRules, siteName } from "@heygofer/protocol";
import { type ReactNode, useState } from "react";
import { X } from "../../primitives/icons/index.ts";
import { Button } from "../../primitives/Button.tsx";
import { AppTile } from "../../primitives/browser.tsx";
import { Dialog } from "../../primitives/Dialog.tsx";
import { Input, Textarea } from "../../primitives/Input.tsx";
import { Select } from "../../primitives/Select.tsx";
import { Toggle } from "../../primitives/Toggle.tsx";
import { navigate } from "../../framework/routes.ts";
import { BOTS, type BotList, useBots, useResource, useStore, useTyped } from "../../client/store.ts";
import { useToast } from "../../primitives/Toast.tsx";
import { giveAllBots } from "../../shared/models/all-bots-model.ts";
import { ExportBot } from "./ExportBot.tsx";
import { InstructionsHistory } from "./InstructionsHistory.tsx";
import { KnowledgeFiles } from "./KnowledgeFiles.tsx";
import { ManagedBots } from "./ManagedBots.tsx";
import { ModelPicker } from "../../shared/models/ModelPicker.tsx";
import { CapFields } from "../../shared/UsageCaps.tsx";
import { useLeave } from "../../framework/hooks.ts";
import { withItem } from "../../framework/lists.ts";

type Patch = Partial<
	Pick<
		Bot,
		| "name"
		| "purpose"
		| "instructions"
		| "model"
		| "notify"
		| "showTools"
		| "preparation"
		| "computerAccess"
		| "privateComputer"
		| "appIds"
		| "disabledTools"
		| "sites"
		| "caps"
		| "suggestSkills"
		| "finishCheck"
		| "starters"
	>
>;

export type SettingsPage =
	"about" | "instructions" | "knowledge" | "apps" | "tools" | "sites" | "computer" | "team" | "caps" | "share";

export function BotSettings({ bot, onClose, page }: { bot: Bot; onClose?: () => void; page?: SettingsPage }) {
	const show = (group: SettingsPage) => page === undefined || page === group;
	const store = useStore();
	const toast = useToast();
	const { data: allBots } = useBots();
	const { data: catalog } = useResource("catalog", (api) => api.listCatalog({}));
	const connectedApps = (catalog?.entries ?? []).filter((entry) => entry.connection?.status === "connected");
	const [name, setName] = useState(bot.name);
	const [purpose, setPurpose] = useState(bot.purpose);
	const [instructions, setInstructions, settleInstructions] = useTyped(`instructions:${bot.id}`, bot.instructions);
	const [starters, setStarters] = useState((bot.starters ?? []).join("\n"));
	const [history, setHistory] = useState(false);
	const [computerError, setComputerError] = useState<string>();
	const [nameError, setNameError] = useState<string>();

	const update = async (patch: Patch) => {
		const next = await store.api.updateBot({ botId: bot.id, ...patch });
		store.set<BotList>(BOTS, (list) => list && { ...list, bots: list.bots.map((b) => (b.id === next.id ? next : b)) });
	};
	const change = (patch: (now: Bot) => Patch) =>
		store.save<BotList>(
			BOTS,
			(list) => ({ ...list, bots: list.bots.map((b) => (b.id === bot.id ? { ...b, ...patch(b) } : b)) }),
			async (_, list) => {
				const now = list.bots.find((b) => b.id === bot.id);
				if (now) await store.api.updateBot({ botId: bot.id, ...patch(now) });
			},
		);
	const saveText = (field: "name" | "purpose", value: string, gone: boolean) => {
		const trimmed = value.trim();
		if (field === "name" && !trimmed) return setName(bot.name);
		if (field === "name") setNameError(undefined);
		if (trimmed !== bot[field])
			void update({ [field]: trimmed }).catch((error: unknown) => {
				if (!(error instanceof ApiError && error.code === "name_taken")) throw error;
				if (gone) return toast({ text: "Name not changed", detail: error.message, tone: "warning", bot });
				setName(bot.name);
				setNameError(error.message);
			});
	};
	const leaveName = useLeave<HTMLInputElement>((gone) => saveText("name", name, gone));
	const leavePurpose = useLeave<HTMLInputElement>((gone) => saveText("purpose", purpose, gone));
	const leaveStarters = useLeave<HTMLTextAreaElement>(() => {
		const next = starters
			.split("\n")
			.map((line) => line.trim())
			.filter(Boolean)
			.slice(0, 3);
		if (next.join("\n") !== (bot.starters ?? []).join("\n"))
			void update({ starters: next }).then(() => setStarters(next.join("\n")));
	});
	return (
		<Frame bot={bot} page={page} onClose={onClose}>
			{show("about") && (
				<>
					<Field label="Name">
						<Input
							aria-label="Name"
							value={name}
							maxLength={60}
							onChange={(e) => setName(e.target.value)}
							{...leaveName}
						/>
						{nameError && (
							<p className="kb-settings__hint" role="alert">
								{nameError}
							</p>
						)}
					</Field>
					<Field label="What I'm for" hint="One line. Other bots read it to know when to ask this one.">
						<Input
							aria-label="What I'm for"
							value={purpose}
							maxLength={160}
							onChange={(e) => setPurpose(e.target.value)}
							{...leavePurpose}
						/>
					</Field>
					<Field
						label="Example tasks"
						hint="Up to three, one per line. A new chat with this bot offers them to start from."
					>
						<Textarea
							aria-label="Example tasks"
							rows={3}
							value={starters}
							placeholder={"Summarise my unread mail\nWhat is on my calendar today?"}
							onChange={(e) => setStarters(e.target.value)}
							{...leaveStarters}
						/>
					</Field>
				</>
			)}
			{show("instructions") && (
				<Field label="Instructions">
					<Textarea
						aria-label="Instructions"
						rows={6}
						value={instructions}
						onChange={(e) => setInstructions(e.target.value)}
					/>
					<div className="kb-settings__row">
						<Button variant="subtle" size="sm" onClick={() => setHistory(!history)} aria-expanded={history}>
							{history ? "Hide history" : "History"}
						</Button>
						<Button
							variant="primary"
							size="sm"
							disabled={instructions === bot.instructions}
							onClick={() => void update({ instructions }).then(() => settleInstructions(instructions))}
						>
							Save instructions
						</Button>
					</div>
					{history && <InstructionsHistory bot={bot} />}
				</Field>
			)}
			{page === undefined && (
				<Field label="Model">
					<ModelPicker
						thinking
						value={bot.model}
						onChange={(model) => model && void update({ model })}
						forAllBots={(model) =>
							void giveAllBots(store, allBots?.bots ?? [], model).then((count) =>
								toast({
									text: "All bots use this model now",
									detail: `${count} changed, and new bots start with it.`,
									tone: "success",
								}),
							)
						}
					/>
				</Field>
			)}
			{show("knowledge") && (
				<Field label="Knowledge files" hint="Reference documents this bot reads when they are relevant.">
					<KnowledgeFiles bot={bot} />
				</Field>
			)}
			{show("apps") && (
				<Field
					label="Connected apps"
					hint="Every bot uses your connected apps. Switch one off to keep it from this bot. App permissions and approvals still apply."
				>
					<ul className="kb-knowledge__list">
						{connectedApps.map((entry) => (
							<li key={entry.id} className="kb-knowledge__item">
								<AppTile entry={entry} size={24} />
								<span className="kb-knowledge__name">{entry.name}</span>
								<Toggle
									label={`Use ${entry.name}`}
									checked={bot.appIds.includes(entry.id)}
									onCheckedChange={(enabled) =>
										void change((now) => ({ appIds: withItem(now.appIds, entry.id, enabled) }))
									}
								/>
							</li>
						))}
					</ul>
					<Button variant="subtle" size="sm" onClick={() => navigate({ name: "connectors" })}>
						Connect apps
					</Button>
				</Field>
			)}
			{show("tools") && (
				<Field label="Tools" hint="Turn off what this bot should never use. Connected apps have their own permissions.">
					<BotTools
						bot={bot}
						open={page === "tools"}
						onChange={(tool, enabled) =>
							void change((now) => ({ disabledTools: withItem(now.disabledTools ?? [], tool, !enabled) }))
						}
					/>
				</Field>
			)}
			{show("sites") && (
				<Field
					label="Sites"
					hint="The sites it may open and read, on the web and in its browser. A site includes its subdomains. Commands it runs on its computer are not limited by this."
				>
					<BotSites bot={bot} onChange={(next) => change((now) => ({ sites: next(now.sites ?? {}) }))} />
				</Field>
			)}
			{show("caps") && (
				<Field
					label="Usage caps"
					hint="Limits on this bot's model use. When one is reached, work nobody is waiting on stops (see Settings, Usage). Empty is no cap."
				>
					<CapFields
						label={`${bot.name}'s caps`}
						limits={bot.caps}
						onSave={(caps) => update({ caps }).then(() => store.reload("usage-caps"))}
					/>
				</Field>
			)}
			{page === undefined && (
				<>
					<Field
						label="Suggest skills from its work"
						hint="After a stretch of work, it reviews what it did and may propose a skill, or a better version of one of its own, as a card in the chat. Nothing is kept until you save it."
					>
						<Toggle
							label="Suggest skills from its work"
							checked={bot.suggestSkills ?? true}
							onCheckedChange={(suggestSkills) => void update({ suggestSkills })}
						/>
					</Field>
					<Field
						label="Check that tasks are finished"
						hint="When it stops on a task you gave it, a second look compares its answer with what you asked. If something is left undone, it goes on by itself (twice at most), and the chat says why."
					>
						<Toggle
							label="Check that tasks are finished"
							checked={bot.finishCheck ?? true}
							onCheckedChange={(finishCheck) => void update({ finishCheck })}
						/>
					</Field>
					<Field label="Notifications">
						<Select
							label="Notifications"
							value={bot.notify}
							onValueChange={(notify) => void update({ notify: notify as Notify })}
							options={[
								{ value: "finish", label: "When it finishes" },
								{ value: "input", label: "When it needs me" },
								{ value: "never", label: "Never" },
							]}
						/>
					</Field>
					<Field
						label="Automatic preparation"
						hint="It reads its apps on its own, prepares drafts for things that need you, and nudges you when one is worth it."
					>
						<Toggle
							label="Automatic preparation"
							checked={bot.preparation}
							onCheckedChange={(preparation) => void update({ preparation })}
						/>
					</Field>
					<Field label="Show tools used" hint="List the tools behind each reply.">
						<Toggle
							label="Show tools used"
							checked={bot.showTools}
							onCheckedChange={(showTools) => void update({ showTools })}
						/>
					</Field>
				</>
			)}
			{show("computer") && (
				<>
					<Field
						label="Computer access"
						hint="With it, the bot can do in its browser or shell what a connector's Blocked rules stop; turn it off to make those rules hold."
					>
						<Toggle
							label="Computer access"
							checked={bot.computerAccess}
							onCheckedChange={(computerAccess) => void update({ computerAccess })}
						/>
					</Field>
					{bot.computerAccess && (
						<Field
							label="Its own computer"
							hint={
								computerError ??
								"A separate cloud computer only this bot uses, instead of its own user on your shared one. It starts empty, and its running time is billed like another computer."
							}
						>
							<Toggle
								label="Its own computer"
								checked={bot.privateComputer ?? false}
								onCheckedChange={(privateComputer) =>
									void update({ privateComputer }).then(
										() => setComputerError(undefined),
										(error: unknown) =>
											setComputerError(error instanceof Error ? error.message : "Could not change the computer."),
									)
								}
							/>
						</Field>
					)}
				</>
			)}
			{show("team") && (
				<Field label="Manages" hint="Bots this one may change (a Chief of Staff).">
					<ManagedBots bot={bot} />
				</Field>
			)}
			{page === undefined && (
				<Field label="Memory">
					<Button variant="subtle" size="sm" onClick={() => navigate({ name: "bot", botId: bot.id, pane: "memory" })}>
						Open memory
					</Button>
				</Field>
			)}
			{show("share") && (
				<Field label="Share">
					<ExportBot bot={bot} />
				</Field>
			)}
		</Frame>
	);
}

function Frame({
	bot,
	page,
	onClose,
	children,
}: {
	bot: Bot;
	page: SettingsPage | undefined;
	onClose: (() => void) | undefined;
	children: ReactNode;
}) {
	if (page !== undefined) return <div className="kb-settings kb-settings--page">{children}</div>;
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose?.()}
			title={`${bot.name} settings`}
			width={560}
			className="kb-bot-settings"
		>
			<div className="kb-dialog__body kb-settings">{children}</div>
		</Dialog>
	);
}

function BotTools({
	bot,
	open,
	onChange,
}: {
	bot: Bot;
	open?: boolean;
	onChange: (tool: string, enabled: boolean) => void;
}) {
	const { data } = useResource(`bot-tools:${bot.id}:${bot.computerAccess}`, (api) =>
		api.listBotTools({ botId: bot.id }),
	);
	const tools = data?.tools ?? [];
	const off = new Set(bot.disabledTools ?? []);
	const count = tools.filter((tool) => off.has(tool.name)).length;
	if (tools.length === 0) return null;
	return (
		<details className="kb-tool-list kb-bot-tools" data-ref="bot-tools" open={open}>
			<summary>
				{tools.length} tools{count > 0 ? ` · ${count} off` : ""}
			</summary>
			<ul className="kb-knowledge__list">
				{tools.map((tool) => (
					<li key={tool.name} className="kb-knowledge__item kb-bot-tools__item">
						<span className="kb-tool-list__main">
							<span className="kb-tool-list__name">{tool.name}</span>
							{tool.description && <span className="kb-tool-list__detail">{tool.description}</span>}
						</span>
						<Toggle
							label={`Use ${tool.name}`}
							checked={!off.has(tool.name)}
							onCheckedChange={(enabled) => onChange(tool.name, enabled)}
						/>
					</li>
				))}
			</ul>
		</details>
	);
}

function BotSites({ bot, onChange }: { bot: Bot; onChange: (change: (now: SiteRules) => SiteRules) => Promise<void> }) {
	const sites = bot.sites ?? {};
	return (
		<div className="kb-sites" data-ref="bot-sites">
			<Select
				label="Sites it may open"
				dataRef="bot-sites-mode"
				value={sites.only ? "only" : "any"}
				onValueChange={(mode) =>
					void onChange((now) => ({
						...(mode === "only" ? { only: now.only ?? [] } : {}),
						...(now.never?.length ? { never: now.never } : {}),
					}))
				}
				options={[
					{ value: "any", label: "Any site" },
					{ value: "only", label: "Only the sites I list" },
				]}
			/>
			{sites.only && (
				<SiteList
					title="Only these"
					empty="None yet: it cannot open any site until you add one."
					sites={sites.only}
					onChange={(change) => onChange((now) => (now.only ? { ...now, only: change(now.only) } : now))}
				/>
			)}
			<SiteList
				title="Never these"
				empty="None."
				sites={sites.never ?? []}
				onChange={(change) => onChange((now) => ({ ...now, never: change(now.never ?? []) }))}
			/>
		</div>
	);
}

function SiteList({
	title,
	empty,
	sites,
	onChange,
}: {
	title: string;
	empty: string;
	sites: readonly string[];
	onChange: (change: (now: string[]) => string[]) => Promise<void>;
}) {
	const [draft, setDraft] = useState("");
	const [problem, setProblem] = useState<string>();
	const save = (site: string, on: boolean, typed = "") =>
		void onChange((now) => withItem(now, site, on)).catch(() => {
			setDraft((draft) => draft || typed);
			setProblem("That did not save. Try again.");
		});
	const add = () => {
		const site = siteName(draft);
		if (!site) return setProblem("Write a site like trainline.com, or paste its address.");
		setProblem(undefined);
		setDraft("");
		if (sites.includes(site)) return;
		if (sites.length >= SITE_RULES_MAX) return setProblem(`A list holds up to ${SITE_RULES_MAX} sites.`);
		save(site, true, draft);
	};
	return (
		<div className="kb-sites__list">
			<span className="kb-sites__title">{title}</span>
			{sites.length > 0 ? (
				<ul className="kb-sites__chips" aria-label={title}>
					{sites.map((site) => (
						<li key={site} className="kb-chip">
							<span className="kb-chip__label">{site}</span>
							<button
								type="button"
								className="kb-chip__remove"
								aria-label={`Remove ${site} from ${title.toLowerCase()}`}
								onClick={() => save(site, false)}
							>
								<X size={12} />
							</button>
						</li>
					))}
				</ul>
			) : (
				<span className="kb-settings__hint">{empty}</span>
			)}
			<form
				className="kb-sites__add"
				onSubmit={(event) => {
					event.preventDefault();
					add();
				}}
			>
				<Input
					aria-label={`Add to ${title.toLowerCase()}`}
					placeholder="example.com"
					value={draft}
					onChange={(event) => {
						setDraft(event.target.value);
						setProblem(undefined);
					}}
				/>
				<Button size="sm" type="submit" disabled={!draft.trim()}>
					Add
				</Button>
			</form>
			{problem && (
				<span className="kb-sites__problem" role="alert">
					{problem}
				</span>
			)}
		</div>
	);
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
	return (
		<section className="kb-settings__field">
			<div className="kb-settings__label">{label}</div>
			{hint && <p className="kb-settings__hint">{hint}</p>}
			{children}
		</section>
	);
}
