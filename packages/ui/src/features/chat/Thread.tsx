import type { ThreadSocket, ThreadTarget } from "../../client/socket.ts";
import { confirmSpend } from "../../client/spend.ts";
import { type ChatDraft, deskKey, type WaitingRow } from "../../client/drafts.ts";
import { type Gap, holds, pageBefore, type ShownChat } from "../../client/older-messages.ts";
import {
	answerInTime,
	BOTS,
	INBOX,
	useBots,
	usePending,
	useResource,
	useSetupStep,
	useStore,
	useUploading,
} from "../../client/store.ts";
import { wasTooLate } from "../../client/unsent.ts";
import { bytesToBase64, uploadPicked } from "../../client/upload.ts";
import { getPrefs, usePref } from "../../framework/prefs.ts";
import { navigate, setViewParam, useViewParam } from "../../framework/routes.ts";
import { heardIn, useVoicePrefs } from "../../framework/voice-prefs.ts";
import { BotAvatar, EMOJI_REACTIONS, threadState } from "../../primitives/avatar/BotAvatar.tsx";
import type { AvatarState } from "../../framework/avatar/sequencer.ts";
import { Button } from "../../primitives/Button.tsx";
import {
	ArrowDown,
	AtSign,
	BookOpen,
	CalendarClock,
	Pause,
	Plug,
	RotateCcw,
	Sparkles,
	Users,
} from "../../primitives/icons/index.ts";
import { giveAllBots } from "../../shared/models/all-bots-model.ts";
import { ModelPicker, useModels } from "../../shared/models/ModelPicker.tsx";
import { PageStage } from "../../shared/pages/PageStage.tsx";
import { AnswerSend } from "../../shared/rich/AnswerCard.tsx";
import { blankBot, firstTasks } from "./BotIntro.tsx";
import { ChatNotice, useChatNotice } from "./ChatNotice.tsx";
import { BUILT_IN_COMMANDS, commandWords } from "./commands.ts";
import { Composer, type Draft, type Suggestion } from "./Composer.tsx";
import type { ChatActions, MessageFacts } from "./Message.tsx";
import { lastSeen, stillWaiting } from "./waiting.ts";
import { usePinAction, usePins } from "./PinnedMenu.tsx";
import { Transcript } from "./Transcript.tsx";
import { LiveCallBar } from "./voice/LiveCallBar.tsx";
import { sayAloud } from "./voice/say.ts";
import { VoiceCallBar } from "./voice/VoiceCallBar.tsx";
import {
	ApiError,
	type Bot,
	type ConversationView,
	type Entry,
	MAX_MESSAGE_CHARS,
	previewLine,
} from "@heygofer/protocol";
import { type ReactNode, useMemo, useRef, useState } from "react";
import { useLatest, usePromise, useSteady } from "../../framework/hooks.ts";
import { delay } from "../../framework/time.ts";

