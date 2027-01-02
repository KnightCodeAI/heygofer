import type { FileRef } from "@heygofer/protocol";
import { Download, Maximize2, X } from "../../primitives/icons/index.ts";
import { Dialog as DialogPrimitive } from "radix-ui";
import { useState } from "react";
import { IconButton } from "../../primitives/IconButton.tsx";
import { useTopLayer } from "../../framework/layer.tsx";
import { useReturnFocus } from "../../framework/return-focus.ts";
import { useStore } from "../../client/store.ts";
import { usePromise } from "../../framework/hooks.ts";
import { saveFrom } from "../../framework/save-file.ts";

export function useFileUrl(file: FileRef): string | undefined {
	return useFileLoad(file).url;
}

function useFileLoad(file: FileRef): { url?: string; failed: boolean; retry: () => void } {
	const store = useStore();
	const { data, error, loading, retry } = usePromise(() => store.api.getFile({ id: file.id }), [store, file.id]);
	return { url: loading ? undefined : data?.url, failed: error !== undefined, retry };
}

export function InlineImage({ file, caption }: { file: FileRef; caption?: string }) {
	const { url, failed, retry } = useFileLoad(file);
	const [broken, setBroken] = useState(false);
	const [open, setOpen] = useState(false);
	if (failed || broken)
		return (
			<div className="kb-shot kb-shot--failed" role="alert">
				<span>Image couldn't load.</span>
				<button
					type="button"
					className="kb-panel-retry"
					onClick={() => {
						setBroken(false);
						retry();
					}}
				>
					Retry
				</button>
			</div>
		);
	return (
		<>
			<button type="button" className="kb-shot" aria-label="Open image full screen" onClick={() => setOpen(true)}>
				{url ? (
					<img src={url} alt={caption || file.name} loading="lazy" onError={() => setBroken(true)} />
				) : (
					<span className="kb-shot__placeholder" />
				)}
				{url && (
					<span className="kb-shot__expand" aria-hidden="true">
						<Maximize2 size={12} strokeWidth={2} />
					</span>
				)}
			</button>
			{open && url && <ImageLightbox url={url} name={file.name} caption={caption} onClose={() => setOpen(false)} />}
		</>
	);
}

export function ImageLightbox({
	url,
	name,
	caption,
	onClose,
}: {
	url: string;
	name: string;
	caption?: string;
	onClose: () => void;
}) {
	const layer = useTopLayer(true);
	const returnFocus = useReturnFocus(true, layer);
	return (
		<DialogPrimitive.Root open={layer !== undefined} onOpenChange={(open) => !open && onClose()}>
			<DialogPrimitive.Portal container={layer}>
				<DialogPrimitive.Overlay className="kb-lightbox__scrim" />
				<DialogPrimitive.Content
					className="kb-lightbox"
					data-theme="dark"
					aria-describedby={undefined}
					onCloseAutoFocus={returnFocus}
					onOpenAutoFocus={(event) => {
						event.preventDefault();
						(event.currentTarget as HTMLElement).focus();
					}}
				>
					<DialogPrimitive.Title className="kb-visually-hidden">{caption || name}</DialogPrimitive.Title>
					<div className="kb-lightbox__actions">
						<IconButton
							label="Download"
							variant="ghost"
							size={32}
							icon={<Download size={16} />}
							onClick={() => saveFrom(url)}
						/>
						<DialogPrimitive.Close asChild>
							<IconButton label="Close" variant="ghost" size={32} icon={<X size={18} />} />
						</DialogPrimitive.Close>
					</div>
					<div className="kb-lightbox__cell">
						<img className="kb-lightbox__image" src={url} alt={caption || name} />
					</div>
					{caption && <p className="kb-lightbox__caption">{caption}</p>}
				</DialogPrimitive.Content>
			</DialogPrimitive.Portal>
		</DialogPrimitive.Root>
	);
}
