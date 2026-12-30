import { useLayoutEffect, useRef } from "react";

export function useReturnFocus(open: boolean): (event: Event) => void {
	const openers = useRef<HTMLElement[]>([]);
	useLayoutEffect(() => {
		if (open) openers.current = openersOf(document.activeElement);
	}, [open]);
	return (event) => {
		event.preventDefault();
		if ((event.currentTarget as HTMLElement | null)?.isConnected) return;
		if (document.activeElement && document.activeElement !== document.body) return;
		openers.current.find((element) => element.isConnected)?.focus({ preventScroll: true });
	};
}

function openersOf(focused: Element | null): HTMLElement[] {
	const found: HTMLElement[] = [];
	let element = focused;
	while (element instanceof HTMLElement && element !== document.body && !found.includes(element)) {
		found.push(element);
		const floating = element.closest("[data-radix-popper-content-wrapper]")?.firstElementChild;
		element = floating
			? (document.getElementById(floating.getAttribute("aria-labelledby") ?? "") ??
				document.querySelector(`[aria-controls="${CSS.escape(floating.id)}"]`))
			: null;
	}
	return found;
}
