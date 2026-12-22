// clear of the toolbar and lifted above any control along the foot of the window. Dialogs and sheets
// live in the browser's top layer, so the island gets a top-layer host of its own, raised over them for each notice.
import type { Bot } from "@heygofer/protocol";
import { createContext, type ReactNode, useCallback, useContext, useRef, useState } from "react";
import { useAnimationFrame, useLayoutChanges, useLayoutMeasure } from "../framework/hooks.ts";
import { usePopoverHost } from "../framework/layer.tsx";
import { createPortal } from "react-dom";
import { type SileoOptions, sileo, Toaster } from "sileo";
import { BotAvatar } from "./avatar/BotAvatar.tsx";
import type { AvatarState } from "./avatar/BotAvatarView.tsx";
import { Check, CircleAlert, Info, X } from "./icons/index.ts";

export type ToastTone = "success" | "error" | "warning" | "info";

export interface ToastMessage {
	text: string;
	detail?: string;
	tone?: ToastTone;
	bot?: Bot;
	mood?: AvatarState;
	action?: { label: string; onAction: () => void };
	lasting?: boolean;
}

const ICONS: Record<ToastTone, ReactNode> = {
	success: <Check size={16} strokeWidth={2.4} />,
	error: <X size={16} strokeWidth={2.4} />,
	warning: <CircleAlert size={16} />,
	info: <Info size={16} />,
};

const MOODS: Record<ToastTone, AvatarState> = {
	success: "finished",
	error: "sad",
	warning: "surprised",
	info: "notifying",
};

const DURATION_MS = 6000;
const ACTION_DURATION_MS = 9000;
const LASTING_MS = 24 * 60 * 60_000;

const ISLAND_WIDTH = 350;
const PADDING = 12;
const GAP = 12;

const ToastContext = createContext<(message: ToastMessage) => void>(() => undefined);

export function useToast(): (message: ToastMessage) => void {
	return useContext(ToastContext);
}

export function ToastProvider({ children }: { children: ReactNode }) {
	const [spoken, setSpoken] = useState("");
	const [saying, setSaying] = useState<string>();
	const [showing, setShowing] = useState(false);
	const host = usePopoverHost("kb-layer kb-toast-layer", (element) => {
		// The island's own markup: the screen reader hears the notice once, from the status line below, not again from
		// the island's live region or its drawing.
		const observer = new MutationObserver(() => {
			for (const node of element.querySelectorAll("[data-sileo-viewport][aria-live]"))
				node.removeAttribute("aria-live");
			for (const node of element.querySelectorAll("[data-sileo-canvas]:not([aria-hidden])"))
				node.setAttribute("aria-hidden", "true");
			const now = element.querySelector("[data-sileo-toast]") !== null;
			setShowing(now);
			if (!now && element.matches(":popover-open")) element.hidePopover?.();
		});
		observer.observe(element, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-exiting"] });
		return () => observer.disconnect();
	});
	useLayoutChanges(() => host && place(host), showing);
	useAnimationFrame(() => {
		setSpoken(saying ?? "");
		setSaying(undefined);
		return false;
	}, saying !== undefined);

	const slot = useRef(0);
	const left = useRef(new WeakSet<Element>());
	const present = (message: ToastMessage) => {
		const tone = message.tone ?? "info";
		const leaving = [...(host?.querySelectorAll("[data-sileo-toast][data-exiting=true]") ?? [])];
		if (leaving.some((notice) => !left.current.has(notice))) slot.current++;
		for (const notice of leaving) left.current.add(notice);
		if (host) {
			place(host);
			// The top layer stacks in the order things were shown: showing the host again puts it over a dialog or sheet
			// that opened after it.
			if (host.matches(":popover-open")) host.hidePopover?.();
			host.showPopover?.();
		}
		const options: SileoOptions & { id: string } = {
			id: `kb-${slot.current}`,
			title: message.text,
			description: message.detail,
			icon: message.bot ? (
				<BotAvatar
					bot={message.bot}
					state={message.mood ?? MOODS[tone]}
					size={24}
					isInteractive={false}
					isFollowingPointer={false}
				/>
			) : (
				ICONS[tone]
			),
			styles: message.bot ? { badge: "kb-toast__face" } : undefined,
			duration: message.lasting ? LASTING_MS : message.action ? ACTION_DURATION_MS : DURATION_MS,
			...(message.lasting ? { autopilot: { collapse: LASTING_MS } } : {}),
		};
		const action = message.action;
		if (action)
			options.button = {
				title: action.label,
				onClick: () => {
					action.onAction();
					sileo.dismiss(id);
				},
			};
		const id = sileo[tone](options);
		// Cleared first, so the same words twice are still read out.
		setSpoken("");
		setSaying(message.detail ? `${message.text}. ${message.detail}` : message.text);
	};

	const queued = useRef<ToastMessage[]>([]);
	const [asked, setAsked] = useState(0);
	const show = useCallback((message: ToastMessage) => {
		queued.current.push(message);
		setAsked((count) => count + 1);
	}, []);
	useLayoutMeasure(host, () => {
		for (const message of queued.current.splice(0)) present(message);
	}, [asked]);

	const island = <Toaster position="bottom-right" />;
	return (
		<ToastContext.Provider value={show}>
			{children}
			{host ? createPortal(island, host) : island}
			<div className="kb-visually-hidden" role="status" aria-live="polite">
				{spoken}
			</div>
		</ToastContext.Provider>
	);
}

function openModal(): Element | null {
	return document.querySelector(".kb-layer:popover-open :is(.kb-dialog, .kb-sheet):not([data-state=closed])");
}

const FOOT_CONTROLS = [
	"[data-ref=composer-dock] .kb-composer",
	".kb-sheet__footer",
	".kb-dialog__footer",
	".kb-computer-full__controls",
];

function place(host: HTMLElement): void {
	const modal = openModal();
	const right = window.innerWidth - PADDING;
	const left = right - Math.min(ISLAND_WIDTH, window.innerWidth - 2 * PADDING);
	let bottom = 0;
	for (const element of document.querySelectorAll(FOOT_CONTROLS.join(", "))) {
		if (modal && !element.closest(".kb-layer")) continue;
		const rect = visible(element);
		if (!rect || rect.right < left || rect.left > right || rect.top < window.innerHeight / 2) continue;
		bottom = Math.max(bottom, Math.round(window.innerHeight - rect.top + GAP - PADDING));
	}
	host.style.setProperty("--kb-toast-bottom", `${bottom}px`);
}

function visible(element: Element | null): DOMRect | undefined {
	const rect = element?.getBoundingClientRect();
	return rect && rect.width > 0 && rect.height > 0 ? rect : undefined;
}
