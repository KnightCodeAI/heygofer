import type { Bot, ConversationView } from "@heygofer/protocol";
import { useRef, useSyncExternalStore } from "react";
import { BotAvatar } from "../../../primitives/avatar/BotAvatar.tsx";
import type { AvatarState } from "../../../framework/avatar/sequencer.ts";
import { Mic, MicOff, PhoneCall } from "../../../primitives/icons/index.ts";
import { useStore } from "../../../client/store.ts";
import { answerAfter, type CallPhase, CallSession, type CallState, TURN_END_MS } from "./call.ts";
import { liveWords } from "./live-words.ts";
import { bytesToBase64 } from "../../../client/upload.ts";
import { record, type Recording } from "./recorder.ts";
import { heardIn, listeningLanguage, voiceSource } from "../../../framework/voice-prefs.ts";
import { turnQuietMs } from "./turns.ts";
import { sayAloud } from "./say.ts";
import { stopSpeaking } from "./speaker.ts";
import { VoiceWaveform } from "./VoiceStrip.tsx";
import { HEAR_LIMIT_MS, withinTime } from "./useDictation.ts";
import { useEventListener, useLatest, usePromise, pageWindow } from "../../../framework/hooks.ts";
import { delay } from "../../../framework/time.ts";

const ANSWER_WAIT_MS = 5 * 60_000;
const NARRATE_GAP_MS = 8_000;
const NARRATE_AFTER_MS = 3_000;

async function listenForTurn(lang: string | undefined): Promise<Recording> {
	const words = liveWords(lang);
	try {
		const recording = await record({ endpointMs: () => turnQuietMs(words?.latest(), TURN_END_MS) });
		const stop = () => words?.stop();
		void recording.ended.then(stop, stop);
		return {
			...recording,
			finish: () => {
				stop();
				return recording.finish();
			},
			cancel: () => {
				stop();
				recording.cancel();
			},
		};
	} catch (error) {
		words?.stop();
		throw error;
	}
}

const IDLE: CallState = { phase: "listening", muted: false };

const FACE: Record<CallPhase, AvatarState> = {
	listening: "listening",
	hearing: "dictating",
	thinking: "thinking",
	speaking: "streaming",
	error: "failed",
	ended: "idle",
};

