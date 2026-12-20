import type { AvatarShape, Bot, ComputerState } from "@heygofer/protocol";
import {
	Crosshair,
	Eye,
	FolderOpen,
	ListChecks,
	LogIn,
	Maximize2,
	Minimize2,
	SquareTerminal,
} from "../../primitives/icons/index.ts";
import { type ReactNode, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Alert } from "../../primitives/Feedback.tsx";
import { BotAvatarView } from "../../primitives/avatar/BotAvatarView.tsx";
import { useResolvedTheme } from "../../framework/theme.ts";
import { colors } from "../../framework/tokens/tokens.ts";
import { navigate, useViewParam } from "../../framework/routes.ts";
import { type ScreenStep, screenStepKey } from "../../client/cursor.ts";
import { computerKey, INBOX, useLive, useResource, useStore } from "../../client/store.ts";
import { type ControlMode, openTakeover, useControlMode } from "./agent-control.ts";
import { AgentLayer } from "./AgentLayer.tsx";
import { BotCursor } from "./BotCursor.tsx";
import { FilesDock } from "./FilesDock.tsx";
import { Maintenance } from "./Maintenance.tsx";
import { PointLayer } from "./PointNote.tsx";
import { ProtectedInput } from "./ProtectedInput.tsx";
import { SavedStepsDock } from "./SavedStepsDock.tsx";
import { type ScreenFailure, type ScreenState, ScreenViewer, useScreenLoad } from "./ScreenViewer.tsx";
import { RecordingBar, TeachBanner, useElapsed } from "./TeachBar.tsx";
import { type Recording, recordingOf, setControl, stopRecording } from "./teach.ts";
import { TerminalDock } from "./TerminalDock.tsx";
import { usePromise, useFollowBox, useLayoutMeasure, useEventListener, pageWindow } from "../../framework/hooks.ts";
import { delay, formatStamp } from "../../framework/time.ts";

export type Stage =
	| { kind: "asleep" }
	| { kind: "starting"; label: string }
	| { kind: "unreachable"; title: string; outOfTime?: boolean }
	| { kind: "live" };

const JOB_LABELS: Record<NonNullable<ComputerState["job"]>["action"], string> = {
	stop: "Stopping",
	update: "Updating",
	recover: "Recovering",
	reset: "Resetting",
};

const FAILED_JOBS: Record<NonNullable<ComputerState["failed"]>["action"], string> = {
	stop: "Stopping the computer did not finish",
	update: "The update did not finish",
	recover: "The computer was not recovered",
	reset: "The reset did not finish",
	sleep: "The computer could not be saved",
};

function whatIsLeft({ failed, status, lastSavedAt }: ComputerState): string {
	if (failed?.action === "sleep") {
		if (!failed.emptied)
			return "It stays awake and tries again for an hour. After that it goes to sleep, and anything changed since its last save is lost.";
		return lastSavedAt
			? `It went to sleep, and what changed after its last save (${formatStamp(lastSavedAt)}) is lost.`
			: "It went to sleep without ever being saved, so its files are lost.";
	}
	if (!failed?.emptied)
		return status === "awake"
			? "The computer is still running with its files. You can try again."
			: "Nothing on the computer was changed. Its files are still there, and you can try again.";
	return lastSavedAt
		? `Your files are kept as they were at the last save (${formatStamp(lastSavedAt)}). The computer gets them back when it next starts.`
		: "The computer had no save yet, so it starts empty next time.";
}

function FailedJob({ computer }: { computer: ComputerState }) {
	if (!computer.failed) return null;
	return (
		<Alert tone="danger" title={FAILED_JOBS[computer.failed.action]}>
			{whatIsLeft(computer)}
		</Alert>
	);
}

export function failureTitle(failure: ScreenFailure | undefined): string {
	switch (failure?.reason) {
		case "spending_limit":
			return "No computer time left";
		case "maintenance":
			return "Computer is under maintenance";
		case "expired":
			return "Screen access expired";
		default:
			return "Can't reach the screen";
	}
}

