import { ApiError, type Bot, type Note } from "@heygofer/protocol";
import { Download, Trash2 } from "../../primitives/icons/index.ts";
import { useState } from "react";
import { Button } from "../../primitives/Button.tsx";
import { useToast } from "../../primitives/Toast.tsx";
import { Sheet } from "../../primitives/Sheet.tsx";
import { NotLoaded } from "../../primitives/settings-parts.tsx";
import { useResource, useStore } from "../../client/store.ts";
import { OpenWork } from "./OpenWork.tsx";
import { Checkbox } from "../../primitives/Checkbox.tsx";

const DAY = 86_400_000;

export function noteAge(updatedAt: number, now = Date.now()): string | undefined {
	const days = Math.floor((now - updatedAt) / DAY);
	if (days < 1) return undefined;
	return days === 1 ? "1 day ago" : `${days} days ago`;
}

const LET_GO: Record<NonNullable<Note["letGo"]>["reason"], string> = {
	forgotten: "Forgotten by the bot",
	merged: "Merged into another note",
	contradicted: "A newer note said otherwise",
	duplicate: "Same as another note",
	ended: "Past its last day",
};

export function letGoLine(letGo: NonNullable<Note["letGo"]>, now = Date.now()): string {
	const left = Math.max(0, Math.ceil((letGo.at + 30 * DAY - now) / DAY));
	return `${LET_GO[letGo.reason]} · deleted in ${left === 1 ? "1 day" : `${left} days`}`;
}

const versionOf = (note: Note) => note.version ?? 0;

