import { ApiError } from "@heygofer/protocol";
import { CircleAlert, Link } from "./icons/index.ts";
import { type CSSProperties, type ReactNode, useState } from "react";
import { Button } from "./Button.tsx";
import { CopyButton } from "./CopyButton.tsx";
import { Alert } from "./Feedback.tsx";
import { Textarea } from "./Input.tsx";

export const anchorOf = (text: string) =>
	text
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "");

export function CopyLink({ anchor, label }: { anchor: string; label: string }) {
	return (
		<CopyButton
			className="kb-copy-link"
			label={`Copy link to the ${label} setting`}
			icon={<Link size={14} />}
			text={() => `${location.origin}${location.pathname}#${anchor}`}
		/>
	);
}

export function SettingsSection({
	title,
	hint,
	action,
	children,
}: {
	title?: string;
	hint?: string;
	action?: ReactNode;
	children: ReactNode;
}) {
	return (
		<section className="kb-set-section" id={title ? anchorOf(title) : undefined}>
			{(title || action) && (
				<div className={hint ? "kb-set-section__head kb-set-section__head--hint" : "kb-set-section__head"}>
					<div className="kb-set-section__titles">
						{title && (
							<div className="kb-set-section__title-row">
								<h3 className="kb-set-section__title">{title}</h3>
								<CopyLink anchor={anchorOf(title)} label={title} />
							</div>
						)}
						{hint && <p className="kb-set-section__hint">{hint}</p>}
					</div>
					{action}
				</div>
			)}
			{children}
		</section>
	);
}

export function SettingsNote({
	label,
	value,
	saved,
	onChange,
	onSave,
	rows = 3,
	maxLength,
	placeholder,
	saveLabel = "Save",
}: {
	label: string;
	value: string;
	saved: string;
	onChange: (value: string) => void;
	onSave: () => void;
	rows?: number;
	maxLength?: number;
	placeholder?: string;
	saveLabel?: string;
}) {
	const dirty = value.trim() !== saved.trim();
	const nearLimit = maxLength !== undefined && value.length >= maxLength * 0.8;
	const count = new Intl.NumberFormat();
	return (
		<div className="kb-set-card kb-set-note">
			<Textarea
				className="kb-set-note__field"
				style={{ "--kb-note-rows": rows } as CSSProperties}
				aria-label={label}
				rows={rows}
				maxLength={maxLength}
				placeholder={placeholder}
				value={value}
				onChange={(event) => onChange(event.target.value)}
				onKeyDown={(event) => {
					if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey) || !dirty) return;
					event.preventDefault();
					onSave();
				}}
			/>
			<div className="kb-set-note__foot">
				{nearLimit && (
					<span className="kb-set-note__count">
						{count.format(value.length)} / {count.format(maxLength)}
					</span>
				)}
				<Button variant="primary" size="sm" disabled={!dirty} onClick={onSave}>
					{saveLabel}
				</Button>
			</div>
		</div>
	);
}

export function SettingsCard({ children }: { children: ReactNode }) {
	return <div className="kb-set-card">{children}</div>;
}

export function SettingsRow({
	title,
	hint,
	control,
	first,
}: {
	title: ReactNode;
	hint?: ReactNode;
	control?: ReactNode;
	first?: boolean;
}) {
	const anchor = typeof title === "string" ? anchorOf(title) : undefined;
	return (
		<div className="kb-set-row" id={anchor} data-ref={first ? "settings-row" : undefined}>
			<div className="kb-set-row__copy" data-ref={first ? "settings-copy" : undefined}>
				<div className="kb-set-row__title">
					<span>{title}</span>
					{anchor && <CopyLink anchor={anchor} label={title as string} />}
				</div>
				{hint && <span className="kb-set-row__hint">{hint}</span>}
			</div>
			{control && (
				<div className="kb-set-row__control" data-ref={first ? "settings-control" : undefined}>
					{control}
				</div>
			)}
		</div>
	);
}

export const isGone = (error: unknown): boolean => error instanceof ApiError && error.status === 404;

export function NotLoaded({
	error,
	onRetry,
	what,
	gone,
}: {
	error: unknown;
	onRetry: () => void;
	what?: string;
	gone?: string;
}) {
	const [tried, setTried] = useState<unknown>();
	if (!error) return null;
	const trying = tried === error;
	const again = () => {
		if (trying) return;
		setTried(error);
		onRetry();
	};
	const label = trying ? "Trying again…" : "Try again";
	if (gone && isGone(error))
		return (
			<p className="kb-settings__hint" role="alert">
				{gone}
			</p>
		);
	if (what)
		return (
			<p className="kb-settings__hint" role="alert">
				Could not load {what}.{" "}
				<button type="button" className="kb-link-button" aria-disabled={trying || undefined} onClick={again}>
					{label}
				</button>
			</p>
		);
	return (
		<div className="kb-not-loaded">
			<Alert tone="danger" icon={<CircleAlert size={16} />} title="This page could not load">
				Check your connection, then try again.
			</Alert>
			<div>
				<Button size="sm" aria-disabled={trying || undefined} onClick={again}>
					{label}
				</Button>
			</div>
		</div>
	);
}
