import { type RefObject, useState, useRef } from "react";
import { createPortal } from "react-dom";
import { Quote } from "../../primitives/icons/index.ts";
import { useLayer } from "../../framework/layer.tsx";
import { useEventListener, pageDocument } from "../../framework/hooks.ts";

type Shown = { id: string; text: string; x: number; y: number; below: boolean };

export function SelectionQuote({
	scroller,
	onQuote,
}: {
	scroller: RefObject<HTMLDivElement | null>;
	onQuote: (text: string, entryId: string) => void;
}) {
	const layer = useLayer();
	const [shown, setShown] = useState<Shown>();
	const dragging = useRef(false);
	const update = () => setShown(dragging.current ? undefined : measure(scroller.current));
	useEventListener(pageDocument, "selectionchange", update);
	useEventListener(scroller, "pointerdown", () => {
		dragging.current = true;
		setShown(undefined);
	});
	useEventListener(pageDocument, "pointerup", () => {
		dragging.current = false;
		update();
	});
	useEventListener(scroller, "scroll", update, { passive: true });
	if (!shown) return null;
	return createPortal(
		<button
			type="button"
			className="kb-floating kb-selection-quote"
			data-ref="selection-quote"
			data-below={shown.below ? "" : undefined}
			style={{ left: shown.x, top: shown.y }}
			// Keeps the selection: pressing a button would otherwise collapse it before the click.
			onPointerDown={(event) => event.preventDefault()}
			onClick={() => {
				onQuote(shown.text, shown.id);
				window.getSelection()?.removeAllRanges();
				setShown(undefined);
			}}
		>
			<Quote size={14} strokeWidth={1.75} />
			Quote
		</button>,
		layer ?? document.body,
	);
}

const TOP_CLEARANCE = 96;

export function bubbleOf(selection: Selection): { id: string; range: Range } | undefined {
	if (selection.isCollapsed || selection.rangeCount === 0) return undefined;
	const range = selection.getRangeAt(0);
	const common = range.commonAncestorContainer;
	const bubble = (common.nodeType === Node.ELEMENT_NODE ? (common as Element) : common.parentElement)?.closest(
		'[data-ref="message"]',
	);
	const id = bubble?.closest<HTMLElement>("[data-entry]")?.dataset.entry;
	return id ? { id, range } : undefined;
}

function measure(scroller: HTMLDivElement | null): Shown | undefined {
	const selection = window.getSelection();
	const text = selection?.toString().trim();
	const bubble = selection && bubbleOf(selection);
	if (!text || !bubble || !scroller?.contains(bubble.range.commonAncestorContainer)) return undefined;
	const { id, range } = bubble;
	const rect = range.getBoundingClientRect();
	// Touch screens put their own copy menu above the selection; ours goes under it there, and when the top is covered.
	const below = matchMedia("(pointer: coarse)").matches || rect.top < TOP_CLEARANCE;
	const x = Math.min(Math.max(rect.left + rect.width / 2, 48), window.innerWidth - 48);
	return { id, text, x, y: below ? rect.bottom : rect.top, below };
}
