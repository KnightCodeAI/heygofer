import type { CapLimits } from "@heygofer/protocol";
import { useState } from "react";
import { Input } from "../primitives/Input.tsx";
import { useToast } from "../primitives/Toast.tsx";
import { useDerivedState, useLeave } from "../framework/hooks.ts";

const FIELDS = [
	{ field: "dailyUsd", label: "Per day", unit: "usd" },
	{ field: "monthlyUsd", label: "Per month", unit: "usd" },
	{ field: "dailyTokens", label: "Tokens per day", unit: "tokens" },
	{ field: "monthlyTokens", label: "Tokens per month", unit: "tokens" },
] as const;

type Draft = Record<(typeof FIELDS)[number]["field"], string>;
const draftOf = (limits: CapLimits | undefined): Draft =>
	Object.fromEntries(FIELDS.map(({ field }) => [field, limits?.[field] ? String(limits[field]) : ""])) as Draft;

export function limitsOf(draft: Draft): CapLimits | undefined {
	const limits: CapLimits = {};
	for (const { field, unit } of FIELDS) {
		const raw = draft[field].trim().replace(/[$,\s]/g, "");
		if (raw === "") continue;
		const value = Number(raw);
		if (!Number.isFinite(value) || value < 0 || (unit === "tokens" && !Number.isInteger(value))) return undefined;
		if (value > 0) limits[field] = value;
	}
	return limits;
}

export function CapFields({
	limits,
	onSave,
	label,
}: {
	limits: CapLimits | undefined;
	onSave: (limits: CapLimits) => Promise<unknown>;
	label: string;
}) {
	const saved = JSON.stringify(limits ?? {});
	const [draft, setDraft] = useDerivedState(draftOf(limits), [saved]);
	const [problem, setProblem] = useState<string>();
	const toast = useToast();
	const save = (gone = false) => {
		const say = (text: string) =>
			gone ? toast({ text: "Caps not saved", detail: text, tone: "warning" }) : setProblem(text);
		const next = limitsOf(draft);
		if (!next) return say("Use a number: dollars like 2.50, tokens as a whole number. Leave a field empty for no cap.");
		setProblem(undefined);
		if (JSON.stringify(next) !== saved) void onSave(next).catch(() => say("That did not save. Try again."));
	};
	const leave = useLeave<HTMLInputElement>(save);
	return (
		<div className="kb-caps__editor">
			<div className="kb-caps__fields" role="group" aria-label={label}>
				{FIELDS.map(({ field, label: name, unit }) => (
					<label key={field} className="kb-caps__field">
						<span className="kb-caps__field-name">{name}</span>
						<span className="kb-caps__input" data-unit={unit}>
							{unit === "usd" && <span className="kb-caps__prefix">$</span>}
							<Input
								aria-label={`${label}: ${name.toLowerCase()}`}
								inputMode={unit === "usd" ? "decimal" : "numeric"}
								placeholder="No cap"
								value={draft[field]}
								onChange={(event) => {
									setDraft((current) => ({ ...current, [field]: event.target.value }));
									setProblem(undefined);
								}}
								{...leave}
								onKeyDown={(event) => {
									if (event.key === "Enter") save();
								}}
							/>
						</span>
					</label>
				))}
			</div>
			{problem && (
				<span className="kb-caps__problem" role="alert">
					{problem}
				</span>
			)}
		</div>
	);
}
