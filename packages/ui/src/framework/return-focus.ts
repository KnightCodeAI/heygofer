import { type RefObject, useLayoutEffect, useRef, useState } from "react";
import { pageDocument } from "./hooks.ts";

const openersIn = new WeakMap<Element, HTMLElement[]>();
let left: HTMLElement[] = [];

export function useReturnFocus(
	open: boolean,
	layer: HTMLElement | undefined,
	next?: () => HTMLElement | null | undefined,
): (event: Event) => void {
	const openers = useRef<HTMLElement[]>([]);
	useLayoutEffect(() => {
		if (!open) return;
		const focused = document.activeElement;
		openers.current = focused && focused !== document.body ? openersOf(focused) : left;
		left = [];
		return () => {
			left = openers.current;
		};
	}, [open]);
	useLayoutEffect(() => {
		if (open && layer) openersIn.set(layer, openers.current);
	}, [open, layer]);
	return (event) => {
		event.preventDefault();
		if ((event.currentTarget as HTMLElement | null)?.isConnected) return;
		left = [];
		if (document.activeElement && document.activeElement !== document.body) return;
		const chosen = next?.();
		if (chosen === null) return;
		for (const element of [chosen, ...openers.current]) {
			if (!element?.isConnected) continue;
			element.focus({ preventScroll: true });
			if (document.activeElement !== document.body) return;
		}
	};
}

export function useViewFocus(view: RefObject<HTMLElement | null>): void {
	const [openers] = useState(() => openersOf(pageDocument?.activeElement ?? null).map(withPlace));
	useLayoutEffect(() => {
		const element = view.current;
		element?.focus({ preventScroll: true });
		return () =>
			queueMicrotask(() => {
				if (element?.isConnected) return;
				if (document.activeElement && document.activeElement !== document.body) return;
				const kept = openers.find(({ element }) => element.isConnected)?.element;
				const opener = kept ?? openers.map(redrawn).find((one) => one);
				opener?.focus({ preventScroll: true });
			});
	}, [view, openers]);
}

type Opener = { element: HTMLElement; entry: string | undefined; place: number };

const entryOf = (element: HTMLElement) => element.closest<HTMLElement>("[data-entry]")?.dataset.entry;

const alike = (element: HTMLElement, entry: string | undefined) =>
	[...document.querySelectorAll<HTMLElement>(element.tagName)].filter(
		(other) =>
			other.className === element.className &&
			other.ariaLabel === element.ariaLabel &&
			other.textContent === element.textContent &&
			entryOf(other) === entry,
	);

function withPlace(element: HTMLElement): Opener {
	const entry = entryOf(element);
	return { element, entry, place: alike(element, entry).indexOf(element) };
}

function redrawn({ element, entry, place }: Opener): HTMLElement | undefined {
	const found = alike(element, entry);
	return found[place] ?? found.at(-1);
}

function openersOf(focused: Element | null): HTMLElement[] {
	const found: HTMLElement[] = [];
	let element: Element | null | undefined = focused;
	while (element instanceof HTMLElement && element !== document.body && !found.includes(element)) {
		found.push(element);
		const floating: Element | null | undefined = element.closest(
			"[data-radix-popper-content-wrapper]",
		)?.firstElementChild;
		element = floating
			? (document.getElementById(floating.getAttribute("aria-labelledby") ?? "") ??
				document.querySelector(`[aria-controls="${CSS.escape(floating.id)}"]`))
			: null;
	}
	const last = found.at(-1);
	const layer = last?.closest(".kb-layer");
	if (!last || !layer) return found;
	const dialog = last.closest<HTMLElement>('[role="dialog"], [role="alertdialog"]');
	return [...found, ...(dialog ? [dialog] : []), ...(openersIn.get(layer) ?? [])];
}
