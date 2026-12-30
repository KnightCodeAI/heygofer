import { X } from "./icons/index.ts";
import { Dialog as DialogPrimitive } from "radix-ui";
import type { CSSProperties, ReactNode } from "react";
import { cx } from "./cx.ts";
import { IconButton } from "./IconButton.tsx";
import { closeTopEscapeLayer, useEscapeLayer } from "../framework/escape.ts";
import { LayerProvider, useTopLayer } from "../framework/layer.tsx";
import { useReturnFocus } from "../framework/return-focus.ts";

export interface DialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	title: string;
	bare?: boolean;
	footer?: ReactNode;
	children: ReactNode;
	width?: number;
	height?: number;
	className?: string;
	dataRef?: string;
	onOpenAutoFocus?: (event: Event) => void;
	focusNext?: () => HTMLElement | null | undefined;
	closeSize?: 28 | 32;
}

export function Dialog({
	open,
	onOpenChange,
	title,
	bare,
	footer,
	children,
	width,
	height,
	className,
	dataRef,
	onOpenAutoFocus,
	focusNext,
	closeSize = 32,
}: DialogProps) {
	const style: CSSProperties = { width, height };
	const layer = useTopLayer(open);
	const returnFocus = useReturnFocus(open, layer);
	useEscapeLayer(() => onOpenChange(false), open);
	return (
		<DialogPrimitive.Root open={open && layer !== undefined} onOpenChange={onOpenChange}>
			<DialogPrimitive.Portal container={layer}>
				<DialogPrimitive.Overlay className="kb-dialog-scrim" />
				<DialogPrimitive.Content
					className={cx("kb-dialog", className)}
					style={style}
					data-ref={dataRef}
					aria-describedby={undefined}
					onCloseAutoFocus={(event) => {
						focusNext?.()?.focus();
						returnFocus(event);
					}}
					onEscapeKeyDown={(event) => {
						event.preventDefault();
						closeTopEscapeLayer(event);
					}}
					onInteractOutside={(event) => {
						if ((event.target as Element | null)?.closest?.(".kb-toast-layer")) event.preventDefault();
					}}
					onOpenAutoFocus={
						onOpenAutoFocus ??
						((event) => {
							event.preventDefault();
							(event.currentTarget as HTMLElement | null)?.focus();
						})
					}
				>
					{bare ? (
						<DialogPrimitive.Title className="kb-visually-hidden">{title}</DialogPrimitive.Title>
					) : (
						<header className="kb-dialog__header">
							<DialogPrimitive.Title className="kb-dialog__title" data-ref="dialog-title">
								{title}
							</DialogPrimitive.Title>
						</header>
					)}
					<DialogPrimitive.Close asChild>
						<IconButton
							className="kb-dialog__close"
							label="Close dialog"
							icon={<X size={14} strokeWidth={1.75} />}
							variant="ghost"
							size={closeSize}
							tooltip={false}
							data-ref="dialog-close panel-close"
						/>
					</DialogPrimitive.Close>
					<LayerProvider value={layer}>
						{children}
						{footer && <footer className="kb-dialog__footer">{footer}</footer>}
					</LayerProvider>
				</DialogPrimitive.Content>
			</DialogPrimitive.Portal>
		</DialogPrimitive.Root>
	);
}
