import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";

const LayerContext = createContext<HTMLElement | undefined>(undefined);

export const LayerProvider = LayerContext.Provider;

export function useLayer(): HTMLElement | undefined {
	return useContext(LayerContext);
}

export function usePopoverHost(
	className: string,
	setup?: (element: HTMLDivElement) => void | (() => void),
): HTMLDivElement | undefined {
	const [host, setHost] = useState<HTMLDivElement>();
	const first = useRef(setup);
	useLayoutEffect(() => {
		const element = document.createElement("div");
		element.className = className;
		element.setAttribute("popover", "manual");
		document.body.append(element);
		// oxlint-disable-next-line react/set-state-in-effect -- the element is handed out only once it is in the body, so content never lays out detached
		setHost(element);
		const cleanup = first.current?.(element);
		return () => {
			cleanup?.();
			element.remove();
		};
	}, [className]);
	return host;
}

export function useTopLayer(open: boolean): HTMLDivElement | undefined {
	const host = usePopoverHost("kb-layer");
	const [waits, setWaits] = useState(useLayer() !== undefined);
	useEffect(() => {
		// oxlint-disable-next-line react/set-state-in-effect -- a dialog that opens together with the one under it waits until that one has hidden the rest of the page
		setWaits(false);
	}, []);
	useLayoutEffect(() => {
		if (!host?.showPopover || waits) return;
		const shown = host.matches(":popover-open");
		if (open && !shown) {
			host.removeAttribute("aria-hidden");
			host.showPopover();
		}
		if (open || !shown) return;
		if (host.childElementCount === 0) {
			host.hidePopover();
			return;
		}
		const unmounted = new MutationObserver(() => {
			if (host.childElementCount > 0) return;
			unmounted.disconnect();
			host.hidePopover();
		});
		unmounted.observe(host, { childList: true });
		return () => unmounted.disconnect();
	}, [open, host, waits]);
	return waits ? undefined : host;
}
