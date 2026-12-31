import { ChevronRight } from "./icons/index.ts";
import { DropdownMenu } from "radix-ui";
import { createContext, type ReactElement, type ReactNode, type RefObject, useContext, useRef } from "react";
import { cx } from "./cx.ts";
import { useLayer } from "../framework/layer.tsx";

const OpensView = createContext<RefObject<(() => void) | undefined> | null>(null);

export interface MenuProps {
	trigger: ReactElement;
	children: ReactNode;
	align?: "start" | "center" | "end";
	side?: "top" | "right" | "bottom" | "left";
	label?: string;
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
	className?: string;
	onCloseAutoFocus?: (event: Event) => void;
}

export function Menu({
	trigger,
	children,
	align = "start",
	side = "bottom",
	label,
	open,
	onOpenChange,
	className,
	onCloseAutoFocus,
}: MenuProps) {
	const layer = useLayer();
	const chosenRef = useRef<() => void>(undefined);
	const triggerRef = useRef<HTMLButtonElement>(null);
	return (
		<DropdownMenu.Root open={open} onOpenChange={onOpenChange}>
			<DropdownMenu.Trigger asChild ref={triggerRef}>
				{trigger}
			</DropdownMenu.Trigger>
			<DropdownMenu.Portal container={layer}>
				<DropdownMenu.Content
					aria-label={label}
					className={cx("kb-floating", "kb-menu", className)}
					align={align}
					side={side}
					sideOffset={4}
					collisionPadding={8}
					onCloseAutoFocus={(event) => {
						const chosen = chosenRef.current;
						if (chosen) {
							chosenRef.current = undefined;
							event.preventDefault();
							triggerRef.current?.focus({ preventScroll: true });
							chosen();
						}
						onCloseAutoFocus?.(event);
					}}
				>
					<OpensView.Provider value={chosenRef}>{children}</OpensView.Provider>
				</DropdownMenu.Content>
			</DropdownMenu.Portal>
		</DropdownMenu.Root>
	);
}

export interface MenuItemProps {
	children: ReactNode;
	icon?: ReactNode;
	hint?: ReactNode;
	onSelect?: () => void;
	disabled?: boolean;
	danger?: boolean;
	opensView?: boolean;
}

export function MenuItem({ children, icon, hint, onSelect, disabled, danger, opensView }: MenuItemProps) {
	const chosenRef = useContext(OpensView);
	return (
		<DropdownMenu.Item
			className={cx("kb-menu__item", danger && "kb-menu__item--danger")}
			onSelect={() => {
				if (opensView && chosenRef && onSelect) chosenRef.current = onSelect;
				else onSelect?.();
			}}
			disabled={disabled}
		>
			{icon && <span className="kb-menu__item-icon">{icon}</span>}
			<span className="kb-menu__item-label">{children}</span>
			{hint && <span className="kb-menu__item-hint">{hint}</span>}
		</DropdownMenu.Item>
	);
}

export function MenuSub({ children, icon, label }: { children: ReactNode; icon?: ReactNode; label: ReactNode }) {
	const layer = useLayer();
	return (
		<DropdownMenu.Sub>
			<DropdownMenu.SubTrigger className="kb-menu__item">
				{icon && <span className="kb-menu__item-icon">{icon}</span>}
				<span className="kb-menu__item-label">{label}</span>
				<span className="kb-menu__item-hint" aria-hidden>
					<ChevronRight size={14} />
				</span>
			</DropdownMenu.SubTrigger>
			<DropdownMenu.Portal container={layer}>
				<DropdownMenu.SubContent className="kb-floating kb-menu" sideOffset={8} alignOffset={-6} collisionPadding={8}>
					{children}
				</DropdownMenu.SubContent>
			</DropdownMenu.Portal>
		</DropdownMenu.Sub>
	);
}

export function MenuSeparator() {
	return <DropdownMenu.Separator className="kb-menu__separator" />;
}
