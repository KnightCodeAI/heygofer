import { X } from "./icons/index.ts";
import { Dialog as DialogPrimitive } from "radix-ui";
import type { CSSProperties, ReactNode } from "react";
import { cx } from "./cx.ts";
import { IconButton } from "./IconButton.tsx";
import { closeTopEscapeLayer, useEscapeLayer } from "../framework/escape.ts";
import { LayerProvider, useTopLayer } from "../framework/layer.tsx";
import { useReturnFocus } from "../framework/return-focus.ts";

export interface SheetProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	title: string;
	subtitle?: ReactNode;
	footer?: ReactNode;
	children: ReactNode;
	width?: number;
	className?: string;
	dataRef?: string;
}

export function Sheet({
	open,
	onOpenChange,
	title,
	subtitle,
	footer,
	children,
	width = 560,
	className,
	dataRef,
}: SheetProps) {
	const layer = useTopLayer(open);
	const returnFocus = useReturnFocus(open, layer);
	useEscapeLayer(() => onOpenChange(false), open);
	return (
		<DialogPrimitive.Root open={open && layer !== undefined} onOpenChange={onOpenChange}>
			<DialogPrimitive.Portal container={layer}>
				<DialogPrimitive.Overlay className="kb-sheet-scrim" />
				<DialogPrimitive.Content
					className={cx("kb-sheet", className)}
					style={{ "--kb-sheet-width": `${width}px` } as CSSProperties}
					data-ref={dataRef}
					aria-describedby={undefined}
					onCloseAutoFocus={returnFocus}
					onEscapeKeyDown={(event) => {
						event.preventDefault();
						closeTopEscapeLayer(event);
					}}
					onInteractOutside={(event) => {
						if ((event.target as Element | null)?.closest?.(".kb-toast-layer")) event.preventDefault();
					}}
					onOpenAutoFocus={(event) => {
						event.preventDefault();
						(event.currentTarget as HTMLElement | null)?.focus();
					}}
				>
					<header className="kb-sheet__header">
						<div className="kb-sheet__heading">
							<DialogPrimitive.Title className="kb-sheet__title">{title}</DialogPrimitive.Title>
							{subtitle && <p className="kb-sheet__subtitle">{subtitle}</p>}
						</div>
						<DialogPrimitive.Close asChild>
							<IconButton
								className="kb-sheet__close"
								label="Close"
								icon={<X size={16} strokeWidth={1.75} />}
								variant="ghost"
								size={32}
								tooltip={false}
							/>
						</DialogPrimitive.Close>
					</header>
					<LayerProvider value={layer}>
						<div className="kb-sheet__body">{children}</div>
						{footer && <footer className="kb-sheet__footer">{footer}</footer>}
					</LayerProvider>
				</DialogPrimitive.Content>
			</DialogPrimitive.Portal>
		</DialogPrimitive.Root>
	);
}
