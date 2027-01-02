import { getPrefs } from "../../framework/prefs.ts";
import { Check, FileText, Paperclip, RecordMark, TriangleAlert, X } from "../../primitives/icons/index.ts";
import { type ReactNode, useMemo, useRef, useState } from "react";
import { Menu, MenuItem } from "../../primitives/Menu.tsx";
import { useDraft } from "../../client/store.ts";
import { useToast } from "../../primitives/Toast.tsx";
import { dictationShortcut, useDictation } from "./voice/useDictation.ts";
import { VoiceStrip } from "./voice/VoiceStrip.tsx";
import { useSlideOnChange, useStackedField } from "./composer-wrap.ts";
import { BarGlyph, WaveGlyph } from "./ComposerGlyphs.tsx";
import {
	useDerivedState,
	useEventListener,
	useInterval,
	useLayoutMeasure,
	useMediaQuery,
	useResizeObserver,
	pageWindow,
} from "../../framework/hooks.ts";
import { flushSync } from "react-dom";

export interface Suggestion {
	id: string;
	label: string;
	detail?: string;
	kind: string;
	icon?: ReactNode;
	insert: string;
}

export interface Draft {
	files: File[];
	missing?: readonly string[];
	replyTo?: { id: string; text: string };
	quote?: { id: string; text: string };
}

export interface ComposerProps {
	placeholder: string;
	running: boolean;
	draftKey: string;
	onSend: (text: string, draft: Draft) => void;
	onStop: () => void;
	mentions: Suggestion[];
	skills: Suggestion[];
	context?: { caret?: number; nonce: number };
	onTeach?: () => void;
	onType?: () => void;
	onHeight?: (height: number) => void;
	above?: ReactNode;
	blocked?: boolean;
	model?: ReactNode;
	suggestions?: readonly string[];
	dictate?: (clip: Uint8Array) => Promise<string>;
	onCall?: () => void;
	color?: string;
}

const SUGGESTION_MS = 4000;

type Trigger = { char: "@" | "/"; start: number; query: string };

function placeholderLines(field: HTMLTextAreaElement | null): number {
	if (!field || field.value) return 0;
	return Math.max(0, field.offsetHeight - parseFloat(getComputedStyle(field).minHeight));
}

/** Holds the box's frame at its content's height, which it eases to (a transition cannot run between auto heights). */
function fitHeight(frame: HTMLElement | null, height: number): void {
	if (frame) frame.style.height = `${height}px`;
}

function placeAbove(list: HTMLElement | null, anchor: HTMLElement | null): void {
	if (!list || !anchor) return;
	const rect = anchor.getBoundingClientRect();
	list.style.left = `${Math.round(rect.left + 28)}px`;
	list.style.bottom = `${window.innerHeight - Math.round(rect.top + 7)}px`;
}

