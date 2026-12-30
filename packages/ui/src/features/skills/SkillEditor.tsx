import { ApiError, type Skill, type SkillFileUpload } from "@heygofer/protocol";
import {
	File as FileIcon,
	FileCode2,
	FilePlus2,
	FileText,
	Image as ImageIcon,
	Paperclip,
	Plus,
	X,
} from "../../primitives/icons/index.ts";
import { useRef, useState } from "react";
import { Button } from "../../primitives/Button.tsx";
import { Confirm, DiscardChanges } from "../../primitives/Confirm.tsx";
import { Dialog } from "../../primitives/Dialog.tsx";
import { Input, Textarea } from "../../primitives/Input.tsx";
import { Menu, MenuItem, MenuSeparator } from "../../primitives/Menu.tsx";
import { Toggle } from "../../primitives/Toggle.tsx";
import { SettingsRow } from "../../primitives/settings-parts.tsx";
import { useStore } from "../../client/store.ts";
import { type FileSource, SkillFileView } from "./SkillFileView.tsx";
import { SkillHistory } from "./SkillHistory.tsx";
import {
	folderOf,
	limitProblem,
	lookOf,
	SKILL_FILE_MAX,
	SKILL_FOLDERS,
	type SkillFolder,
	sizeText,
	toUpload,
	uploadSize,
} from "../../shared/skill-files.ts";

interface Entry {
	path: string;
	size: number;
	upload?: SkillFileUpload;
}

const ICONS = { text: FileText, code: FileCode2, image: ImageIcon, binary: FileIcon } as const;

