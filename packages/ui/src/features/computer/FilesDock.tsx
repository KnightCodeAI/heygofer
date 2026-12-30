import { useResource } from "../../client/store.ts";
import { NotLoaded } from "../../primitives/settings-parts.tsx";
import { FileList } from "../../shared/files/FilePreview.tsx";

export function FilesDock({ botId, onClose }: { botId: string; onClose: () => void }) {
	const { data, error, reload } = useResource(`files:${botId}:bot-output`, (api) =>
		api.listFiles({ botId, kind: "bot-output" }),
	);
	const files = data?.files ?? [];
	return (
		<section className="kb-dock" aria-label="Files">
			<header className="kb-dock__head">
				<span>Files</span>
				<button type="button" className="kb-link-button" onClick={onClose}>
					Close
				</button>
			</header>
			<div className="kb-dock__body">
				{data === undefined ? (
					<NotLoaded error={error} onRetry={reload} what="the files" />
				) : files.length === 0 ? (
					<p className="kb-settings__hint">Files this bot makes show up here.</p>
				) : (
					<FileList files={files} />
				)}
			</div>
		</section>
	);
}