export function Thread({
	target,
	view,
	name,
	botId,
	below,
	tail,
	cover,
	onType,
	onReact,
	routineId,
	busy,
	intro,
	placeholder,
	extraActions,
	onOlder,
	onSeek,
	shows,
	facts,
}: {
	target: ThreadTarget;
	view: ShownChat | undefined;
	name: string;
	botId?: string;
	below?: ReactNode;
	tail?: ReactNode;
	cover?: ReactNode;
	onType?: () => void;
	onReact?: (state: AvatarState) => void;
	routineId?: string;
	busy?: boolean;
	intro?: ReactNode;
	placeholder?: string;
	extraActions?: Partial<ChatActions>;
	onOlder?: (gap: Gap) => Promise<() => void>;
	onSeek?: (entryId: string) => Promise<boolean>;
	shows?: (entries: readonly Entry[]) => Entry[];
	facts?: MessageFacts;
}) {
	const store = useStore();
	const { notice, offline, notify, dismiss } = useChatNotice();
	const prepared = useMemo<ChatActions["prepared"]>(
		() => ({
			load: (id) => store.api.getPrepared({ id }),
			control: async (id, action, minutes) => {
				const work = await store.api.controlPrepared({ id, action, ...(minutes !== undefined ? { minutes } : {}) });
				store.reload(INBOX);
				return work;
			},
		}),
		[store],
	);
	const dictate = useMemo(
		() => async (clip: Uint8Array) =>
			(
				await store.api.transcribeVoice({
					audio: bytesToBase64(clip),
					mime: "audio/wav",
					...heardIn(botId),
				})
			).text,
		[store, botId],
	);
	const { data } = useBots();
	const bots = useMemo(() => new Map((data?.bots ?? []).map((b) => [b.id, b])), [data]);
	const self = botId ? bots.get(botId) : undefined;
	const mentions = useMentions(botId);
	const { data: skillList } = useResource(`skills:${botId ?? "all"}`, (api) => api.listSkills({ botId }));
	const skills = useMemo<Suggestion[]>(
		() => [
			...(botId && "botId" in target
				? BUILT_IN_COMMANDS.map((command) => ({
						id: `command-${command.name}`,
						label: command.name,
						detail: command.detail,
						kind: "Command",
						icon: command.name === "setup" ? <RotateCcw size={14} /> : <BookOpen size={14} />,
						insert: `/${command.name}`,
					}))
				: []),
			...(skillList?.skills ?? []).map((s) => ({
				id: s.id,
				label: s.name,
				detail: s.description,
				kind: "Skill",
				icon: <Sparkles size={14} />,
				insert: `/${s.name}`,
			})),
		],
		[skillList, botId, target],
	);
	const chatKey = deskKey(target, routineId);
	const [context, setContext] = useState<{ caret?: number; nonce: number }>();
	const write = (change: Partial<ChatDraft>) => {
		store.desks.draft(chatKey, () => change);
		setContext((was) => ({ nonce: next(was), ...(change.text === undefined ? {} : { caret: change.text.length }) }));
	};
	const setupNext = useSetupStep(chatKey);
	const setSetupNext = (setup: boolean) => store.desks.draft(chatKey, () => ({ setup }));
	const entry = useViewParam("entry");
	const loaded = onSeek ? view : cover ? undefined : store.socket.view(target);
	const sought = entry && botId && loaded?.hasEarlier && !holds(loaded.entries, entry) ? entry : undefined;
	const seek =
		onSeek ??
		(async (entryId: string) => {
			const page = await store.api.getHistory({ botId: botId!, around: entryId, limit: 50 });
			const found = holds(page.entries, entryId);
			if (found) store.socket.keepFound(target, page);
			return found;
		});
	const finding = usePromise(
		async (signal) => {
			const found = await seek(sought!).catch(() => undefined);
			if (found || signal.aborted) return;
			setViewParam("entry", null, { replace: true });
			notify({
				text: found === false ? "That message is no longer in this chat" : "That message did not load",
				...(found === false ? {} : { detail: "Open it again." }),
				tone: "error",
			});
		},
		sought ? [sought] : null,
	);
	const showOlder =
		onOlder ??
		(async ({ page: before }: Gap) => {
			const page = await pageBefore((from) => store.api.getHistory({ botId: botId!, before: from }), before, shows);
			return () => store.socket.keepPage(target, before, page);
		});
	const pinIds = new Set(usePins(botId && "botId" in target ? botId : undefined).map((pin) => pin.entryId));
	const pin = usePinAction(botId && "botId" in target ? botId : undefined);
	const openPage = useViewParam("page");
	const pageOpenedAt = usePromise(async () => Date.now(), [openPage]).data ?? 0;
	const transcript = useRef<HTMLDivElement>(null);
	const [composerBody, setComposerBody] = useState(0);
	const [calling, setCalling] = useState(false);
	const liveCalls = useVoicePrefs(botId).call === "live";
	const [turnsThisCall, setTurnsThisCall] = useState(false);
	if (!calling && turnsThisCall) setTurnsThisCall(false);
	const [atBottom, setAtBottom] = useState(true);
	const jumpToLatest = () =>
		transcript.current?.scrollTo({
			top: transcript.current.scrollHeight,
			behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
		});
	const refreshBots = () => store.reload(BOTS);
	const pausedBot = botId && bots.get(botId)?.paused ? bots.get(botId) : undefined;
	const resume = async (bot: Bot) => {
		await store.api.resumeBot({ botId: bot.id });
		refreshBots();
	};

	const actions: ChatActions = {
		answer: (entryId, value) => {
			void store.socket.answer(target, entryId, value);
			onReact?.("approving");
		},
		connectApp: (appId) => navigate({ name: "connectors", appId }),
		answerApproval: async (approval, decision) => {
			let passkey: unknown;
			if (approval.action.spend && decision !== "deny") {
				passkey = await confirmSpend(approval);
				if (passkey === undefined)
					return notify({
						text: "Purchase not approved",
						detail: "The passkey check did not finish.",
						tone: "warning",
					});
			}
			const result = await store.api.answerApproval({
				id: approval.id,
				decision,
				...(passkey === undefined ? {} : { passkey }),
			});
			store.reload(INBOX);
			refreshBots();
			if (result.result === "expired")
				notify({ text: "That approval expired", detail: "Ask the bot to try again.", tone: "warning", bot: self });
			else if (result.result === "changed")
				notify({ text: "The action changed", detail: "This approval no longer applies.", tone: "warning", bot: self });
			else if (result.result === "full")
				notify({
					text: "Your Always allow list is full",
					detail: "It holds 200 rules. Remove some in Settings, Approvals, or choose Allow for just this once.",
					tone: "warning",
				});
			else if (decision !== "deny") onReact?.("approving");
		},
		openApprovalSettings: () => navigate({ name: "settings", section: "approvals" }),
		takeControl: (entryId) =>
			botId && navigate(`/bots/${encodeURIComponent(botId)}/computer?control=1&handoff=${encodeURIComponent(entryId)}`),
		openComputer: () => botId && navigate(`/bots/${encodeURIComponent(botId)}/computer`),
		prepared,
		undoSettings: (entryId) => botId && void store.api.undoSettingsChange({ botId, entryId }).then(refreshBots),
		saveSkillDraft: (entryId, draft) =>
			botId &&
			void store.api.saveSkillDraft({ botId, entryId, ...draft }).then(() => {
				notify({ text: `Saved the skill "${draft.name}"`, tone: "success", bot: self, mood: "proud" });
				onReact?.("proud");
			}),
		discardSkillDraft: (entryId) => botId && void store.api.discardSkillDraft({ botId, entryId }),
		answerSecret: async (entryId, answer) => {
			if (botId) await answerInTime(store.api.answerSecretRequest({ botId, entryId, ...answer }), () => undefined);
		},
		runSetup: (skill) => void store.socket.submit(target, `/${skill}`),
		testSkillDraft: (draft) => void store.socket.submit(target, `Run these steps once, as a test:\n\n${draft.content}`),
		addDraftToRoutine: (draft) =>
			botId && navigate(`/bots/${encodeURIComponent(botId)}/routines/new?skill=${encodeURIComponent(draft.name)}`),
		appAction: async (entryId, action) => {
			if (!botId) throw new Error("This panel is not in a bot's chat.");
			const answer = await store.api.appAction({ botId, entryId, action });
			if (answer.approval)
				notify({
					text: "Approve it in the chat",
					detail: "The panel asked to run a tool.",
					bot: self,
					mood: "waiting",
				});
		},
		panelUrl: async (entryId) => {
			if (!botId) throw new Error("This panel is not in a bot's chat.");
			return store.api.getPanelUrl({ botId, entryId });
		},
		react: (entryId, emoji) => {
			const felt = EMOJI_REACTIONS[emoji];
			if (felt) onReact?.(felt);
			if ("botId" in target)
				void store.api
					.react({ botId: target.botId, entryId, emoji })
					.then(({ reactions }) => store.socket.keepReactions(target, entryId, reactions));
			else void store.api.reactInGroup({ groupId: target.groupId, entryId, emoji });
		},
		reply: (entry) => write({ replyTo: { id: entry.id, text: previewLine(entry.text, 300) } }),
		quote: (text, id) => write({ quote: { id, text: text.slice(0, 500) } }),
		draft: (text) => write({ text }),
		...("botId" in target && !routineId
			? {
					setup: (text?: string) => {
						if (text === undefined) return write({ setup: true });
						setSetupNext(false);
						if (botId && "botId" in target) text = commandWords(text) ?? text;
						void shownUntilSent(text, store.socket.submit(target, text, { setup: true }));
					},
				}
			: {}),
		readAloud: (entry) =>
			void sayAloud(store.api, entry.id, entry.text, entry.botId ?? botId).then(
				(read) => read || notify({ text: "Nothing in it to read aloud" }),
				(error: unknown) =>
					notify({
						text: "Couldn’t read it aloud",
						detail: error instanceof Error ? error.message : undefined,
						tone: "warning",
					}),
			),
		showReplied: (entryId) => {
			const row = transcript.current?.querySelector(`[data-entry="${CSS.escape(entryId)}"]`);
			if (row) row.scrollIntoView({ block: "center" });
			else setViewParam("entry", entryId, { replace: true });
		},
		...("botId" in target ? { retry: (entryId: string) => store.socket.retry(target, entryId) } : {}),
		...(pin
			? {
					pin: (message, pinned) => {
						void pin(message, pinned).then(() => notify({ text: pinned ? "Pinned" : "Unpinned", tone: "success" }));
					},
				}
			: {}),
		...extraActions,
	};

	const shownUntilSent = async (text: string, { id, delivered }: ReturnType<ThreadSocket["submit"]>) => {
		if (text)
			store.desks.pending(chatKey, (rows) => [...rows, { id, text, at: Date.now(), ...lastSeen(latest.current) }]);
		try {
			await delivered;
			store.desks.pending(chatKey, (rows) => rows.map((row) => (row.id === id ? { ...row, stored: true } : row)));
		} catch (error) {
			store.desks.pending(chatKey, (rows) => rows.filter((row) => row.id !== id));
			if (store.desks.refused(id, error) === "not sent") throw error;
		}
	};

	const send = async (text: string, draft: Draft) => {
		const typed = { text, ...draft };
		if (botId && "botId" in target) text = commandWords(text) ?? text;
		if (text.length > MAX_MESSAGE_CHARS)
			throw new ApiError(
				400,
				"too_long",
				`A message can be ${MAX_MESSAGE_CHARS.toLocaleString("en")} characters at most. Shorten it, or attach it as a file.`,
			);
		const upload = () =>
			Promise.all(
				draft.files.map(async (file) => (await uploadPicked(store.api, file, { kind: "attachment", botId })).id),
			);
		const setup = store.desks.read(chatKey).draft.setup === true && text !== "";
		if (setup) setSetupNext(false);
		try {
			const attachments =
				draft.files.length > 0
					? await store.desks.whileUploading(
							chatKey,
							draft.files.map((file) => file.name),
							upload,
						)
					: undefined;
			const submitted = store.socket.submit(
				target,
				text,
				{
					attachments,
					replyTo: draft.replyTo?.id,
					quote: draft.quote?.text,
					...(draft.quote?.id ? { quoteOf: draft.quote.id } : {}),
					...(routineId ? { routineId } : {}),
					...(setup ? { setup: true } : {}),
				},
				{
					...(draft.files.length > 0 ? { files: draft.files.map((file) => file.name) } : {}),
					...(draft.replyTo ? { replyTo: draft.replyTo } : {}),
				},
			);
			store.desks.sent(submitted.id, chatKey, { ...typed, ...(setup ? { setup } : {}) });
			await shownUntilSent(text, submitted);
		} catch (error) {
			if (setup) setSetupNext(true);
			throw error;
		}
	};

	const answer = useSteady({ send: (text: string) => send(text, { files: [] }) });
	const streamReplies = usePref("streamReplies");
	const modelInComposer = usePref("modelInComposer");
	const chatBot = botId ? bots.get(botId) : undefined;
	const callBot = "botId" in target && !routineId && !openPage && pausedBot === undefined ? chatBot : undefined;
	const composerModel =
		modelInComposer && chatBot ? (
			<ModelPicker
				thinking
				value={chatBot.model}
				dataRef="composer-model"
				forAllBots={(model) =>
					void giveAllBots(store, data?.bots ?? [], model).then((count) =>
						notify({ text: "All bots use this model now", detail: `${count} changed.`, tone: "success" }),
					)
				}
				onChange={(model) => {
					if (!model) return;
					void store.api
						.updateBot({ botId: chatBot.id, model })
						.then(refreshBots)
						.catch(() =>
							notify({ text: "The model did not change", detail: "Try again.", tone: "error", bot: chatBot }),
						);
				}}
			/>
		) : undefined;
	const latest = useLatest(view?.entries);
	const pending = usePending(chatKey) ?? [];
	const uploading = useUploading(chatKey);
	const settle = (rows: readonly WaitingRow[]) => stillWaiting(view!.entries, busy ?? view!.running, rows);
	const unconfirmed = view ? settle(pending) : pending.filter((row) => !row.stored);
	usePromise(
		async () => store.desks.pending(chatKey, settle),
		view && unconfirmed !== pending ? [pending, view] : null,
	);
	const told = store.socket.view(target)?.entries ?? view?.entries ?? [];
	usePromise(async () => store.desks.hear(told), store.desks.hears(told) ? [told] : null);
	const shown: ShownChat | undefined =
		unconfirmed.length > 0
			? {
					running: false,
					hasEarlier: false,
					...view,
					entries: [
						...(view?.entries ?? []),
						...unconfirmed.map((row) => ({
							kind: "message" as const,
							id: `pending:${row.id}`,
							role: "user" as const,
							text: row.text,
							createdAt: row.at,
						})),
					],
				}
			: view;
	return (
		<>
			{cover}
			<div inert={cover !== undefined} style={{ display: "contents" }}>
				{openPage ? (
					<PageStage pageId={openPage} onClose={() => setViewParam("page", null)} />
				) : (
					<AnswerSend.Provider value={answer.send}>
						<Transcript
							view={streamReplies || !shown ? shown : withoutStreaming(shown)}
							bots={bots}
							botId={botId}
							botName={name}
							actions={actions}
							facts={{ ...facts, pinned: (entryId) => pinIds.has(entryId) }}
							focus={entry}
							onOlder={showOlder}
							finding={finding.loading}
							tail={
								tail ?? (
									<Working
										view={view}
										bot={botId ? bots.get(botId) : undefined}
										onStop={() => store.socket.stop(target)}
									/>
								)
							}
							scrollerRef={transcript}
							onAtBottom={setAtBottom}
							intro={intro}
							composerBody={calling && callBot ? 0 : composerBody}
						/>
					</AnswerSend.Provider>
				)}
				{below}
				{calling && callBot && liveCalls && !turnsThisCall ? (
					<LiveCallBar bot={callBot} onEnd={() => setCalling(false)} onTakeTurns={() => setTurnsThisCall(true)} />
				) : calling && callBot ? (
					<VoiceCallBar bot={callBot} onSend={(words) => send(words, { files: [] })} onEnd={() => setCalling(false)} />
				) : (
					<Composer
						onHeight={setComposerBody}
						placeholder={
							setupNext && chatBot
								? `Tell ${chatBot.name} what you'd like help with`
								: (placeholder ?? `Message ${name}`)
						}
						running={view?.running ?? false}
						draftKey={chatKey}
						onSend={(text, draft) =>
							void send(text, draft).catch((error: unknown) => {
								if (!wasTooLate(error)) store.desks.putBack(chatKey, { text, ...draft });
								throw error instanceof ApiError && error.code !== "not_found"
									? new ApiError(
											error.status,
											error.code,
											`${error.message} Your message is back in the box in ${routineId ? `${name}'s routine` : name}.`,
										)
									: error;
							})
						}
						onStop={() => store.socket.stop(target)}
						blocked={pausedBot !== undefined}
						model={composerModel}
						mentions={mentions}
						skills={skills}
						context={context}
						onTeach={botId ? () => navigate(`/bots/${encodeURIComponent(botId)}/computer?teach=1`) : undefined}
						suggestions={
							"botId" in target &&
							botId &&
							!routineId &&
							view &&
							view.entries.length === 0 &&
							bots.get(botId) &&
							!blankBot(bots.get(botId)!)
								? firstTasks(bots.get(botId)!)
								: undefined
						}
						onType={onType}
						dictate={dictate}
						onCall={callBot ? () => setCalling(true) : undefined}
						color={chatBot?.avatar.color}
						above={
							offline || notice || uploading.length > 0 ? (
								<ChatNotice uploading={uploading} notice={notice} offline={offline} onDismiss={dismiss} />
							) : pausedBot ? (
								<PausedBar bot={pausedBot} onResume={() => void resume(pausedBot)} />
							) : openPage ? (
								<PageActivity view={view} since={pageOpenedAt} bot={botId ? bots.get(botId) : undefined} />
							) : atBottom ? undefined : (
								<button
									type="button"
									className="kb-jump"
									aria-label="Jump to latest"
									data-ref="jump-to-latest"
									onClick={jumpToLatest}
								>
									<ArrowDown size={18} strokeWidth={2} />
								</button>
							)
						}
					/>
				)}
			</div>
		</>
	);
}

