import type { FileRef } from "@heygofer/protocol";
import { Download, FileText, ImageIcon } from "../../primitives/icons/index.ts";
import { useState } from "react";
import { Button } from "../../primitives/Button.tsx";
import { Dialog } from "../../primitives/Dialog.tsx";
import { NotLoaded } from "../../primitives/settings-parts.tsx";
import { useStore } from "../../client/store.ts";
import { InlineImage, useFileUrl } from "./ImageView.tsx";
import { usePromise } from "../../framework/hooks.ts";
import { saveFrom } from "../../framework/save-file.ts";

export function FileList({ files, caption }: { files: FileRef[]; caption?: string }) {
	const [open, setOpen] = useState<FileRef>();
	const inline = (file: FileRef) => file.mime.startsWith("image/") || file.mime.startsWith("video/");
	const images = files.filter(inline);
	const sounds = files.filter((file) => file.mime.startsWith("audio/"));
	const others = files.filter((file) => !inline(file) && !file.mime.startsWith("audio/"));
	return (
		<>
			{sounds.map((file) => (
				<InlineAudio key={file.id} file={file} />
			))}
			{images.length > 0 && (
				<div className="kb-shots">
					{images.map((file) =>
						file.mime.startsWith("video/") ? (
							<InlineVideo key={file.id} file={file} />
						) : (
							<InlineImage key={file.id} file={file} caption={caption} />
						),
					)}
				</div>
			)}
			{others.length > 0 && (
				<div className="kb-files">
					{others.map((file) => (
						<button key={file.id} type="button" className="kb-chip kb-chip--file" onClick={() => setOpen(file)}>
							{file.mime.startsWith("image/") ? <ImageIcon size={12} /> : <FileText size={12} />}
							<span className="kb-chip__label">{file.name}</span>
							<span className="kb-chip__meta">{formatSize(file.size)}</span>
						</button>
					))}
					{open && <FilePreview file={open} onClose={() => setOpen(undefined)} />}
				</div>
			)}
		</>
	);
}

export function InlineVideo({ file }: { file: FileRef }) {
	const url = useFileUrl(file);
	if (!url) return <div className="kb-video kb-video--loading" aria-label={`${file.name}, loading`} />;
	return <video className="kb-video" src={url} controls preload="metadata" playsInline aria-label={file.name} />;
}

export function InlineAudio({ file }: { file: FileRef }) {
	const url = useFileUrl(file);
	return (
		<div className="kb-audio" data-ref="audio-note">
			{url ? (
				<audio src={url} controls preload="metadata" aria-label={file.name} />
			) : (
				<span className="kb-audio__loading" aria-label={`${file.name}, loading`} />
			)}
		</div>
	);
}

export function FilePreview({ file, onClose }: { file: FileRef; onClose: () => void }) {
	const store = useStore();
	const found = usePromise(() => store.api.getFile({ id: file.id }), [store, file.id]);
	const url = found.data?.url;
	const isImage = file.mime.startsWith("image/");
	const isVideo = file.mime.startsWith("video/");
	const isText = file.mime.startsWith("text/") || file.mime === "application/json";
	const [broken, setBroken] = useState<Error>();
	const text = usePromise((signal) => readStart(url!, signal), url && isText ? [url] : null);
	const error = found.error ?? text.error ?? broken;
	const retry = () => {
		setBroken(undefined);
		if (found.error || broken) found.retry();
		else text.retry();
	};
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title={file.name}
			width={720}
			footer={
				url && (
					<Button variant="primary" onClick={() => saveFrom(url)}>
						<Download size={14} /> Download
					</Button>
				)
			}
		>
			<div className="kb-dialog__body kb-preview">
				{error ? (
					<NotLoaded error={error} onRetry={retry} what="this file" gone="This file is no longer here." />
				) : !url || (isText && !text.data) ? (
					<p className="kb-pane__empty" role="status">
						Loading…
					</p>
				) : isImage ? (
					<img src={url} alt={file.name} onError={() => setBroken(new Error(file.name))} />
				) : isVideo ? (
					<video src={url} controls autoPlay playsInline aria-label={file.name} />
				) : text.data ? (
					<>
						<pre>{text.data.text}</pre>
						{text.data.cut && (
							<p className="kb-settings__hint">Only the start is shown. Download the file to see the rest.</p>
						)}
					</>
				) : (
					<p className="kb-pane__empty">No preview for this file.</p>
				)}
			</div>
		</Dialog>
	);
}

const PREVIEW_CHARACTERS = 200_000;

async function readStart(url: string, signal: AbortSignal): Promise<{ text: string; cut: boolean }> {
	const response = await fetch(url, { signal });
	if (!response.ok || !response.body) throw new Error(`The file answered ${response.status}`);
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let text = "";
	while (text.length <= PREVIEW_CHARACTERS) {
		const { done, value } = await reader.read();
		if (done) return { text: text + decoder.decode(), cut: false };
		text += decoder.decode(value, { stream: true });
	}
	void reader.cancel();
	return { text: text.slice(0, PREVIEW_CHARACTERS), cut: true };
}

function formatSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 ** 2) return `${Math.round(bytes / 1024)} KB`;
	return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}