export function MemoryViewer({ bot, onClose }: { bot: Bot; onClose: () => void }) {
	const store = useStore();
	const toast = useToast();
	const key = `notes:${bot.id}`;
	const { data, error, reload } = useResource(key, (api) => api.listNotes({ botId: bot.id }));
	const {
		data: shared,
		error: sharedError,
		reload: reloadShared,
	} = useResource("memory:shared", (api) => api.getSharedMemory({}));
	const [chosen, setChosen] = useState<string[]>([]);
	const [open, setOpen] = useState<string>();
	const notes = [...(data?.notes ?? [])]
		.filter((note) => !note.letGo)
		.sort((a, b) => Number(b.pending ?? false) - Number(a.pending ?? false));
	const letGo = (data?.notes ?? []).filter((note) => note.letGo);
	const waiting = notes.filter((note) => note.pending).length;
	const searchOnly = notes.filter((note) => note.searchOnly).length;
	const [seen, setSeen] = useState<Record<string, number>>({});
	const unseen = notes.filter((note) => note.pending && seen[note.name] === undefined);
	if (unseen.length > 0)
		setSeen({ ...seen, ...Object.fromEntries(unseen.map((note) => [note.name, versionOf(note)])) });
	const changed = (note: Note) => note.pending && (seen[note.name] ?? versionOf(note)) !== versionOf(note);
	const openNote = (note: Note) => {
		setOpen(note.name);
		setSeen((versions) => ({ ...versions, [note.name]: versionOf(note) }));
	};
	const showNew = (note: Note) => {
		openNote(note);
		toast({
			text: "This note was not kept",
			detail: "It changed since you opened it. Read the new text first.",
			tone: "error",
		});
	};
	const keep = async (note: Note) => {
		if (changed(note)) return showNew(note);
		try {
			await store.api.approveNote({ botId: bot.id, name: note.name, version: versionOf(note) });
			store.reload(key);
		} catch (error) {
			if (!(error instanceof ApiError && error.status === 409)) {
				store.reload(key);
				throw error;
			}
			const now = await store.api.listNotes({ botId: bot.id });
			store.set(key, () => now);
			const written = now.notes.find((one) => one.name === note.name);
			if (written?.pending) showNew(written);
			else toast({ text: "This note no longer waits for your OK", tone: "info" });
		}
	};
	const bringBack = async (name: string) => {
		await store.api.bringBackNote({ botId: bot.id, name });
		store.reload(key);
	};
	const share = async () => {
		const result = await store.api.shareNotes({ botId: bot.id, names: chosen });
		setChosen([]);
		store.reload(key);
		store.reload("memory:shared");
		toast({
			text: `Shared ${result.shared} with all your bots`,
			detail: result.keptPrivate ? `Kept ${result.keptPrivate} that looked private.` : undefined,
			tone: "success",
			bot,
			mood: "proud",
		});
	};
	return (
		<Sheet
			open
			onOpenChange={(open) => !open && onClose()}
			title="Memory"
			subtitle={bot.name}
			width={600}
			className="kb-memory-sheet"
			dataRef="memory-sheet"
		>
			<div className="kb-memory">
				<section className="kb-memory__section" aria-labelledby="memory-notes">
					<div className="kb-memory__head">
						<h3 id="memory-notes" className="kb-memory__title">
							Notes
						</h3>
						{chosen.length > 0 && (
							<Button variant="subtle" size="sm" onClick={() => void share()}>
								Share with all my bots
							</Button>
						)}
					</div>
					<NotLoaded error={data ? undefined : error} onRetry={reload} what={`what ${bot.name} remembers`} />
					{data !== undefined && notes.length === 0 && <p className="kb-settings__hint">Nothing remembered yet.</p>}
					{waiting > 0 && (
						<p className="kb-settings__hint">
							{waiting === 1 ? "1 note waits" : `${waiting} notes wait`} for your OK: written after reading outside
							text, so the bot does not use {waiting === 1 ? "it" : "them"} until you keep{" "}
							{waiting === 1 ? "it" : "them"}.
						</p>
					)}
					{searchOnly > 0 && (
						<p className="kb-settings__hint">
							The bot always sees its newest notes.{" "}
							{searchOnly === 1 ? "1 older note is" : `${searchOnly} older notes are`} past that list: it finds{" "}
							{searchOnly === 1 ? "it" : "them"} only when a search matches.
						</p>
					)}
					<ul className="kb-memory__list">
						{notes.map((note) => (
							<li key={note.name} className="kb-memory__note">
								<div className="kb-memory__row">
									<Checkbox
										ariaLabel={`Choose ${note.description}`}
										checked={chosen.includes(note.name)}
										onCheckedChange={(checked) =>
											setChosen((list) => (checked ? [...list, note.name] : list.filter((n) => n !== note.name)))
										}
									/>
									<button
										type="button"
										className="kb-memory__open"
										aria-expanded={open === note.name}
										onClick={() => (open === note.name ? setOpen(undefined) : openNote(note))}
									>
										<span className="kb-memory__description">{note.description}</span>
										<span className="kb-memory__meta">
											{note.site ? `about ${note.site}, recalled when it opens the site` : note.type}
											{note.pending ? " · waits for your OK" : note.outside && " · from outside text"}
											{changed(note) && " · changed since you opened this list"}
											{note.searchOnly && " · found by search only"}
											{note.endsOn && ` · until ${note.endsOn}`}
											{noteAge(note.updatedAt) && ` · ${noteAge(note.updatedAt)}, check before relying on it`}
										</span>
									</button>
									{note.pending && (
										<Button variant="subtle" size="sm" onClick={(event) => event.detail < 2 && void keep(note)}>
											Keep
										</Button>
									)}
									<button
										type="button"
										className="kb-hover-actions__button"
										aria-label={`Download ${note.name}`}
										onClick={() => download(note)}
									>
										<Download size={14} />
									</button>
									<button
										type="button"
										className="kb-hover-actions__button"
										aria-label={`Delete ${note.name}`}
										onClick={() =>
											void store.api.deleteNote({ botId: bot.id, name: note.name }).then(() => store.reload(key))
										}
									>
										<Trash2 size={14} />
									</button>
								</div>
								{open === note.name && <p className="kb-memory__body">{note.body}</p>}
								{open === note.name && note.quote && (
									<p className="kb-memory__meta">You said: &ldquo;{note.quote}&rdquo;</p>
								)}
							</li>
						))}
					</ul>
					{letGo.length > 0 && (
						<details className="kb-memory__let-go">
							<summary className="kb-memory__meta">
								Let go ({letGo.length}): the bot no longer sees {letGo.length === 1 ? "it" : "these"}
							</summary>
							<ul className="kb-memory__list">
								{letGo.map((note) => (
									<li key={note.name} className="kb-memory__note">
										<div className="kb-memory__row">
											<button
												type="button"
												className="kb-memory__open"
												aria-expanded={open === note.name}
												onClick={() => setOpen(open === note.name ? undefined : note.name)}
											>
												<span className="kb-memory__description">{note.description}</span>
												<span className="kb-memory__meta">{letGoLine(note.letGo!)}</span>
											</button>
											<Button variant="subtle" size="sm" onClick={() => void bringBack(note.name)}>
												Bring back
											</Button>
											<button
												type="button"
												className="kb-hover-actions__button"
												aria-label={`Delete ${note.name} for good`}
												onClick={() =>
													void store.api.deleteNote({ botId: bot.id, name: note.name }).then(() => store.reload(key))
												}
											>
												<Trash2 size={14} />
											</button>
										</div>
										{open === note.name && <p className="kb-memory__body">{note.body}</p>}
									</li>
								))}
							</ul>
						</details>
					)}
				</section>
				<section className="kb-memory__section" aria-labelledby="memory-open-work">
					<h3 id="memory-open-work" className="kb-memory__title">
						Open work
					</h3>
					<OpenWork bot={bot} />
				</section>
				<section className="kb-memory__section" aria-labelledby="memory-shared">
					<h3 id="memory-shared" className="kb-memory__title">
						Shared with all my bots
					</h3>
					{shared?.summary && <p className="kb-memory__summary">{shared.summary}</p>}
					{shared && !shared.summary && shared.notes.length === 0 && (
						<p className="kb-settings__hint">Nothing shared yet.</p>
					)}
					<NotLoaded error={shared ? undefined : sharedError} onRetry={reloadShared} what="what your bots share" />
					<ul className="kb-memory__list">
						{(shared?.notes ?? []).map((note) => (
							<li key={note.name} className="kb-memory__note">
								<span className="kb-memory__description">{note.description}</span>
							</li>
						))}
					</ul>
				</section>
			</div>
		</Sheet>
	);
}

function download(note: Note): void {
	const text = `---\nname: ${note.name}\ndescription: ${note.description}\ntype: ${note.type}\n---\n\n${note.body}\n`;
	const url = URL.createObjectURL(new Blob([text], { type: "text/markdown" }));
	const link = document.createElement("a");
	link.download = `${note.name}.md`;
	link.href = url;
	link.click();
	URL.revokeObjectURL(url);
}
