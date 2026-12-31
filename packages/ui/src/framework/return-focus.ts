import { useLayoutEffect, useRef } from "react";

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
		for (const element of [next?.(), ...openers.current]) {
			if (!element?.isConnected) continue;
			element.focus({ preventScroll: true });
			if (document.activeElement !== document.body) return;
		}
	};
}

function openersOf(focused: Element): HTMLElement[] {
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
