import { Tooltip as TooltipPrimitive } from "radix-ui";
import type { ReactElement, ReactNode } from "react";
import { cx } from "./cx.ts";
import { useLayer } from "../framework/layer.tsx";

export interface TooltipProps {
	content: ReactNode;
	children: ReactElement;
	side?: "top" | "right" | "bottom" | "left";
	className?: string;
}

export function Tooltip({ content, children, side = "bottom", className }: TooltipProps) {
	const layer = useLayer();
	return (
		<TooltipPrimitive.Provider delayDuration={400} skipDelayDuration={200}>
			<TooltipPrimitive.Root>
				<TooltipPrimitive.Trigger
					asChild
					onFocus={(event) => {
						if (!event.currentTarget.matches(":focus-visible")) event.preventDefault();
					}}
				>
					{children}
				</TooltipPrimitive.Trigger>
				<TooltipPrimitive.Portal container={layer}>
					<TooltipPrimitive.Content
						className={cx("kb-tooltip", className)}
						side={side}
						sideOffset={8}
						collisionPadding={8}
						data-ref="tooltip"
					>
						{content}
					</TooltipPrimitive.Content>
				</TooltipPrimitive.Portal>
			</TooltipPrimitive.Root>
		</TooltipPrimitive.Provider>
	);
}
