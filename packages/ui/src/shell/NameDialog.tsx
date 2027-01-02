import { type FormEvent, useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Input } from "../primitives/Input.tsx";

export function NameDialog({
	title,
	label,
	initial = "",
	action,
	onSave,
	onClose,
}: {
	title: string;
	label: string;
	initial?: string;
	action: string;
	onSave: (name: string) => Promise<void>;
	onClose: () => void;
}) {
	const [name, setName] = useState(initial);
	const [busy, setBusy] = useState(false);
	const [problem, setProblem] = useState<string>();
	const trimmed = name.trim();
	const unchanged = trimmed === initial.trim();
	const save = async (event?: FormEvent) => {
		event?.preventDefault();
		if (!trimmed || busy) return;
		if (unchanged) return onClose();
		setBusy(true);
		setProblem(undefined);
		try {
			await onSave(trimmed);
			onClose();
		} catch (cause) {
			setProblem(cause instanceof Error && cause.message ? cause.message : "That did not save. Try again.");
			setBusy(false);
		}
	};
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !busy && onClose()}
			title={title}
			width={380}
			dataRef="name-dialog"
			footer={
				<>
					<Button variant="secondary" disabled={busy} onClick={onClose}>
						Cancel
					</Button>
					<Button variant="primary" disabled={!trimmed || busy} onClick={() => void save()}>
						{action}
					</Button>
				</>
			}
		>
			<form className="kb-dialog__body kb-settings" onSubmit={(event) => void save(event)}>
				<Input
					aria-label={label}
					value={name}
					autoFocus
					maxLength={80}
					onChange={(event) => setName(event.target.value)}
				/>
				{problem && (
					<p className="kb-server-status" data-state="error" role="alert">
						{problem}
					</p>
				)}
			</form>
		</Dialog>
	);
}