function PausedBar({ bot, onResume }: { bot: Bot; onResume: () => void }) {
	return (
		<div className="kb-page-activity kb-page-activity--status" role="status" data-ref="paused-bar">
			<Pause size={16} />
			<span className="kb-page-activity__text" style={{ flex: 1 }}>
				{bot.name} is paused. Nothing new starts until you resume it.
			</span>
			<Button size="sm" variant="primary" onClick={onResume}>
				Resume
			</Button>
		</div>
	);
}

function withoutStreaming(view: ConversationView): ConversationView {
	return { ...view, entries: view.entries.filter((entry) => !(entry.kind === "message" && entry.streaming)) };
}

function PageActivity({ view, since, bot }: { view: ConversationView | undefined; since: number; bot?: Bot }) {
	const latest = view?.entries.findLast(
		(entry) => entry.kind === "message" && entry.role === "assistant" && (entry.streaming || entry.createdAt >= since),
	);
	const text = latest?.kind === "message" ? previewLine(latest.text, 500) : "";
	if (!view?.running && !text) return null;
	return (
		<button
			type="button"
			className="kb-page-activity"
			aria-live="polite"
			title="Show in chat"
			data-ref="page-activity"
			onClick={() => setViewParam("page", null)}
		>
			{bot && (
				<span className="kb-page-activity__avatar" data-avatar-box="">
					<BotAvatar bot={bot} state={threadState(view)} size={20} />
				</span>
			)}
			<span className={`kb-page-activity__text${!text ? " kb-shimmer" : ""}`}>
				{text || `${bot?.name ?? "The bot"} is working on it`}
			</span>
		</button>
	);
}

