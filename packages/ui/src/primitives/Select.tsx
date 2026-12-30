import { ChevronDown } from "./icons/index.ts";
import { Select as SelectPrimitive } from "radix-ui";
import { useState } from "react";
import { cx } from "./cx.ts";
import { pageWindow } from "../framework/hooks.ts";
import { useLayer } from "../framework/layer.tsx";

export interface SelectOption {
	value: string;
	label: string;
}

export interface SelectProps {
	value: string;
	onValueChange: (value: string) => void;
	options: SelectOption[];
	label: string;
	className?: string;
	disabled?: boolean;
	dataRef?: string;
	onCloseAutoFocus?: (event: Event) => void;
}

export function Select({
	value,
	onValueChange,
	options,
	label,
	className,
	disabled,
	dataRef,
	onCloseAutoFocus,
}: SelectProps) {
	const layer = useLayer();
	const [open, setOpen] = useState(false);
	const change = (next: boolean) => {
		if (!next && pageWindow?.event?.type === "resize") return;
		setOpen(next);
	};
	return (
		<SelectPrimitive.Root
			value={value}
			onValueChange={onValueChange}
			disabled={disabled}
			open={open}
			onOpenChange={change}
		>
			<SelectPrimitive.Trigger className={cx("kb-select__trigger", className)} aria-label={label} data-ref={dataRef}>
				<SelectPrimitive.Value />
				<SelectPrimitive.Icon className="kb-select__icon">
					<ChevronDown size={10} strokeWidth={2} />
				</SelectPrimitive.Icon>
			</SelectPrimitive.Trigger>
			<SelectPrimitive.Portal container={layer}>
				<SelectPrimitive.Content
					className="kb-floating kb-select__content"
					position="popper"
					align="end"
					sideOffset={4}
					collisionPadding={8}
					onCloseAutoFocus={onCloseAutoFocus}
				>
					<SelectPrimitive.Viewport className="kb-select__viewport">
						{options.map((option) => (
							<SelectPrimitive.Item key={option.value} value={option.value} className="kb-menu__item">
								<SelectPrimitive.ItemText>{option.label}</SelectPrimitive.ItemText>
							</SelectPrimitive.Item>
						))}
					</SelectPrimitive.Viewport>
				</SelectPrimitive.Content>
			</SelectPrimitive.Portal>
		</SelectPrimitive.Root>
	);
}
