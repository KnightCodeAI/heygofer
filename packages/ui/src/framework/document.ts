import { useEffect, useSyncExternalStore } from "react";
import { applyThemePreference } from "./theme.ts";

// Chromium no longer restyles a scrollbar on its box's :hover, but does on an attribute change: the boxes under the
// pointer carry data-scroll-hover, and primitives.css shows their thumbs (the measured hover-only scrollbar).

export function trackScrollHover(doc: Document = document): () => void {
	let marked: Element[] = [];
	const mark = (target: EventTarget | null) => {
		const next: Element[] = [];
		for (let el = target instanceof Element ? target : null; el; el = el.parentElement)
			if (el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth) next.push(el);
		for (const el of marked) if (!next.includes(el)) el.removeAttribute("data-scroll-hover");
		for (const el of next) el.setAttribute("data-scroll-hover", "");
		marked = next;
	};
	const over = (event: PointerEvent) => mark(event.target);
	const out = (event: PointerEvent) => event.relatedTarget === null && mark(null);
	doc.addEventListener("pointerover", over);
	doc.addEventListener("pointerout", out);
	return () => {
		doc.removeEventListener("pointerover", over);
		doc.removeEventListener("pointerout", out);
		mark(null);
	};
}

export function useScrollHover(): void {
	useEffect(() => trackScrollHover(), []);
}

let lastInput: "pointer" | "keyboard" | undefined;

/** Marks the focused element with `data-kb-pointed` while the last input was a pointer. Programmatic focus restoration
 * can match :focus-visible after a mouse click, especially on a fresh page; tracking input on the document lets chat
 * controls and portalled menus share one fallback-ring policy. The mark is not on the root: there, each change made the
 * browser style the whole page again. */
export function useInputModality(): void {
	useEffect(() => {
		const mark = (element: EventTarget | null, on: boolean) => {
			if (element instanceof Element) element.toggleAttribute("data-kb-pointed", on);
		};
		const pointer = () => {
			lastInput = "pointer";
			mark(document.activeElement, true);
		};
		const keyboard = (event: KeyboardEvent) => {
			if (event.metaKey || event.altKey || event.ctrlKey) return;
			lastInput = "keyboard";
			mark(document.activeElement, false);
		};
		const focus = (event: FocusEvent) => mark(event.target, lastInput === "pointer");
		const blur = (event: FocusEvent) => mark(event.target, false);
		document.addEventListener("pointerdown", pointer, true);
		document.addEventListener("keydown", keyboard, true);
		document.addEventListener("focusin", focus, true);
		document.addEventListener("focusout", blur, true);
		return () => {
			document.removeEventListener("pointerdown", pointer, true);
			document.removeEventListener("keydown", keyboard, true);
			document.removeEventListener("focusin", focus, true);
			document.removeEventListener("focusout", blur, true);
			mark(document.activeElement, false);
			lastInput = undefined;
		};
	}, []);
}

export function openOnlyByKeyboard(event: { currentTarget: Element; preventDefault: () => void }): void {
	if (lastInput ? lastInput !== "keyboard" : !event.currentTarget.matches(":focus-visible")) event.preventDefault();
}

export function useThemeOnPage(owned: boolean): void {
	useEffect(() => {
		if (owned) applyThemePreference();
	}, [owned]);
}

export function usePageVisible(): boolean {
	return useSyncExternalStore(
		(onChange) => {
			document.addEventListener("visibilitychange", onChange);
			return () => document.removeEventListener("visibilitychange", onChange);
		},
		() => !document.hidden,
		() => false,
	);
}

export function useAppBadge(count: number): void {
	useEffect(() => {
		const badge = navigator as Navigator & {
			setAppBadge?: (count?: number) => Promise<void>;
			clearAppBadge?: () => Promise<void>;
		};
		void (count > 0 ? badge.setAppBadge?.(count) : badge.clearAppBadge?.())?.catch(() => undefined);
	}, [count]);
}