export function previewStage(
	computer: ComputerState | undefined,
	requested: boolean,
	screen: Omit<ScreenState, "retry">,
	stateFailed = false,
): Stage {
	if (!computer && stateFailed) return { kind: "unreachable", title: "Can't reach the screen" };
	if (computer?.job) return { kind: "starting", label: `${computer.job.step ?? JOB_LABELS[computer.job.action]}…` };
	if (computer?.status === "saving") return { kind: "starting", label: "Saving…" };
	if (screen.failure)
		return {
			kind: "unreachable",
			title: failureTitle(screen.failure),
			...(screen.failure.reason === "spending_limit" ? { outOfTime: true } : {}),
		};
	if (computer?.status === "error") return { kind: "unreachable", title: "Can't reach the screen" };
	if (!computer) return { kind: "starting", label: "Waking up…" };
	if (!requested) return { kind: "asleep" };
	if (computer?.status === "restoring") return { kind: "starting", label: "Setting up…" };
	if (screen.loading || computer?.status !== "awake") return { kind: "starting", label: "Waking up…" };
	return { kind: "live" };
}

type Dock = "terminal" | "files" | "steps";

export function ComputerPane({ bot }: { bot: Bot }) {
	const store = useStore();
	const {
		data: computer,
		error: stateError,
		reload: reloadState,
	} = useResource(computerKey(bot), (api) => api.getComputer(bot.privateComputer ? { botId: bot.id } : {}));
	const askControl = useViewParam("control") !== null;
	const handoff = useViewParam("handoff");
	const armed = useViewParam("teach") !== null;
	const full = useViewParam("full") !== null || askControl || armed;
	const recordingHere = recordingOf(computer, bot.id);
	const [dock, setDock] = useState<Dock>();
	const [woken, setWoken] = useState(false);
	const controlling = computer?.screens.some((s) => s.botId === bot.id && s.controller === "user") ?? false;
	const step = useLive<ScreenStep>(screenStepKey(bot.id));
	const { data: inbox } = useResource(INBOX, (api) => api.listInbox({}));
	const takeover = openTakeover(inbox?.items, bot.id);
	const mode = useControlMode({
		working: bot.status === "working",
		step,
		controlling,
		asking: takeover !== undefined,
	});
	const handoffId = handoff ?? takeover?.entryId ?? null;
	const status = computer?.status;
	const busy = status === "maintenance" || status === "saving";
	const asleep = status === "off" || status === "sleeping";
	const requested = computer !== undefined && !busy && (!asleep || woken || full || recordingHere !== undefined);
	if (status === "awake" && woken) setWoken(false);
	const inControl = controlling && full;
	const { url, error, retry } = useCapability(bot.id, requested);
	const screenError = error ? "Could not connect to the computer." : undefined;
	const screen = useScreenLoad(url, screenError);
	const [paneSlot, setPaneSlot] = useState<HTMLDivElement | null>(null);
	const [fullSlot, setFullSlot] = useState<HTMLDivElement | null>(null);
	const [fullOverlay, setFullOverlay] = useState<HTMLDivElement | null>(null);
	const layerId = useId();

	usePromise(
		async () => {
			if (!controlling) await setControl(store, bot.id, true);
		},
		askControl && computer !== undefined ? [askControl] : null,
	);
	const path = `/bots/${encodeURIComponent(bot.id)}/computer`;
	const open = () => navigate(`${path}?full=1`);
	const close = () => {
		if (controlling && !recordingHere) void setControl(store, bot.id, false);
		navigate(path, { replace: true });
	};
	const done = () => {
		if (handoffId) store.socket.answer({ botId: bot.id }, handoffId, "done");
		navigate(`${path}?full=1`, { replace: true });
	};
	const handedOver = useRef(new Set<string>());
	const takeoverId = takeover?.entryId;
	usePromise(
		async () => {
			if (!takeoverId || handedOver.current.has(takeoverId)) return;
			handedOver.current.add(takeoverId);
			if (handoff !== takeoverId)
				navigate(`${path}?full=1&handoff=${encodeURIComponent(takeoverId)}`, { replace: true });
			if (!controlling) await setControl(store, bot.id, true);
		},
		full && takeoverId && status === "awake" ? [takeoverId] : null,
	);

	const paneOverlay = (state: ScreenState) => {
		const stage = previewStage(computer, requested, state, stateError !== undefined);
		const action =
			stage.kind === "live"
				? "open"
				: stage.kind === "asleep"
					? "wake"
					: stage.kind === "starting" && woken && !busy
						? "waking"
						: undefined;
		return (
			<>
				{stage.kind !== "live" && (
					<PreviewStage
						stage={stage}
						shape={bot.avatar.shape}
						computer={computer}
						onRetry={() => (setWoken(true), computer ? state.retry() : reloadState())}
					/>
				)}
				{stage.kind === "live" && (
					<div className="kb-computer__cursor-box">
						<AgentLayer botId={bot.id} mode={mode} compact />
						<BotCursor botId={bot.id} label={mode === "agent" ? step?.label : undefined} />
					</div>
				)}
				{recordingHere && <PreviewRecording recording={recordingHere} />}
				{stage.kind === "live" && !recordingHere && (mode === "agent" || mode === "asking") && (
					<PaneControl
						name={bot.name}
						mode={mode}
						onTake={() =>
							navigate(
								takeover ? `${path}?control=1&handoff=${encodeURIComponent(takeover.entryId)}` : `${path}?control=1`,
							)
						}
					/>
				)}
				{action && (
					<button
						type="button"
						className="kb-computer__open"
						data-over-stage={action !== "open" || undefined}
						aria-label={action === "open" ? "Open computer" : "Wake computer"}
						aria-disabled={action === "waking" || undefined}
						onClick={() => (action === "open" ? open() : action === "wake" ? setWoken(true) : undefined)}
					>
						{action === "wake" && (
							<span className="kb-computer__wake" aria-hidden="true">
								Wake computer
							</span>
						)}
						{action === "open" && !recordingHere && (
							<span className="kb-computer__pill">
								<Maximize2 size={12} strokeWidth={2} aria-hidden="true" />
								Open
							</span>
						)}
					</button>
				)}
			</>
		);
	};

	return (
		<div className="kb-computer">
			<div className="kb-computer__preview" role="region" aria-label="Computer preview">
				<div
					ref={setPaneSlot}
					className="kb-screen"
					data-live={previewStage(computer, requested, screen).kind === "live" || undefined}
					aria-owns={full ? undefined : layerId}
				/>
				<span className="kb-computer__caption">
					<span>
						{recordingHere
							? `${bot.name} is learning your steps…`
							: `${bot.name}'s ${bot.privateComputer ? "own computer" : "screen"}`}
					</span>
				</span>
			</div>
			{bot.recordingSince !== undefined && <TabRecordingBar bot={bot} since={bot.recordingSince} />}
			<div className="kb-computer__tools" role="toolbar" aria-label="Computer tools">
				<button
					type="button"
					className="kb-screen__tool"
					aria-label="Terminal"
					title="Terminal"
					aria-pressed={dock === "terminal"}
					onClick={() => setDock((current) => (current === "terminal" ? undefined : "terminal"))}
				>
					<SquareTerminal size={14} strokeWidth={1.75} />
				</button>
				<button
					type="button"
					className="kb-screen__tool"
					aria-label="Files"
					title="Files"
					aria-pressed={dock === "files"}
					onClick={() => setDock((current) => (current === "files" ? undefined : "files"))}
				>
					<FolderOpen size={14} strokeWidth={1.75} />
				</button>
				<button
					type="button"
					className="kb-screen__tool"
					aria-label="Saved steps"
					title="Saved steps"
					aria-pressed={dock === "steps"}
					onClick={() => setDock((current) => (current === "steps" ? undefined : "steps"))}
				>
					<ListChecks size={14} strokeWidth={1.75} />
				</button>
				<Maintenance computer={computer} bot={bot} />
			</div>
			{computer && <FailedJob computer={computer} />}
			{dock === "terminal" && (
				<TerminalDock
					botId={bot.id}
					controlling={controlling}
					onTake={() => void setControl(store, bot.id, true)}
					onClose={() => {
						setDock(undefined);
						if (controlling && !full && !recordingHere) void setControl(store, bot.id, false);
					}}
				/>
			)}
			{dock === "files" && <FilesDock botId={bot.id} onClose={() => setDock(undefined)} />}
			{dock === "steps" && <SavedStepsDock bot={bot} onClose={() => setDock(undefined)} />}
			{createPortal(
				<>
					{full && (
						<FullView
							bot={bot}
							computer={computer}
							hasScreen={url !== undefined}
							screen={screen}
							layerId={layerId}
							overlayHost={fullOverlay}
							controlling={controlling}
							handoff={handoffId !== null}
							mode={mode}
							stepLabel={step?.label}
							reason={takeover?.reason}
							armed={armed}
							recording={recordingHere}
							onSlot={setFullSlot}
							onRetry={retry}
							onTake={() => void setControl(store, bot.id, true)}
							onStop={() => void setControl(store, bot.id, false)}
							onStopBot={() => store.socket.stop({ botId: bot.id })}
							onDone={done}
							onClose={close}
							onTeachDone={() => navigate(`${path}?full=1`, { replace: true })}
						/>
					)}
					<ScreenLayer
						id={layerId}
						slot={full ? fullSlot : paneSlot}
						name={full ? "full" : "pane"}
						recording={full && recordingHere !== undefined}
					>
						<ScreenViewer
							capabilityUrl={url}
							mode={inControl ? "control" : "view"}
							error={screenError}
							onRetry={retry}
							title={`${bot.name}'s ${bot.privateComputer ? "own computer" : "screen"}`}
							load={screen}
							overlay={full ? () => <div ref={setFullOverlay} className="kb-screen__overlay" /> : paneOverlay}
						/>
					</ScreenLayer>
				</>,
				document.body,
			)}
		</div>
	);
}