export function Composer({
	placeholder,
	running,
	onSend,
	onStop,
	mentions,
	skills,
	context,
	onTeach,
	onType,
	onHeight,
	above,
	draftKey,
	blocked,
	model,
	suggestions,
	dictate,
	onCall,
	color,
}: ComposerProps) {
	const [{ text, files, missing = NONE_MISSING, replyTo, quote, paste: bigPaste }, change] = useDraft(draftKey);
	const setText = (next: string | ((current: string) => string)) =>
		change((now) => ({ text: typeof next === "string" ? next : next(now.text) }));
	const setFiles = (next: (current: File[]) => File[]) => change((now) => ({ files: next(now.files) }));
	const setBigPaste = (paste: typeof bigPaste) => change(() => ({ paste }));
	const toast = useToast();
	const dictation = useDictation({
		dictate,
		onWords: (words) => {
			flushSync(() => setText((current) => (current.trim() ? `${current.replace(/\s+$/, "")} ${words}` : words)));
			onType?.();
			const element = field.current;
			if (!element) return;
			element.focus();
			element.setSelectionRange(element.value.length, element.value.length);
		},
		onProblem: (message) => toast({ text: "Couldn’t hear that", detail: message, tone: "warning" }),
	});
	const listening = dictation.phase !== "idle";
	const [caret, setCaret] = useState(text.length);
	const [dismissed, setDismissed] = useState(() => findTrigger(text, text.length)?.start);
	const field = useRef<HTMLTextAreaElement>(null);
	const fileInput = useRef<HTMLInputElement>(null);
	const form = useRef<HTMLFormElement>(null);
	const surface = useRef<HTMLDivElement>(null);
	const frame = useRef<HTMLDivElement>(null);
	const body = useRef<HTMLDivElement>(null);
	const trailing = useRef<HTMLDivElement>(null);

	// The box eases to its content's height rather than jumping a line at a time: the frame holds a pixel height (a
	// transition cannot run between two automatic heights) that follows the content as it is measured.
	const measureRows = (element: Element) => {
		const { height } = element.getBoundingClientRect();
		const box = field.current?.parentElement?.getBoundingClientRect().height ?? height;
		form.current?.style.setProperty("--kb-composer-rows", `${Math.max(0, height - box)}px`);
	};
	useLayoutMeasure(body, measureRows, [replyTo, quote, files, missing, bigPaste]);
	useResizeObserver(body, ({ target }) => {
		measureRows(target);
		const { height } = target.getBoundingClientRect();
		fitHeight(frame.current, height);
		onHeight?.(height - placeholderLines(field.current));
	});

	useResizeObserver(trailing, (entry) =>
		form.current?.style.setProperty("--kb-composer-end", `${(entry.target as HTMLElement).offsetWidth + 16}px`),
	);

	const [takenContext, setTakenContext] = useState<typeof context>(undefined);
	if (context !== takenContext) {
		setTakenContext(context);
		if (context?.caret !== undefined) setCaret(context.caret);
	}
	useLayoutMeasure(
		field,
		(element) => {
			if (!context) return;
			element.focus();
			if (context.caret !== undefined) element.setSelectionRange(context.caret, context.caret);
		},
		[context],
	);

	const [suggested, setSuggested] = useState(0);
	const offered = !text && !replyTo && suggestions?.length ? suggestions[suggested % suggestions.length] : undefined;
	const still = useMediaQuery("(prefers-reduced-motion: reduce)");
	useInterval(() => setSuggested((index) => index + 1), suggestions?.length && !text && !still ? SUGGESTION_MS : null);

	const trigger = useMemo(() => findTrigger(text, caret), [text, caret]);
	const open = trigger && trigger.start !== dismissed ? trigger : undefined;
	const options = useMemo(() => {
		if (!open) return [];
		const pool = open.char === "@" ? mentions : skills;
		const needle = open.query.toLowerCase();
		return pool.filter((s) => s.label.toLowerCase().includes(needle)).slice(0, 8);
	}, [open, mentions, skills]);
	const [selected, setSelected] = useDerivedState(0, [open?.char, open?.query]);

	const pick = (option: Suggestion) => {
		if (!open) return;
		const before = text.slice(0, open.start);
		const after = text.slice(caret).replace(/^\s/, "");
		const position = before.length + option.insert.length + 1;
		flushSync(() => {
			setText(`${before}${option.insert} ${after}`);
			setCaret(position);
		});
		field.current?.focus();
		field.current?.setSelectionRange(position, position);
	};
	const filled = text.trim() !== "" || files.length > 0 || bigPaste !== undefined;
	const stacked = useStackedField(field, text) || files.length > 0;
	const multiline = stacked || Boolean(replyTo) || Boolean(quote);
	useSlideOnChange(() => field.current, stacked);
	const slot = listening ? "done" : running ? "stop" : dictation.available && !filled ? "mic" : "send";
	const [lastSlot, setLastSlot] = useState(slot);
	const [swapped, setSwapped] = useState(false);
	if (lastSlot !== slot) {
		setLastSlot(slot);
		if (!swapped) setSwapped(true);
	}
	const send = () => {
		const trimmed = text.trim();
		if (!filled || blocked || listening) return;
		change(() => ({ text: "", files: [], missing: undefined, replyTo: undefined, quote: undefined, paste: undefined }));
		onSend(trimmed, { files: withPaste(files, bigPaste), missing, replyTo, quote });
	};
	const addFiles = (list: FileList | null) => {
		if (!list) return;
		// FileList is live: the input resets before React may run the state updater.
		const added = Array.from(list);
		change((now) => ({
			files: [...now.files, ...added],
			missing: now.missing?.filter((name) => !added.some((file) => file.name === name)),
		}));
	};
	const listName = open?.char === "@" ? "Mentions" : "Skills";

	const listOpen = open !== undefined;
	const placeList = () => placeAbove(surface.current, form.current);
	useLayoutMeasure(
		surface,
		(element) => {
			if (!listOpen) return;
			placeList();
			if (!element.matches(":popover-open")) element.showPopover?.();
		},
		[listOpen],
	);
	useEventListener(listOpen ? pageWindow : null, "resize", placeList);

	return (
		<div className="kb-composer-dock" data-ref="composer-dock">
			{above}
			<form
				ref={form}
				className={`kb-composer${multiline ? " kb-composer--stacked" : ""}${replyTo ? " kb-composer--replying" : ""}`}
				data-ref="composer"
				data-bot-color={color}
				onSubmit={(event) => {
					event.preventDefault();
					send();
				}}
				onDragOver={(event) => event.preventDefault()}
				onDrop={(event) => {
					event.preventDefault();
					addFiles(event.dataTransfer.files);
				}}
			>
				{open && (
					<div ref={surface} className="kb-floating kb-suggest" popover="manual">
						<ul className="kb-suggest__list" role="listbox" aria-label={listName} data-ref="popover">
							{options.length === 0 && (
								<li className="kb-suggest__empty">{open.char === "@" ? "Nothing to mention" : "No skills yet"}</li>
							)}
							{options.map((option, i) => (
								<li key={option.id} role="presentation">
									<button
										type="button"
										role="option"
										aria-selected={i === selected}
										className="kb-suggest__item"
										data-ref={i === 0 ? "popover-item" : undefined}
										onMouseEnter={() => setSelected(i)}
										onMouseDown={(event) => event.preventDefault()}
										onClick={() => pick(option)}
									>
										<span className="kb-suggest__icon">{option.icon}</span>
										<span className="kb-suggest__text">
											<span>{option.label}</span>
											{option.detail && <span className="kb-suggest__detail">{option.detail}</span>}
										</span>
										<span className="kb-suggest__kind">{option.kind}</span>
									</button>
								</li>
							))}
						</ul>
					</div>
				)}
				<div ref={frame} className="kb-composer__frame">
					<div ref={body} className="kb-composer__body">
						{(bigPaste || replyTo || quote || files.length > 0 || missing.length > 0) && (
							<div className="kb-composer__rows">
								{bigPaste && (
									<div className="kb-composer__context" role="group" aria-label="Long paste">
										<Chip
											icon={<FileText size={12} />}
											label={`Pasted ${bigPaste.text.length.toLocaleString()} characters`}
											onRemove={() => setBigPaste(undefined)}
										/>
										<button
											type="button"
											className="kb-chip"
											onClick={() => {
												change((now) => ({ files: withPaste(now.files, bigPaste), paste: undefined }));
												field.current?.focus();
											}}
										>
											<span className="kb-chip__label">Attach as a file</span>
										</button>
										<button
											type="button"
											className="kb-chip"
											onClick={() => {
												const next = `${text.slice(0, bigPaste.start)}${bigPaste.text}${text.slice(bigPaste.end)}`;
												const position = bigPaste.start + bigPaste.text.length;
												flushSync(() => {
													setText(next);
													setCaret(position);
													setBigPaste(undefined);
												});
												field.current?.focus();
												field.current?.setSelectionRange(position, position);
											}}
										>
											<span className="kb-chip__label">Paste as text</span>
										</button>
									</div>
								)}
								{(replyTo || quote || files.length > 0 || missing.length > 0) && (
									<div className="kb-composer__context">
										{replyTo && <ReplyPill reply={replyTo} onCancel={() => change(() => ({ replyTo: undefined }))} />}
										{quote && <Chip label={`“${quote.text}”`} onRemove={() => change(() => ({ quote: undefined }))} />}
										{missing.map((name, i) => (
											<Chip
												key={`${name}-${i}`}
												testId="missing-attachment"
												icon={<TriangleAlert size={12} />}
												label={`Add again: ${name}`}
												onRemove={() => change((now) => ({ missing: now.missing?.filter((_, j) => j !== i) }))}
											/>
										))}
										{files.map((file, i) => (
											<Chip
												key={`${file.name}-${i}`}
												testId="attachment"
												icon={<FileText size={12} />}
												label={file.name}
												onRemove={() => setFiles((current) => current.filter((_, j) => j !== i))}
											/>
										))}
									</div>
								)}
							</div>
						)}
						<div className="kb-composer__pad">
							{listening && (
								<VoiceStrip
									phase={dictation.phase === "finishing" ? "finishing" : "listening"}
									{...(dictation.levels ? { levels: dictation.levels } : {})}
								/>
							)}
							<textarea
								ref={field}
								hidden={listening}
								className="kb-composer__field"
								data-ref="prompt-field"
								aria-label="Message"
								aria-autocomplete="list"
								aria-expanded={Boolean(open)}
								placeholder={replyTo ? "Reply…" : offered ? `Try “${offered}”  ·  Tab` : placeholder}
								rows={1}
								value={text}
								onChange={(event) => {
									setText(event.target.value);
									setCaret(event.target.selectionStart);
									setDismissed(undefined);
									onType?.();
								}}
								onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
								onPaste={(event) => {
									if (event.clipboardData.files.length > 0) {
										event.preventDefault();
										addFiles(event.clipboardData.files);
										return;
									}
									const pasted = event.clipboardData.getData("text/plain");
									if (pasted.length <= LARGE_PASTE) return;
									event.preventDefault();
									const target = event.currentTarget;
									const paste = { text: pasted, start: target.selectionStart, end: target.selectionEnd };
									change((now) => ({ files: withPaste(now.files, now.paste), paste }));
								}}
								onKeyDown={(event) => {
									if (open && options.length > 0) {
										if (event.key === "ArrowDown" || event.key === "ArrowUp") {
											event.preventDefault();
											const step = event.key === "ArrowDown" ? 1 : -1;
											setSelected((i) => (i + step + options.length) % options.length);
											return;
										}
										if (event.key === "Enter" || event.key === "Tab") {
											event.preventDefault();
											pick(options[selected]!);
											return;
										}
									}
									if (offered && event.key === "Tab" && !event.shiftKey) {
										event.preventDefault();
										setText(offered);
										setCaret(offered.length);
										onType?.();
										return;
									}
									if (open && event.key === "Escape") {
										event.preventDefault();
										setDismissed(open.start);
										return;
									}
									const chord = event.ctrlKey || event.metaKey;
									if (
										event.key === "Enter" &&
										!event.nativeEvent.isComposing &&
										(chord || (getPrefs().sendWithEnter && !event.shiftKey))
									) {
										event.preventDefault();
										send();
									}
								}}
							/>
						</div>
					</div>
				</div>
				<div className="kb-composer__leading">
					<Menu
						label="Composer actions"
						side="top"
						trigger={
							<button
								type="button"
								className="kb-composer-button"
								aria-label="Composer actions"
								data-ref="composer-actions"
							>
								<BarGlyph name="plus" />
							</button>
						}
					>
						<MenuItem icon={<Paperclip size={14} />} onSelect={() => fileInput.current?.click()}>
							Attach files
						</MenuItem>
						{onTeach && (
							<MenuItem icon={<RecordMark />} onSelect={onTeach}>
								Teach a task
							</MenuItem>
						)}
					</Menu>
					<input
						ref={fileInput}
						type="file"
						multiple
						hidden
						onChange={(event) => {
							addFiles(event.target.files);
							event.target.value = "";
						}}
					/>
				</div>
				<div ref={trailing} className="kb-composer__trailing" data-glyph-swap={swapped || undefined}>
					{model && <span className="kb-composer__model">{model}</span>}
					{listening ? (
						<>
							<button
								type="button"
								className="kb-composer-button kb-composer-button--quiet"
								aria-label="Discard dictation"
								title="Cancel (Esc)"
								data-ref="dictation-discard"
								disabled={dictation.phase === "finishing"}
								onClick={dictation.cancel}
							>
								<X size={14} strokeWidth={2} />
							</button>
							<button
								type="button"
								className="kb-composer-button kb-composer-button--ink"
								aria-label="Stop dictation"
								title={`Done (${dictationShortcut()})`}
								data-ref="dictation-done"
								disabled={dictation.phase === "finishing"}
								onClick={() => void dictation.finish()}
							>
								<Check size={14} strokeWidth={2} className="kb-composer-glyph" />
							</button>
						</>
					) : (
						<>
							{dictation.available && (running || filled || onCall) && (
								<MicButton quiet onClick={() => void dictation.start()} />
							)}
							{running ? (
								<button
									type="button"
									className="kb-composer-button kb-composer-button--primary"
									aria-label="Stop"
									onClick={onStop}
								>
									<span aria-hidden className="kb-composer-glyph kb-composer-stop" />
								</button>
							) : onCall && !filled ? (
								<button
									type="button"
									className="kb-composer-button kb-composer-button--primary"
									aria-label="Voice call"
									title="Talk with the bot out loud"
									data-ref="call-start"
									onClick={onCall}
								>
									<WaveGlyph className="kb-composer-glyph" />
								</button>
							) : dictation.available && !filled ? (
								<MicButton onClick={() => void dictation.start()} />
							) : (
								<button
									type="submit"
									className="kb-composer-button kb-composer-button--primary"
									aria-label="Send"
									disabled={!filled}
									data-ref="send"
									data-composer-send=""
								>
									<BarGlyph name="arrow-up" className="kb-composer-glyph" />
								</button>
							)}
						</>
					)}
				</div>
			</form>
		</div>
	);
}