export function SkillEditor({ skill, onClose, onSaved }: { skill?: Skill; onClose: () => void; onSaved: () => void }) {
	const store = useStore();
	const [name, setName] = useState(skill?.name ?? "");
	const [description, setDescription] = useState(skill?.description ?? "");
	const [content, setContent] = useState(skill?.content ?? "");
	const [ownerOnly, setOwnerOnly] = useState(skill?.ownerOnly === true);
	const [deleting, setDeleting] = useState(false);
	const [files, setFiles] = useState<Entry[]>(skill?.files ?? []);
	const [removed, setRemoved] = useState<string[]>([]);
	const [problem, setProblem] = useState<string>();
	const [saving, setSaving] = useState(false);
	const [viewing, setViewing] = useState<{ path?: string; source?: FileSource }>();
	const picker = useRef<HTMLInputElement>(null);
	const target = useRef<SkillFolder>("references");
	const readOnly = skill?.scope === "catalog" || skill?.scope === "app";
	const [leaving, setLeaving] = useState(false);
	const dirty =
		!readOnly &&
		(name !== (skill?.name ?? "") ||
			description !== (skill?.description ?? "") ||
			content !== (skill?.content ?? "") ||
			ownerOnly !== (skill?.ownerOnly === true) ||
			removed.length > 0 ||
			files.some((entry) => entry.upload));
	const leave = () => {
		if (saving) return;
		if (dirty) setLeaving(true);
		else onClose();
	};
	const done = () => {
		onSaved();
		onClose();
	};
	const put = (upload: SkillFileUpload) => {
		setFiles((list) =>
			[
				...list.filter((entry) => entry.path !== upload.path),
				{ path: upload.path, size: uploadSize(upload), upload },
			].sort((a, b) => a.path.localeCompare(b.path)),
		);
		setRemoved((list) => list.filter((path) => path !== upload.path));
	};
	const remove = (path: string) => {
		setFiles((list) => list.filter((entry) => entry.path !== path));
		if (skill?.files?.some((file) => file.path === path)) setRemoved((list) => [...list, path]);
	};
	const addPicked = async (picked: FileList | null) => {
		setProblem(undefined);
		const tooLarge: string[] = [];
		for (const file of Array.from(picked ?? [])) {
			if (file.size > SKILL_FILE_MAX) {
				tooLarge.push(file.name);
				continue;
			}
			put(
				toUpload(
					target.current ? `${target.current}/${file.name}` : file.name,
					new Uint8Array(await file.arrayBuffer()),
				),
			);
		}
		if (tooLarge.length)
			setProblem(
				`${tooLarge.join(", ")} ${tooLarge.length === 1 ? "is" : "are"} larger than 1 MB, so ${tooLarge.length === 1 ? "it was" : "they were"} not added.`,
			);
	};
	const pick = (folder: SkillFolder) => {
		target.current = folder;
		picker.current?.click();
	};
	const open = (entry: Entry) =>
		setViewing({
			path: entry.path,
			source: entry.upload
				? { upload: entry.upload }
				: { load: () => store.api.readSkillFile({ id: skill!.id, path: entry.path }) },
		});
	const save = async () => {
		const limit = limitProblem(files);
		if (limit) return setProblem(limit);
		setSaving(true);
		setProblem(undefined);
		try {
			const fields = { name: name.trim(), description: description.trim(), content, ownerOnly };
			const staged = files.flatMap((entry) => (entry.upload ? [entry.upload] : []));
			if (skill) {
				for (const path of removed) await store.api.deleteSkillFile({ id: skill.id, path });
				for (const file of staged) await store.api.putSkillFile({ id: skill.id, file });
				await store.api.updateSkill({ id: skill.id, ...fields });
			} else await store.api.createSkill({ ...fields, ...(staged.length ? { files: staged } : {}) });
			done();
		} catch (error) {
			setProblem(
				error instanceof ApiError && error.message
					? error.message
					: error instanceof Error
						? error.message
						: "The skill was not saved.",
			);
			setSaving(false);
		}
	};
	const total = files.reduce((sum, entry) => sum + entry.size, 0);
	const groups = SKILL_FOLDERS.map((folder) => ({
		...folder,
		entries: files.filter((entry) => folderOf(entry.path) === folder.id),
	})).filter((group) => group.entries.length > 0);
	return (
		<Dialog
			open
			onOpenChange={(next) => !next && leave()}
			title={skill ? skill.name : "New skill"}
			width={600}
			footer={
				<>
					{skill && !readOnly && (
						<Button variant="secondary" disabled={saving} onClick={() => setDeleting(true)}>
							Delete
						</Button>
					)}
					{skill?.scope === "bot" && (
						<Button
							variant="secondary"
							disabled={saving || dirty}
							title={dirty ? "Save your changes first" : undefined}
							onClick={() => void store.api.shareSkill({ id: skill.id }).then(done)}
						>
							Share with all bots
						</Button>
					)}
					<span className="kb-create__spacer" />
					<Button variant="secondary" disabled={saving} onClick={leave}>
						{readOnly ? "Close" : "Cancel"}
					</Button>
					{!readOnly && (
						<Button variant="primary" disabled={!name.trim() || saving} onClick={() => void save()}>
							{saving ? "Saving…" : "Save"}
						</Button>
					)}
				</>
			}
		>
			<div className="kb-dialog__body kb-settings kb-skill-editor">
				<Input
					aria-label="Skill name"
					placeholder="Name"
					value={name}
					readOnly={readOnly}
					onChange={(e) => setName(e.target.value)}
				/>
				<Input
					aria-label="When to use it"
					placeholder="When to use it, in one line"
					value={description}
					readOnly={readOnly}
					onChange={(e) => setDescription(e.target.value)}
				/>
				<SettingsRow
					title="Only when I ask for it"
					hint="Bots use this skill only when you name it, never on their own."
					control={
						<Toggle
							label="Only when I ask for it"
							checked={ownerOnly}
							disabled={readOnly}
							onCheckedChange={setOwnerOnly}
						/>
					}
				/>
				<Textarea
					aria-label="Steps"
					placeholder="The steps"
					rows={10}
					value={content}
					readOnly={readOnly}
					onChange={(e) => setContent(e.target.value)}
				/>
				{skill && !readOnly && (
					<SkillHistory
						skill={skill}
						onRestored={(restored) => {
							setName(restored.name);
							setDescription(restored.description);
							setContent(restored.content);
							onSaved();
						}}
					/>
				)}
				<section className="kb-skill-files" aria-label="Files">
					<header className="kb-skill-files__header">
						<span className="kb-skill-files__title">
							Files
							{files.length > 0 && (
								<span className="kb-skill-files__count">
									{files.length} · {sizeText(total)}
								</span>
							)}
						</span>
						{!readOnly && (
							<Menu
								label="Add files"
								align="end"
								trigger={
									<Button variant="subtle" size="sm" aria-label="Add files">
										<Plus size={14} /> Add
									</Button>
								}
							>
								<MenuItem icon={<FileText size={14} />} hint="references/" onSelect={() => pick("references")}>
									References
								</MenuItem>
								<MenuItem icon={<FileCode2 size={14} />} hint="scripts/" onSelect={() => pick("scripts")}>
									Scripts
								</MenuItem>
								<MenuItem icon={<Paperclip size={14} />} hint="assets/" onSelect={() => pick("assets")}>
									Assets
								</MenuItem>
								<MenuSeparator />
								<MenuItem icon={<FilePlus2 size={14} />} onSelect={() => setViewing({})}>
									New text file
								</MenuItem>
							</Menu>
						)}
					</header>
					{files.length === 0 ? (
						<p className="kb-settings__hint">
							{readOnly
								? "This skill is only its steps."
								: "Optional. Add references the bot reads when it needs them, scripts it runs on its computer, or assets like templates."}
						</p>
					) : (
						groups.map((group) => (
							<div key={group.id || "other"} className="kb-skill-files__group">
								<div className="kb-skill-files__group-title">
									{group.title}
									{group.hint && <span className="kb-skill-files__group-hint">{group.hint}</span>}
								</div>
								<ul className="kb-skill-files__list">
									{group.entries.map((entry) => {
										const Icon = ICONS[lookOf(entry.path)];
										const shown = group.id ? entry.path.slice(group.id.length + 1) : entry.path;
										const isNew = entry.upload && !skill?.files?.some((file) => file.path === entry.path);
										return (
											<li key={entry.path} className="kb-skill-files__item">
												<button
													type="button"
													className="kb-skill-files__open"
													onClick={() => open(entry)}
													title={entry.path}
													aria-label={`${entry.path} (${sizeText(entry.size)}${entry.upload ? (isNew ? ", new" : ", changed") : ""})`}
												>
													<Icon size={14} className="kb-skill-files__icon" aria-hidden />
													<span className="kb-skill-files__name">{shown}</span>
													{entry.upload && <span className="kb-skill-files__badge">{isNew ? "New" : "Changed"}</span>}
													<span className="kb-skill-files__size">{sizeText(entry.size)}</span>
												</button>
												{!readOnly && (
													<button
														type="button"
														className="kb-chip__remove kb-skill-files__remove"
														aria-label={`Remove ${entry.path}`}
														onClick={() => remove(entry.path)}
													>
														<X size={12} />
													</button>
												)}
											</li>
										);
									})}
								</ul>
							</div>
						))
					)}
					{removed.length > 0 && (
						<p className="kb-settings__hint">
							{removed.length === 1 ? "1 file is" : `${removed.length} files are`} removed when you save.
						</p>
					)}
				</section>
				{problem && (
					<p className="kb-create__error kb-skill-file__problem" role="alert">
						{problem}
					</p>
				)}
				<input
					ref={picker}
					type="file"
					multiple
					hidden
					aria-label="Choose files to add"
					onChange={(event) => void addPicked(event.target.files).then(() => (event.target.value = ""))}
				/>
			</div>
			{viewing && (
				<SkillFileView
					path={viewing.path}
					source={viewing.source}
					readOnly={readOnly}
					taken={files.map((entry) => entry.path)}
					onSave={put}
					onClose={() => setViewing(undefined)}
				/>
			)}
			{leaving && (
				<DiscardChanges onDiscard={onClose} onClose={() => setLeaving(false)}>
					What you wrote in this skill has not been saved.
				</DiscardChanges>
			)}
			{skill && deleting && (
				<Confirm
					danger
					title={`Delete ${skill.name}?`}
					action="Delete"
					pending="Deleting…"
					onConfirm={() => store.api.deleteSkill({ id: skill.id }).then(done)}
					onClose={() => setDeleting(false)}
				>
					Bots stop using it. This cannot be undone.
				</Confirm>
			)}
		</Dialog>
	);
}
