import { ApiError, type Bot } from "@heygofer/protocol";
import { FileText, Plus, X } from "../../primitives/icons/index.ts";
import { useRef, useState } from "react";
import { Button } from "../../primitives/Button.tsx";
import { NotLoaded } from "../../primitives/settings-parts.tsx";
import { useResource, useStore } from "../../client/store.ts";
import { useToast } from "../../primitives/Toast.tsx";
import { uploadPicked } from "../../client/upload.ts";

const ABOUT_THE_FILE = new Set([400, 413, 415, 422]);

const aboutThisFile = (error: unknown) => error instanceof ApiError && ABOUT_THE_FILE.has(error.status);

const whyMissed = (error: unknown) =>
	error instanceof ApiError && error.code === "unreadable_file"
		? "It could not be read. It may have moved since you picked it."
		: error instanceof Error
			? error.message
			: String(error);

export function KnowledgeFiles({ bot }: { bot: Bot }) {
	const store = useStore();
	const key = `files:${bot.id}:knowledge`;
	const { data, error, reload } = useResource(key, (api) => api.listFiles({ botId: bot.id, kind: "knowledge" }));
	const toast = useToast();
	const input = useRef<HTMLInputElement>(null);
	const [busy, setBusy] = useState(false);
	const add = async (files: FileList | null) => {
		if (!files?.length) return;
		setBusy(true);
		const picked = Array.from(files);
		const missed = new Map<string, string[]>();
		let stopped: ApiError | undefined;
		for (const [index, file] of picked.entries())
			try {
				await uploadPicked(store.api, file, { kind: "knowledge", botId: bot.id });
			} catch (error) {
				const why = whyMissed(error);
				const names = missed.get(why) ?? [];
				missed.set(why, names);
				if (aboutThisFile(error)) {
					names.push(file.name);
					continue;
				}
				names.push(...picked.slice(index).map((one) => one.name));
				if (error instanceof ApiError && error.status === 401) stopped = error;
				break;
			}
		store.reload(key);
		setBusy(false);
		const names = [...missed.values()].flat();
		if (names.length)
			toast({
				text:
					names.length === 1
						? `${names[0]} was not added`
						: names.length === picked.length
							? `None of the ${picked.length} files were added`
							: `${names.length} of ${picked.length} files were not added`,
				detail: [...missed].map(([why, files]) => (names.length === 1 ? why : `${files.join(", ")}: ${why}`)).join(" "),
				tone: "error",
			});
		if (stopped) throw stopped;
	};
	const files = data?.files ?? [];
	return (
		<div className="kb-knowledge">
			<NotLoaded error={data ? undefined : error} onRetry={reload} what="the files" />
			{files.length > 0 && (
				<ul className="kb-knowledge__list" aria-label="Knowledge files">
					{files.map((file) => (
						<li key={file.id} className="kb-knowledge__item">
							<FileText size={14} />
							<span className="kb-knowledge__name">{file.name}</span>
							<button
								type="button"
								className="kb-chip__remove"
								aria-label={`Remove ${file.name}`}
								onClick={() => void store.api.deleteFile({ id: file.id }).then(() => store.reload(key))}
							>
								<X size={12} />
							</button>
						</li>
					))}
				</ul>
			)}
			<Button variant="subtle" size="sm" disabled={busy} onClick={() => input.current?.click()}>
				<Plus size={14} /> Add files
			</Button>
			<input
				ref={input}
				type="file"
				multiple
				hidden
				onChange={(event) => void add(event.target.files).finally(() => (event.target.value = ""))}
			/>
		</div>
	);
}