const next = (was: { nonce: number } | undefined) => (was?.nonce ?? 0) + 1;

const THINKING = ["Thinking it through", "Mulling it over", "Putting it together"];
const pickThinking = () => THINKING[Math.floor(Math.random() * THINKING.length)]!;

function useHeldText(text: string, live: boolean, hold = 1200): string {
	const [shown, setShown] = useState(text);
	const [since, setSince] = useState(() => performance.now());
	if (!live && shown !== text) setShown(text);
	usePromise(
		(signal) =>
			delay(Math.max(0, since + hold - performance.now()), signal).then(() => {
				setSince(performance.now());
				setShown(text);
			}),
		text === shown ? null : [text, shown, hold, since],
	);
	return shown;
}

export const SLOW_START_MS = 20_000;

function useSlowStart(view: ConversationView | undefined): boolean {
	const running = view?.running ?? false;
	const [run, setRun] = useState<{ seen: number }>();
	let current = run;
	if (!running && run) {
		current = undefined;
		setRun(undefined);
	} else if (running && !run) {
		current = { seen: view?.entries.length ?? 0 };
		setRun(current);
	}
	const answered =
		Boolean(view?.activity) ||
		(view?.entries ?? [])
			.slice(current?.seen ?? 0)
			.some((entry) => !(entry.kind === "message" && entry.role === "user"));
	const waited = usePromise(
		(signal) => delay(SLOW_START_MS, signal).then(() => true),
		running && !answered && current ? [current] : null,
	);
	return running && !answered && !waited.loading && waited.data === true;
}

