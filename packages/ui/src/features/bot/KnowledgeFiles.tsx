import { ApiError, type Bot } from "@heygofer/protocol";
import { FileText, Plus, X } from "../../primitives/icons/index.ts";
import { useRef, useState } from "react";
import { Button } from "../../primitives/Button.tsx";
import { useResource, useStore } from "../../client/store.ts";
import { useToast } from "../../primitives/Toast.tsx";
import { uploadPicked } from "../../client/upload.ts";

export function KnowledgeFiles({ bot }: { bot: Bot }) {
	const store = useStore();
	const key = `files:${bot.id}:knowledge`;
	const { data } = useResource(key, (api) => api.listFiles({ botId: bot.id, kind: "knowledge" }));
	const toast = useToast();
	const input = useRef<HTMLInputElement>(null);
	const [busy, setBusy] = useState(false);
	const add = async (files: FileList | null) => {
		if (!files?.length) return;
		setBusy(true);
		const picked = Array.from(files);
		const missed: { name: string; why: string }[] = [];
		try {
			for (const file of picked)
				try {
					await uploadPicked(store.api, file, { kind: "knowledge", botId: bot.id });
				} catch (error) {
					if (error instanceof ApiError && error.status === 401) throw error;
					missed.push({ name: file.name, why: error instanceof Error ? error.message : String(error) });
				}
		} finally {
			store.reload(key);
			setBusy(false);
		}
		if (missed.length)
			toast({
				text:
					missed.length === 1
						? `${missed[0]!.name} was not added`
						: `${missed.length} of ${picked.length} files were not added`,
				detail:
					missed.length === 1 ? missed[0]!.why : `${missed.map((file) => file.name).join(", ")}. ${missed[0]!.why}`,
				tone: "error",
			});
	};
	const files = data?.files ?? [];
	return (
		<div className="kb-knowledge">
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
