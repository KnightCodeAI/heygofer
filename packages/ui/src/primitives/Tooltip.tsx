import { Tooltip as TooltipPrimitive } from "radix-ui";
import { type ReactElement, type ReactNode, useState } from "react";
import { cx } from "./cx.ts";
import { openOnlyByKeyboard } from "../framework/document.ts";
import { useLayer } from "../framework/layer.tsx";

export interface TooltipProps {
	content: ReactNode;
	children: ReactElement;
	side?: "top" | "right" | "bottom" | "left";
	className?: string;
}

export function Tooltip({ content, children, side = "bottom", className }: TooltipProps) {
	const layer = useLayer();
	const [open, setOpen] = useState(false);
	return (
		<TooltipPrimitive.Provider delayDuration={400} skipDelayDuration={200}>
			<TooltipPrimitive.Root open={open} onOpenChange={setOpen}>
				<TooltipPrimitive.Trigger asChild onFocus={openOnlyByKeyboard}>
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