function ScreenLayer({
	id,
	slot,
	name,
	recording,
	children,
}: {
	id: string;
	slot: HTMLElement | null;
	name: "pane" | "full";
	recording: boolean;
	children: ReactNode;
}) {
	const layer = useRef<HTMLDivElement>(null);
	useFollowBox(layer, slot);
	return (
		<div
			ref={layer}
			id={id}
			className="kb-screen-layer"
			data-ref="screen-layer"
			data-slot={name}
			data-recording={recording || undefined}
		>
			{children}
		</div>
	);
}

function PreviewStage({
	stage,
	shape,
	computer,
	onRetry,
}: {
	stage: Exclude<Stage, { kind: "live" }>;
	shape: AvatarShape;
	computer: ComputerState | undefined;
	onRetry: () => void;
}) {
	const theme = useResolvedTheme();
	const state = stage.kind === "asleep" ? "sleeping" : computer?.job ? "progress" : "idle";
	return (
		<div className="kb-stage" data-stage={stage.kind}>
			<span className="kb-stage__avatar">
				<span className="kb-stage__mark" data-asleep={stage.kind === "asleep" || undefined}>
					<BotAvatarView
						shape={shape}
						color="gray"
						ink={colors[theme].textTertiary}
						state={state}
						size={32}
						pointerArea=".kb-screen"
					/>
				</span>
				<span className="kb-stage__zs" data-shown={stage.kind === "asleep" || undefined} aria-hidden="true">
					<span />
					<span />
					<span />
				</span>
			</span>
			<span className="kb-stage__words">
				<span key={stage.kind} className="kb-stage__lines">
					<StageLines stage={stage} onRetry={onRetry} />
				</span>
			</span>
		</div>
	);
}

