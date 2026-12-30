import { type ReactNode, useRef, useState } from "react";
import { Button } from "./Button.tsx";
import { Dialog } from "./Dialog.tsx";

export function DiscardChanges({
	children,
	onDiscard,
	onClose,
}: {
	children: ReactNode;
	onDiscard: () => void;
	onClose: () => void;
}) {
	return (
		<Confirm
			title="Discard your changes?"
			action="Discard"
			pending="Closing…"
			danger
			onConfirm={async () => onDiscard()}
			onClose={onClose}
		>
			{children}
		</Confirm>
	);
}

export function Confirm({
	title,
	action,
	pending,
	keep = "Cancel",
	danger,
	onConfirm,
	onClose,
	children,
}: {
	title: string;
	action: string;
	pending: string;
	keep?: string;
	danger?: boolean;
	onConfirm: () => Promise<unknown>;
	onClose: () => void;
	children: ReactNode;
}) {
	const [busy, setBusy] = useState(false);
	const cancel = useRef<HTMLButtonElement>(null);
	const [problem, setProblem] = useState<string>();
	const confirm = async () => {
		setBusy(true);
		setProblem(undefined);
		try {
			await onConfirm();
			onClose();
		} catch (cause) {
			setProblem(cause instanceof Error ? cause.message : "That did not work. Try again.");
			setBusy(false);
		}
	};
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !busy && onClose()}
			title={title}
			width={420}
			onOpenAutoFocus={(event) => {
				event.preventDefault();
				cancel.current?.focus();
			}}
			footer={
				<>
					<Button ref={cancel} variant="secondary" disabled={busy} onClick={onClose}>
						{keep}
					</Button>
					<Button
						variant={danger ? "secondary" : "primary"}
						className={danger ? "kb-button--danger" : undefined}
						disabled={busy}
						onClick={() => void confirm()}
					>
						{busy ? pending : action}
					</Button>
				</>
			}
		>
			<div className="kb-dialog__body kb-settings">
				<p className="kb-clear-chat__text">{children}</p>
				{problem && (
					<p className="kb-server-status" data-state="error" role="alert">
						{problem}
					</p>
				)}
			</div>
		</Dialog>
	);
}