export function findTrigger(text: string, caret: number): Trigger | undefined {
	const before = text.slice(0, caret);
	const mention = /(^|\s)@([^\s@]*)$/.exec(before);
	if (mention) return { char: "@", start: before.length - mention[2]!.length - 1, query: mention[2]! };
	const skill = /(^|\s)\/([^\s/]*)$/.exec(before);
	if (skill) return { char: "/", start: before.length - skill[2]!.length - 1, query: skill[2]! };
	return undefined;
}

export const LARGE_PASTE = 4_000;

const NONE_MISSING: readonly string[] = [];

function withPaste(files: File[], paste: { text: string } | undefined): File[] {
	if (!paste) return files;
	return [...files, new File([paste.text], `pasted-${files.length + 1}.txt`, { type: "text/plain" })];
}

function Chip({
	label,
	icon,
	onRemove,
	testId,
}: {
	label: string;
	icon?: ReactNode;
	onRemove: () => void;
	testId?: string;
}) {
	return (
		<span className="kb-chip" data-testid={testId}>
			{icon}
			<span className="kb-chip__label">{label}</span>
			<button type="button" className="kb-chip__remove" aria-label={`Remove ${label}`} onClick={onRemove}>
				<X size={12} />
			</button>
		</span>
	);
}

function ReplyPill({ reply, onCancel }: { reply: { id: string; text: string }; onCancel: () => void }) {
	return (
		<div className="kb-reply-pill" data-ref="reply-pill">
			<button
				type="button"
				className="kb-reply-pill__quote"
				aria-label="Jump to replied message"
				onClick={() =>
					document.querySelector(`[data-entry="${CSS.escape(reply.id)}"]`)?.scrollIntoView({ block: "center" })
				}
			>
				<span className="kb-reply-pill__label">{reply.text}</span>
			</button>
			<button type="button" className="kb-reply-pill__cancel" aria-label="Cancel reply" onClick={onCancel}>
				<X size={12} strokeWidth={1.75} />
			</button>
		</div>
	);
}

function MicButton({ quiet, onClick }: { quiet?: boolean; onClick: () => void }) {
	return (
		<button
			type="button"
			className={`kb-composer-button ${quiet ? "kb-composer-button--quiet" : "kb-composer-button--primary"}`}
			aria-label="Start dictation"
			title={`Talk to type (${dictationShortcut()})`}
			data-ref="dictation-start"
			onClick={onClick}
		>
			<BarGlyph name="mic" className={quiet ? undefined : "kb-composer-glyph"} />
		</button>
	);
}