function StageLines({ stage, onRetry }: { stage: Exclude<Stage, { kind: "live" }>; onRetry: () => void }) {
	if (stage.kind === "starting")
		return (
			<span className="kb-stage__title">
				<span className="kb-shimmer" role="status">
					{stage.label}
				</span>
			</span>
		);
	return (
		<>
			<span className="kb-stage__title" data-still role={stage.kind === "unreachable" ? "alert" : "status"}>
				{stage.kind === "asleep" ? "Computer is asleep" : stage.title}
			</span>
			{stage.kind === "unreachable" && (
				<span className="kb-stage__second">
					{stage.outOfTime && (
						<button
							type="button"
							className="kb-stage__retry"
							onClick={() => navigate({ name: "settings", section: "billing" })}
						>
							Get more time
						</button>
					)}
					<button type="button" className="kb-stage__retry" onClick={onRetry}>
						Try again
					</button>
				</span>
			)}
		</>
	);
}

function PreviewRecording({ recording }: { recording: Recording }) {
	const store = useStore();
	const time = useElapsed(recording.startedAt);
	return (
		<>
			<span className="kb-computer__recording" aria-hidden="true" />
			<span className="kb-computer__rec">● REC {time}</span>
			<span className="kb-computer__rec-stop">
				<button
					type="button"
					className="kb-computer-full__take"
					aria-label="Stop and save recording"
					onClick={() => void stopRecording(store, recording, true)}
				>
					Stop &amp; save
				</button>
			</span>
		</>
	);
}

