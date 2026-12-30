import type { SkillFileUpload } from "@heygofer/protocol";
import { Download } from "../../primitives/icons/index.ts";
import { useMemo, useState } from "react";
import { Button } from "../../primitives/Button.tsx";
import { DiscardChanges } from "../../primitives/Confirm.tsx";
import { Dialog } from "../../primitives/Dialog.tsx";
import { Input, Textarea } from "../../primitives/Input.tsx";
import {
	decodeText,
	fromBase64,
	imageType,
	lookOf,
	pathProblem,
	sizeText,
	uploadBytes,
} from "../../shared/skill-files.ts";
import { usePromise, useDerivedState } from "../../framework/hooks.ts";
import { delay } from "../../framework/time.ts";

export type FileSource = { upload: SkillFileUpload } | { load: () => Promise<{ text?: string; base64?: string }> };

export function SkillFileView({
	path,
	source,
	readOnly,
	taken,
	onSave,
	onClose,
}: {
	path?: string;
	source?: FileSource;
	readOnly: boolean;
	taken: readonly string[];
	onSave: (upload: SkillFileUpload) => void;
	onClose: () => void;
}) {
	const [given] = useState(() =>
		source && "upload" in source ? uploadBytes(source.upload) : path ? undefined : new Uint8Array(),
	);
	const loaded = usePromise(
		() =>
			(source as Extract<FileSource, { load: unknown }>)
				.load()
				.then((file) =>
					file.text !== undefined ? new TextEncoder().encode(file.text) : fromBase64(file.base64 ?? ""),
				),
		source && "load" in source ? [source] : null,
	);
	const bytes = loaded.data ?? given;
	const problem =
		loaded.error === undefined
			? undefined
			: loaded.error instanceof Error
				? loaded.error.message
				: "The file could not be read.";
	const [name, setName] = useState("references/");
	const original = useMemo(() => (bytes ? decodeText(bytes) : undefined), [bytes]);
	const [text, setText] = useDerivedState(original);
	const isNew = path === undefined;
	const shownPath = isNew ? name.trim() : path;
	const look = lookOf(shownPath);
	const isText = bytes !== undefined && original !== undefined && look !== "image";
	const image = usePromise(
		async (signal) => {
			const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: imageType(shownPath) }));
			signal.addEventListener("abort", () => URL.revokeObjectURL(url));
			return url;
		},
		bytes && look === "image" ? [bytes, look, shownPath] : null,
	);
	const imageUrl = bytes && look === "image" && !image.loading ? image.data : undefined;
	const nameProblem = isNew
		? (pathProblem(name) ?? (taken.includes(name.trim()) ? "The skill already has a file at that path." : undefined))
		: undefined;
	const changed = isNew ? Boolean(name.trim()) : isText && text !== original;
	const [leaving, setLeaving] = useState(false);
	const leave = () => (!readOnly && isText && (text ?? "") !== original ? setLeaving(true) : onClose());
	const download = () => {
		if (!bytes) return;
		const link = document.createElement("a");
		link.href = URL.createObjectURL(new Blob([bytes as BlobPart]));
		link.download = shownPath.split("/").pop() || "file";
		link.click();
		void delay(1_000).then(() => URL.revokeObjectURL(link.href));
	};
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && leave()}
			title={isNew ? "New file" : (path.split("/").pop() ?? path)}
			width={640}
			footer={
				<>
					{!isNew && bytes && (
						<Button variant="secondary" onClick={download}>
							<Download size={14} /> Download
						</Button>
					)}
					<span className="kb-create__spacer" />
					<Button variant="secondary" onClick={leave}>
						{readOnly || !changed ? "Close" : "Cancel"}
					</Button>
					{!readOnly && (isNew || isText) && (
						<Button
							variant="primary"
							disabled={!changed || Boolean(nameProblem)}
							onClick={() => {
								onSave({ path: shownPath, content: text ?? "" });
								onClose();
							}}
						>
							{isNew ? "Add file" : "Keep changes"}
						</Button>
					)}
				</>
			}
		>
			<div className="kb-dialog__body kb-settings kb-skill-file">
				{isNew ? (
					<label className="kb-settings__field">
						<span className="kb-settings__label">Path</span>
						<Input
							aria-label="File path"
							value={name}
							autoFocus
							onChange={(event) => setName(event.target.value)}
							placeholder="references/notes.md"
						/>
						<span
							className={
								nameProblem && name.trim() !== "references/"
									? "kb-create__error kb-skill-file__problem"
									: "kb-settings__hint"
							}
						>
							{nameProblem && name.trim() !== "references/"
								? nameProblem
								: "references/ for notes the bot reads, scripts/ for code it runs."}
						</span>
					</label>
				) : (
					<p className="kb-skill-file__meta">
						<span className="kb-skill-file__path">{path}</span>
						{bytes && <span>{sizeText(bytes.byteLength)}</span>}
					</p>
				)}
				{problem && (
					<p className="kb-create__error kb-skill-file__problem" role="alert">
						{problem}
					</p>
				)}
				{!problem && !bytes && <p className="kb-settings__hint">Loading…</p>}
				{imageUrl && <img className="kb-skill-file__image" src={imageUrl} alt={shownPath} />}
				{bytes && (isText || isNew) && (
					<Textarea
						aria-label="File contents"
						className={look === "code" ? "kb-skill-file__text kb-skill-file__text--code" : "kb-skill-file__text"}
						rows={16}
						spellCheck={look !== "code"}
						value={text ?? ""}
						readOnly={readOnly}
						onChange={(event) => setText(event.target.value)}
					/>
				)}
				{bytes && !isText && !isNew && look !== "image" && (
					<p className="kb-skill-file__binary">
						This file is not text, so it is not shown here. The bot gets it as it is.
					</p>
				)}
			</div>
			{leaving && (
				<DiscardChanges onDiscard={onClose} onClose={() => setLeaving(false)}>
					What you wrote in this file has not been kept.
				</DiscardChanges>
			)}
		</Dialog>
	);
}