function Working({ view, bot, onStop }: { view: ConversationView | undefined; bot?: Bot; onStop?: () => void }) {
	const last = view?.entries.at(-1);
	const running = view?.running ?? false;
	const slow = useSlowStart(view);
	const models = useModels();
	const model = bot?.model
		? (models.find((option) => option.provider === bot.model!.provider && option.modelId === bot.model!.modelId)
				?.name ?? bot.model.modelId)
		: "The model";
	const drawn = usePromise(async () => pickThinking(), running ? null : [running]).data;
	const [first] = useState(pickThinking);
	const thinking = drawn ?? first;
	const [named, setNamed] = useState<string>();
	const naming = running ? (view?.activity ?? named) : undefined;
	if (naming !== named) setNamed(naming);
	const label = useHeldText(naming ?? thinking, running);
	if (!view?.running || (last?.kind === "message" && last.streaming && getPrefs().streamReplies)) return null;
	if (last?.kind === "routine-run" && last.status === "running" && last.label === label) return null;
	const state = threadState(view);
	return (
		<>
			<div className="kb-activity-mark" role="status" data-ref="working">
				{bot && (
					<span className="kb-activity-mark__avatar" data-avatar-box="">
						<BotAvatar bot={bot} state={state === "thinking" || state === undefined ? "working" : state} size={28} />
					</span>
				)}
				<span className="kb-activity-mark__label kb-shimmer">{label}</span>
			</div>
			{slow && (
				<div className="kb-slow-start" role="status" data-ref="slow-start">
					<span>{model} hasn't started answering. It may be busy.</span>
					<span className="kb-slow-start__actions">
						{onStop && (
							<Button size="sm" variant="secondary" onClick={onStop}>
								Stop
							</Button>
						)}
						{bot && (
							<Button
								size="sm"
								variant="secondary"
								onClick={() => navigate(`/bots/${encodeURIComponent(bot.id)}/settings`)}
							>
								Change model
							</Button>
						)}
					</span>
				</div>
			)}
		</>
	);
}