function FullView({
	bot,
	computer,
	hasScreen,
	screen,
	layerId,
	overlayHost,
	controlling,
	handoff,
	mode,
	stepLabel,
	reason,
	armed,
	recording,
	onSlot,
	onRetry,
	onTake,
	onStop,
	onStopBot,
	onDone,
	onClose,
	onTeachDone,
}: {
	bot: Bot;
	computer: ComputerState | undefined;
	hasScreen: boolean;
	screen: Omit<ScreenState, "retry">;
	layerId: string;
	overlayHost: HTMLElement | null;
	controlling: boolean;
	handoff: boolean;
	mode: ControlMode;
	stepLabel: string | undefined;
	reason: string | undefined;
	armed: boolean;
	recording: Recording | undefined;
	onSlot: (element: HTMLDivElement | null) => void;
	onRetry: () => void;
	onTake: () => void;
	onStop: () => void;
	onStopBot: () => void;
	onDone: () => void;
	onClose: () => void;
	onTeachDone: () => void;
}) {
	const [hint, setHint] = useState(0);
	usePromise((signal) => delay(2500, signal).then(() => setHint(0)), hint === 0 ? null : [hint]);
	const [pointing, setPointing] = useState(false);
	// A phone's keyboard covers the bottom of the window without resizing it: the view ends where the keyboard begins,
	// so the screen being typed into stays in sight. (Zooming the page is not a keyboard: the scale cancels it out.)
	const root = useRef<HTMLDivElement>(null);
	const viewport = pageWindow?.visualViewport ?? null;
	const fit = (element: HTMLElement) => {
		if (!viewport) return;
		const covered = Math.max(0, Math.round(window.innerHeight - viewport.height * viewport.scale));
		element.style.setProperty("--kb-keyboard-inset", `${covered}px`);
	};
	useLayoutMeasure(root, fit, []);
	useEventListener(viewport, "resize", () => root.current && fit(root.current));
	const hasControl = controlling || handoff;
	const status = computer?.status;
	const job = computer?.job;
	const asleep = status === "off" || status === "sleeping";
	const line: { message: string; isBusy: boolean; action?: string } | undefined = job
		? { message: `${job.step ?? JOB_LABELS[job.action]}…`, isBusy: true }
		: status === "saving"
			? { message: "Saving…", isBusy: true }
			: asleep && screen.failure
				? { message: "Computer is asleep", isBusy: false, action: "Wake computer" }
				: screen.failure || status === "error"
					? { message: `Can't reach ${bot.name}'s screen`, isBusy: false }
					: status === "restoring"
						? { message: "Setting up the computer", isBusy: true }
						: status === "starting" || (!hasScreen && status !== "awake")
							? { message: "Starting desktop", isBusy: true }
							: undefined;
	const live = line === undefined;
	const teaching = recording ?? (armed && live && !handoff ? "armed" : undefined);
	const canPoint = live && !hasControl && !teaching && !screen.loading;
	const pointingNow = pointing && canPoint;
	const self = (handler: () => void) => (event: { target: unknown; currentTarget: unknown }) => {
		if (event.target === event.currentTarget) handler();
	};
	return (
		<div
			ref={root}
			className="kb-computer-full"
			role="dialog"
			aria-label={`${bot.name}'s ${bot.privateComputer ? "own computer" : "screen"}`}
		>
			<div className="kb-computer-full__bar">
				<span className="kb-computer-full__title" />
				<div className="kb-computer-full__actions">
					{handoff && !live && (
						<button type="button" className="kb-computer-full__done" onClick={onDone}>
							I'm done
						</button>
					)}
					{canPoint && (
						<button
							type="button"
							className="kb-computer-full__tool"
							aria-label="Point at something"
							title="Point at something on the page and tell the bot about it"
							aria-pressed={pointingNow}
							onClick={() => setPointing(!pointingNow)}
						>
							<Crosshair size={16} strokeWidth={1.75} />
						</button>
					)}
					<button type="button" className="kb-computer-full__tool" aria-label="Exit fullscreen" onClick={onClose}>
						<Minimize2 size={16} strokeWidth={1.75} />
					</button>
				</div>
			</div>
			<div className="kb-computer-full__body" data-recording={recording ? true : undefined} onClick={self(onClose)}>
				{teaching === "armed" ? (
					<TeachBanner botId={bot.id} name={bot.name} onStarted={onTeachDone} onDismiss={onTeachDone} />
				) : (
					teaching && <RecordingBar recording={teaching} name={bot.name} onSaved={onClose} />
				)}
				<div className="kb-computer-full__stage" onClick={self(onClose)}>
					<div
						ref={onSlot}
						className={`kb-screen kb-computer-full__frame${line ? " kb-computer-full__frame--empty" : ""}`}
						aria-owns={layerId}
					/>
					{overlayHost &&
						createPortal(
							<>
								{live && !screen.loading && (
									<div className="kb-computer__cursor-box">
										<AgentLayer botId={bot.id} mode={recording ? "watching" : mode} />
										{mode !== "user" && <BotCursor botId={bot.id} label={mode === "agent" ? stepLabel : undefined} />}
									</div>
								)}
								{line ? (
									<FullPlaceholder
										message={line.message}
										isBusy={line.isBusy}
										action={line.action}
										shape={bot.avatar.shape}
										onRetry={onRetry}
									/>
								) : (
									screen.loading && (
										<span className="kb-computer-full__connecting">
											<BusyLabel shape={bot.avatar.shape} label="Connecting" />
										</span>
									)
								)}
								{pointingNow ? (
									<PointLayer bot={bot} onDone={() => setPointing(false)} />
								) : (
									live &&
									!hasControl && (
										<span className="kb-computer-full__press" onPointerDown={() => setHint((n) => n + 1)} />
									)
								)}
								{recording && <span className="kb-computer-full__recording" aria-hidden="true" />}
							</>,
							overlayHost,
						)}
				</div>
				{live && (
					<div className="kb-computer-full__controls" onClick={self(onClose)}>
						<div className="kb-computer-full__control" data-mode={mode}>
							<ControlState
								name={bot.name}
								mode={mode}
								handoff={handoff}
								reason={reason}
								pointing={pointingNow}
								hint={hint > 0}
							/>
							{!hasControl ? (
								<span className="kb-computer-full__offer">
									<span
										key={hint}
										className="kb-computer-full__hint"
										data-shown={hint > 0 || undefined}
										aria-hidden="true"
									/>
									<button
										type="button"
										className="kb-computer-full__take"
										onClick={() => {
											setHint(0);
											onTake();
										}}
									>
										{mode === "watching" ? "Take control" : "Take over"}
									</button>
								</span>
							) : handoff ? (
								<button type="button" className="kb-computer-full__take" onClick={onDone}>
									Done, return to {bot.name}
								</button>
							) : recording ? (
								<button type="button" className="kb-computer-full__stop" onClick={onStop}>
									Stop
								</button>
							) : (
								<button type="button" className="kb-computer-full__stop" onClick={onStop}>
									Return to {bot.name}
								</button>
							)}
							{mode === "agent" && (
								<button
									type="button"
									className="kb-computer-full__end"
									aria-label={`Stop ${bot.name}`}
									title={`Stop ${bot.name}`}
									onClick={onStopBot}
								>
									Stop
								</button>
							)}
						</div>
					</div>
				)}
				{controlling &&
					createPortal(
						<div className="kb-computer-full__docks">
							<ProtectedInput botId={bot.id} />
						</div>,
						document.body,
					)}
			</div>
		</div>
	);
}

