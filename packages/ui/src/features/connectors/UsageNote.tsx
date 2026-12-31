import type { FocusEvent } from "react";
import { Textarea } from "../../primitives/Input.tsx";

export const USAGE_NOTE_MAX = 500;

export function UsageNote({
	value,
	onChange,
	onFocus,
	onBlur,
}: {
	value: string;
	onChange: (value: string) => void;
	onFocus?: (event: FocusEvent<HTMLTextAreaElement>) => void;
	onBlur?: () => void;
}) {
	const over = value.length > USAGE_NOTE_MAX;
	return (
		<div className="kb-usage-note">
			<Textarea
				aria-label="Usage note"
				placeholder='For example: "Always draft, never send."'
				rows={3}
				value={value}
				aria-invalid={over || undefined}
				onChange={(event) => onChange(event.target.value)}
				onFocus={onFocus}
				onBlur={onBlur}
			/>
			<p
				className={over ? "kb-usage-note__count kb-usage-note__count--over" : "kb-usage-note__count"}
				role={over ? "alert" : undefined}
			>
				{over ? `Keep it to ${USAGE_NOTE_MAX} characters` : `${value.length}/${USAGE_NOTE_MAX}`}
			</p>
		</div>
	);
}