function useMentions(currentBot: string | undefined): Suggestion[] {
	const { data } = useBots();
	const { data: routines } = useResource("routines:all", (api) => api.listRoutines({}));
	const { data: catalog } = useResource("catalog", (api) => api.listCatalog({}));
	return useMemo(() => {
		const list: Suggestion[] = [];
		for (const bot of data?.bots ?? [])
			if (bot.id !== currentBot && !bot.archived)
				list.push({
					id: `bot:${bot.id}`,
					label: bot.name,
					detail: bot.purpose,
					kind: "Bot",
					icon: <BotAvatar bot={bot} size={16} />,
					insert: `@${bot.name}`,
				});
		for (const group of data?.groups ?? [])
			list.push({
				id: `group:${group.id}`,
				label: group.name,
				detail: `${group.memberIds.length} bots`,
				kind: "Group",
				icon: <Users size={14} />,
				insert: `@${group.name}`,
			});
		for (const routine of routines?.routines ?? [])
			if (routine.botId === currentBot)
				list.push({
					id: `routine:${routine.id}`,
					label: routine.name,
					detail: routine.active ? "on" : "paused",
					kind: "Routine",
					icon: <CalendarClock size={14} />,
					insert: `@${routine.name}`,
				});
		for (const app of catalog?.entries ?? [])
			if (app.connection)
				list.push({
					id: `app:${app.id}`,
					label: app.name,
					detail: app.connection.status === "connected" ? "connected" : "needs auth",
					kind: "App",
					icon: <Plug size={14} />,
					insert: `@${app.name}`,
				});
		if (list.length === 0)
			list.push({ id: "none", label: "everyone", kind: "Everyone", icon: <AtSign size={14} />, insert: "@everyone" });
		return list;
	}, [data, routines, catalog, currentBot]);
}