function ControlState({
	name,
	mode,
	handoff,
	reason,
	pointing,
	hint,
}: {
	name: string;
	mode: ControlMode;
	handoff: boolean;
	reason: string | undefined;
	pointing: boolean;
	hint: boolean;
}) {
	const on = mode === "user";
	const status =
		mode === "agent"
			? "is in control"
			: mode === "asking"
				? "needs you"
				: on
					? "You're in control"
					: pointing
						? "Click what you want to point out"
						: "Watching";
	return (
		<span className="kb-computer-full__state" data-on={on || undefined} data-mode={mode} aria-live="polite">
			<span className="kb-control-mark" data-mode={mode} aria-hidden="true">
				{mode === "agent" ? (
					<WorkingMark />
				) : mode === "asking" ? (
					<LogIn size={16} strokeWidth={1.75} />
				) : on ? (
					<PointerWindow />
				) : (
					<Eye size={16} strokeWidth={1.75} />
				)}
			</span>
			<span className="kb-computer-full__words">
				<span className="kb-computer-full__name">{name}</span>{" "}
				<span className="kb-computer-full__status">
					{status}
					{(mode === "asking" || (on && handoff)) && reason && (
						<span className="kb-computer-full__reason">
							<span aria-hidden="true"> · </span>
							{reason}
						</span>
					)}
				</span>
			</span>
			{!on && hint && (
				<span className="kb-visually-hidden">
					{mode === "watching" ? "Take control" : "Take over"} to click and type
				</span>
			)}
		</span>
	);
}