export function VoiceCallBar({
	bot,
	onSend,
	onEnd,
}: {
	bot: Bot;
	onSend: (words: string) => Promise<void>;
	onEnd: () => void;
}) {
	const store = useStore();
	const sendRef = useLatest(onSend);
	const waiting = useRef<
		{ before: Set<string>; sawRunning: boolean; resolve: (answer: string | undefined) => void } | undefined
	>(undefined);
	const askedApprovals = useRef(new Set<string>());
	const narrated = useRef({ text: "", at: 0, thinkingSince: 0 });

	const session = usePromise(
		async (signal) => {
			const startedAt = Date.now();
			let latest: ConversationView | undefined;
			const answer = (send?: string) =>
				new Promise<string | undefined>((resolve) => {
					const waited = new AbortController();
					const settle = (text: string | undefined) => {
						waited.abort();
						if (waiting.current === turn) waiting.current = undefined;
						resolve(text);
					};
					void delay(ANSWER_WAIT_MS, waited.signal).then(
						() => settle(undefined),
						() => undefined,
					);
					const turn = {
						before: new Set((latest?.entries ?? []).map((entry) => entry.id)),
						sawRunning: false,
						resolve: settle,
					};
					waiting.current = turn;
					if (send !== undefined)
						void sendRef.current(send).catch((error: unknown) => {
							settle(undefined);
							throw error;
						});
				});
			// The computer's own voice plays outside the page, where the echo canceller cannot take it out of the
			// microphone, so cutting in over it takes a louder, longer voice than over a speech service's audio.
			const computerVoice = voiceSource(bot.id).kind === "system";
			const next = new CallSession({
				name: bot.name,
				listen: () => listenForTurn(listeningLanguage(bot.id)),
				bargeIn: computerVoice ? { level: 0.08, ms: 320 } : { level: 0.04, ms: 160 },
				awaitAnswer: () => answer(),
				pendingApproval: () => {
					for (const entry of [...(latest?.entries ?? [])].reverse()) {
						if (entry.kind !== "card" || entry.card.type !== "approval") continue;
						const approval = entry.card.approval;
						if (approval.state !== "pending" || approval.action.spend || askedApprovals.current.has(approval.id))
							continue;
						askedApprovals.current.add(approval.id);
						return { id: approval.id, title: approval.action.title };
					}
					return undefined;
				},
				decide: async (id, decision) => {
					await store.api.answerApproval({ id, decision });
				},
				hear: async (clip) =>
					(
						await withinTime(
							store.api.transcribeVoice({
								audio: bytesToBase64(clip),
								mime: "audio/wav",
								...heardIn(bot.id),
							}),
							HEAR_LIMIT_MS,
						)
					).text,
				ask: (words) => answer(words),
				say: async (answer) => {
					await sayAloud(store.api, "call", answer, bot.id);
				},
				hush: stopSpeaking,
			});
			const narrate = () => {
				const said = narrated.current;
				if (next.state.phase !== "thinking") {
					said.thinkingSince = 0;
					return;
				}
				const now = Date.now();
				if (!said.thinkingSince) said.thinkingSince = now;
				const activity = latest?.activity?.trim();
				if (
					!activity ||
					activity === said.text ||
					now - said.thinkingSince < NARRATE_AFTER_MS ||
					now - said.at < NARRATE_GAP_MS
				)
					return;
				said.text = activity;
				said.at = now;
				void sayAloud(store.api, "call", activity, bot.id).catch(() => undefined);
			};
			const stopWatching = store.socket.watch({ botId: bot.id }, (view) => {
				latest = view;
				const pending = waiting.current;
				if (pending) {
					if (view.running) pending.sawRunning = true;
					const done = answerAfter(view.entries, pending.before, view.running, pending.sawRunning);
					if (done.done) pending.resolve(done.text || undefined);
				}
				narrate();
			});
			const stopNarrating = next.subscribe(narrate);
			signal.addEventListener(
				"abort",
				() => {
					stopWatching();
					stopNarrating();
					next.hangUp();
					if (next.counts.turns > 0)
						void store.api
							.recordCall({ botId: bot.id, startedAt, endedAt: Date.now(), ...next.counts })
							.catch(() => undefined);
				},
				{ once: true },
			);
			void next.run();
			return next;
		},
		[store],
	).data;
	const state = useSyncExternalStore(
		(listener) => session?.subscribe(listener) ?? (() => {}),
		() => session?.state ?? IDLE,
	);

	useEventListener<KeyboardEvent>(pageWindow, "keydown", (event) => {
		if (event.key === "Escape" && !event.defaultPrevented) {
			event.preventDefault();
			onEnd();
		}
	});

	const status =
		state.phase === "error"
			? (state.problem ?? "The call stopped.")
			: state.muted && state.phase === "listening"
				? "Muted"
				: {
						listening: "Listening…",
						hearing: "Hearing you…",
						thinking: `${bot.name} is thinking…`,
						speaking: `${bot.name} is speaking`,
						ended: "Call ended",
					}[state.phase];
	const yourTurn = state.phase === "listening" && !state.muted;

	return (
		<div className="kb-composer-dock kb-call" data-ref="call-bar" data-phase={state.phase}>
			{state.heard && (
				<p className="kb-call__heard" data-ref="call-heard">
					<span className="kb-call__heard-label">You said</span> “{state.heard}”
				</p>
			)}
			<div className="kb-call__pill" role="group" aria-label={`Voice call with ${bot.name}`}>
				<BotAvatar bot={bot} state={FACE[state.phase]} size={28} />
				<button
					type="button"
					className="kb-call__wave"
					aria-label={state.phase === "speaking" ? `Interrupt ${bot.name}` : status}
					disabled={state.phase !== "speaking"}
					onClick={() => session?.interrupt()}
				>
					{state.phase !== "error" && (
						<VoiceWaveform
							key={yourTurn ? "you" : "bot"}
							{...(yourTurn && session ? { levels: session.levels } : {})}
						/>
					)}
				</button>
				<span className="kb-call__status" role="status" data-ref="call-status">
					{status}
				</span>
				<button
					type="button"
					className="kb-composer-button kb-composer-button--quiet"
					aria-label={state.muted ? "Unmute" : "Mute"}
					aria-pressed={state.muted}
					title={state.muted ? "Unmute" : "Mute"}
					data-ref="call-mute"
					disabled={state.phase === "error"}
					onClick={() => session?.mute(!state.muted)}
				>
					{state.muted ? <MicOff size={16} strokeWidth={2} /> : <Mic size={16} strokeWidth={2} />}
				</button>
				<button
					type="button"
					className="kb-composer-button kb-call__end"
					aria-label="End call"
					title="End call (Esc)"
					data-ref="call-end"
					onClick={onEnd}
				>
					<PhoneCall size={16} strokeWidth={2} />
				</button>
			</div>
		</div>
	);
}
