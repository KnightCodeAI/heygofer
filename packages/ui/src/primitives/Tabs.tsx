import { Tabs as TabsPrimitive } from "radix-ui";
import { type ReactNode, type RefObject, useRef } from "react";
import { useLayoutMeasure, useResizeObserver } from "../framework/hooks.ts";
import { cx } from "./cx.ts";

export interface TabItem {
	value: string;
	label: ReactNode;
	content?: ReactNode;
	disabled?: boolean;
}

export interface TabsProps {
	items: TabItem[];
	value: string;
	onValueChange: (value: string) => void;
	label: string;
	size?: "sm" | "md";
	className?: string;
	listClassName?: string;
	refs?: { list?: string; active?: string; inactive?: string };
}

function measurePill(el: HTMLElement) {
	const tab = el.querySelector<HTMLElement>(':scope > [role="tab"][data-state="active"]');
	if (!tab) return;
	el.style.setProperty("--kb-tab-left", `${tab.offsetLeft}px`);
	el.style.setProperty("--kb-tab-top", `${tab.offsetTop}px`);
	el.style.setProperty("--kb-tab-width", `${tab.offsetWidth}px`);
	el.style.setProperty("--kb-tab-height", `${tab.offsetHeight}px`);
	el.dataset.measured = "";
}

function useSlidingPill(list: RefObject<HTMLDivElement | null>, value: string) {
	useLayoutMeasure(list, measurePill, [value]);
	useResizeObserver(list, (entry) => measurePill(entry.target as HTMLElement));
}

export function Tabs({ items, value, onValueChange, label, size = "sm", className, listClassName, refs }: TabsProps) {
	const list = useRef<HTMLDivElement>(null);
	useSlidingPill(list, value);
	const tabClass = cx("kb-tabs__tab", size === "md" && "kb-tabs__tab--md");
	return (
		<TabsPrimitive.Root className={className} value={value} onValueChange={onValueChange}>
			<TabsPrimitive.List
				ref={list}
				className={cx("kb-tabs__list", "kb-tabs__list--sliding", listClassName)}
				aria-label={label}
				data-ref={refs?.list}
			>
				<span className="kb-tabs__indicator" aria-hidden />
				{items.map((item) => (
					<TabsPrimitive.Trigger
						key={item.value}
						value={item.value}
						disabled={item.disabled}
						data-ref={item.value === value ? refs?.active : refs?.inactive}
						className={tabClass}
					>
						{item.label}
					</TabsPrimitive.Trigger>
				))}
				<span className="kb-tabs__overlay" aria-hidden>
					{items.map((item) => (
						<span key={item.value} className={tabClass}>
							{item.label}
						</span>
					))}
				</span>
			</TabsPrimitive.List>
			{items.map(
				(item) =>
					item.content !== undefined && (
						<TabsPrimitive.Content key={item.value} value={item.value}>
							{item.content}
						</TabsPrimitive.Content>
					),
			)}
		</TabsPrimitive.Root>
	);
}