function PaneControl({ name, mode, onTake }: { name: string; mode: "agent" | "asking"; onTake: () => void }) {
	return (
		<span className="kb-pane-control" data-mode={mode}>
			{mode === "agent" ? (
				<span className="kb-agent-dot" aria-hidden="true" />
			) : (
				<LogIn size={12} strokeWidth={1.75} aria-hidden="true" />
			)}
			<span className="kb-pane-control__words">{mode === "agent" ? `${name} is in control` : `${name} needs you`}</span>
			<button type="button" className="kb-pane-control__take" onClick={onTake}>
				Take over
			</button>
		</span>
	);
}

function FullPlaceholder({
	message,
	isBusy,
	action = "Retry",
	shape,
	onRetry,
}: {
	message: string;
	isBusy: boolean;
	action?: string | undefined;
	shape: AvatarShape;
	onRetry: () => void;
}) {
	return (
		<div className="kb-computer-full__placeholder">
			{isBusy ? (
				<BusyLabel shape={shape} label={message} />
			) : (
				<>
					<span className="kb-computer-full__message" role="alert">
						{message}
					</span>
					<button type="button" className="kb-computer-full__retry" onClick={onRetry}>
						{action}
					</button>
				</>
			)}
		</div>
	);
}

function BusyLabel({ shape, label }: { shape: AvatarShape; label: string }) {
	return (
		<span className="kb-busy">
			<BotAvatarView
				shape={shape}
				color="black"
				ink="rgb(245, 245, 245)"
				state="orbit"
				size={56}
				isInteractive={false}
				isFollowingPointer={false}
			/>
			<span className="kb-busy__label">
				<span className="kb-shimmer" role="status">
					{label}
				</span>
			</span>
		</span>
	);
}

function WorkingMark() {
	return (
		<svg width={20} height={20} viewBox="0 0 20 20" fill="none" aria-hidden="true">
			<g className="kb-control-mark__rays" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
				{[0, 45, 90, 135, 180, 225, 270, 315].map((angle, index) => (
					<line
						key={angle}
						x1="8"
						y1="1.4"
						x2="8"
						y2="3.6"
						opacity={0.25 + (index / 7) * 0.75}
						transform={`rotate(${angle} 8 8)`}
					/>
				))}
			</g>
			<path
				d="M8.6 8.1l6 2.4a.35.35 0 0 1 0 .66l-2.45.9a.6.6 0 0 0-.36.36l-.9 2.45a.35.35 0 0 1-.66 0l-2.4-6a.38.38 0 0 1 .5-.5z"
				transform="translate(3 3)"
				fill="currentColor"
				stroke="rgba(0, 0, 0, 0.35)"
				strokeWidth="0.5"
				strokeLinejoin="round"
			/>
		</svg>
	);
}

function PointerWindow() {
	return (
		<svg width={16} height={16} viewBox="0 0 16 16" fill="none" aria-hidden="true">
			<path
				d="M6.75 13.5H4.25a1.75 1.75 0 0 1-1.75-1.75v-7.5A1.75 1.75 0 0 1 4.25 2.5h7.5a1.75 1.75 0 0 1 1.75 1.75v2.5"
				stroke="currentColor"
				strokeWidth="1.3"
				strokeLinecap="round"
			/>
			<path
				d="M8.4 7.9l5.8 2.3a.35.35 0 0 1 0 .65l-2.4.9a.6.6 0 0 0-.35.35l-.9 2.4a.35.35 0 0 1-.65 0L7.9 8.4a.38.38 0 0 1 .5-.5z"
				fill="currentColor"
				stroke="currentColor"
				strokeWidth="0.6"
				strokeLinejoin="round"
			/>
		</svg>
	);
}

function useCapability(botId: string, wanted: boolean) {
	const store = useStore();
	const screen = usePromise(
		() => store.api.getScreen({ botId, mode: "view" }).then((result) => result.url),
		wanted ? [store, botId] : null,
	);
	return {
		url: wanted && !screen.loading ? screen.data : undefined,
		error: wanted && screen.error !== undefined,
		retry: screen.retry,
	};
}

export function TabRecordingBar({ bot, since }: { bot: Bot; since: number }) {
	const store = useStore();
	const elapsed = useElapsed(since);
	const [stopping, setStopping] = useState(false);
	const [failed, setFailed] = useState(false);
	const stop = async () => {
		setStopping(true);
		setFailed(false);
		try {
			await store.api.stopTabRecording({ botId: bot.id });
		} catch {
			setFailed(true);
		} finally {
			setStopping(false);
		}
	};
	return (
		<div className="kb-tab-recording" role="status">
			<span className="kb-tab-recording__dot" aria-hidden />
			<span className="kb-tab-recording__text">
				{failed ? "Couldn't stop the recording. Try again." : `Recording ${bot.name}'s tab · ${elapsed}`}
			</span>
			<button type="button" className="kb-link-button" disabled={stopping} onClick={() => void stop()}>
				{stopping ? "Stopping…" : "Stop"}
			</button>
		</div>
	);
}
