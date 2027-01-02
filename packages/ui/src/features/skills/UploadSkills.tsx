import { ApiError } from "@heygofer/protocol";
import { FolderOpen, FileArchive } from "../../primitives/icons/index.ts";
import { useRef, useState } from "react";
import { Button } from "../../primitives/Button.tsx";
import { Dialog } from "../../primitives/Dialog.tsx";
import { answerInTime, SEND_FILES_MS, useStore } from "../../client/store.ts";
import {
	readPickedFolder,
	readZipFiles,
	type SkillFolderImport,
	sizeText,
	skillsFromFiles,
	uploadSize,
} from "../../shared/skill-files.ts";
import { Checkbox } from "../../primitives/Checkbox.tsx";

export function UploadSkills({ onClose, onAdded }: { onClose: () => void; onAdded: () => void }) {
	const store = useStore();
	const zipInput = useRef<HTMLInputElement>(null);
	const folderInput = useRef<HTMLInputElement>(null);
	const [found, setFound] = useState<SkillFolderImport[]>();
	const [chosen, setChosen] = useState<number[]>([]);
	const [problem, setProblem] = useState<string>();
	const [busy, setBusy] = useState<"reading" | "adding">();
	const [over, setOver] = useState(false);
	const [stopping, setStopping] = useState(false);
	const stopped = useRef(false);
	const read = async (files: () => Promise<Map<string, Uint8Array>>) => {
		setProblem(undefined);
		setBusy("reading");
		try {
			const all = skillsFromFiles(await files());
			const broken = all.filter((skill) => skill.problem);
			const skills = all.filter((skill) => !skill.problem);
			if (broken.length)
				setProblem(
					broken.map((skill) => `${skill.root || skill.name}SKILL.md cannot be read: ${skill.problem}.`).join(" "),
				);
			else if (skills.length === 0) setProblem("No skills there: a skill is a folder with a SKILL.md file in it.");
			setFound(skills.length ? skills : undefined);
			setChosen(skills.map((_, index) => index));
		} catch (error) {
			setProblem(error instanceof Error ? error.message : "That could not be read.");
		} finally {
			setBusy(undefined);
		}
	};
	const readZip = (file: File) => read(async () => readZipFiles(new Uint8Array(await file.arrayBuffer())));
	const add = async () => {
		setBusy("adding");
		setProblem(undefined);
		setStopping(false);
		stopped.current = false;
		const failed: string[] = [];
		const left: number[] = [];
		for (const [turn, index] of chosen.entries()) {
			const skill = found![index]!;
			const untried = chosen.slice(turn + 1);
			try {
				await answerInTime(
					store.api.createSkill({
						name: skill.name,
						description: skill.description,
						content: skill.content,
						...(skill.ownerOnly ? { ownerOnly: true } : {}),
						...(skill.files.length ? { files: skill.files } : {}),
					}),
					(late) => {
						if (late) setChosen((list) => list.filter((other) => other !== index));
						onAdded();
					},
					SEND_FILES_MS,
				);
				if (!stopped.current) continue;
			} catch (error) {
				failed.push(`${skill.name}: ${error instanceof ApiError && error.message ? error.message : "not added"}`);
				left.push(index);
				if (!stopped.current && !(error instanceof ApiError && error.code === "timeout")) continue;
			}
			if (untried.length)
				failed.push(`${untried.length === 1 ? "1 skill was" : `${untried.length} skills were`} not sent.`);
			left.push(...untried);
			break;
		}
		onAdded();
		if (failed.length) {
			setProblem(failed.join(" "));
			setChosen(left);
			setBusy(undefined);
		} else onClose();
	};
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && busy !== "adding" && onClose()}
			title="Upload skills"
			width={560}
			footer={
				<>
					{found && (
						<Button
							variant="secondary"
							disabled={busy !== undefined}
							onClick={() => (setFound(undefined), setProblem(undefined))}
						>
							Choose another
						</Button>
					)}
					<span className="kb-create__spacer" />
					{busy === "adding" && chosen.length > 1 ? (
						<Button
							variant="secondary"
							disabled={stopping}
							onClick={() => ((stopped.current = true), setStopping(true))}
						>
							{stopping ? "Stopping after this one…" : "Stop"}
						</Button>
					) : (
						<Button variant="secondary" disabled={busy === "adding"} onClick={onClose}>
							Cancel
						</Button>
					)}
					{found && (
						<Button variant="primary" disabled={chosen.length === 0 || busy !== undefined} onClick={() => void add()}>
							{busy === "adding" ? "Adding…" : `Add ${chosen.length === 1 ? "1 skill" : `${chosen.length} skills`}`}
						</Button>
					)}
				</>
			}
		>
			<div className="kb-dialog__body kb-settings">
				{!found && (
					<div
						className="kb-skill-upload__drop"
						data-over={over}
						onDragOver={(event) => (event.preventDefault(), setOver(true))}
						onDragLeave={() => setOver(false)}
						onDrop={(event) => {
							event.preventDefault();
							setOver(false);
							const file = event.dataTransfer.files[0];
							if (file && /\.(zip|skill)$/i.test(file.name)) void readZip(file);
							else setProblem("Drop a .zip file here, or choose a folder.");
						}}
					>
						<span>{busy === "reading" ? "Reading…" : "Drop a skill's .zip here, or choose one."}</span>
						<span className="kb-settings__hint">
							A skill is a folder with SKILL.md, and its references, scripts and assets beside it. A zip or folder may
							hold several.
						</span>
						<div className="kb-skill-upload__buttons">
							<Button
								variant="secondary"
								size="sm"
								disabled={busy !== undefined}
								onClick={() => zipInput.current?.click()}
							>
								<FileArchive size={14} /> Choose zip
							</Button>
							<Button
								variant="secondary"
								size="sm"
								disabled={busy !== undefined}
								onClick={() => folderInput.current?.click()}
							>
								<FolderOpen size={14} /> Choose folder
							</Button>
						</div>
					</div>
				)}
				{problem && (
					<p className="kb-create__error kb-skill-file__problem" role="alert">
						{problem}
					</p>
				)}
				{found?.map((skill, index) => {
					const size = skill.files.reduce((sum, file) => sum + uploadSize(file), 0);
					return (
						<label key={`${skill.name}-${index}`} className="kb-recipe__check">
							<Checkbox
								checked={chosen.includes(index)}
								onCheckedChange={(checked) =>
									setChosen((list) => (checked ? [...list, index] : list.filter((other) => other !== index)))
								}
							/>
							<span>
								{skill.name}
								{skill.description && `: ${skill.description}`}
								<br />
								<span className="kb-skill-upload__files">
									{skill.files.length
										? `${skill.files.length === 1 ? "1 file" : `${skill.files.length} files`} · ${sizeText(size)}`
										: "Steps only"}
									{skill.skipped > 0 && ` · ${skill.skipped} left out (hidden, secret-looking, too large or too many)`}
								</span>
							</span>
						</label>
					);
				})}
				<input
					ref={zipInput}
					type="file"
					accept=".zip,.skill"
					hidden
					aria-label="Choose a zip"
					onChange={(event) => {
						const file = event.target.files?.[0];
						if (file) void readZip(file);
						event.target.value = "";
					}}
				/>
				<input
					ref={folderInput}
					type="file"
					hidden
					aria-label="Choose a folder"
					{...{ webkitdirectory: "" }}
					onChange={(event) => {
						const files = Array.from(event.target.files ?? []);
						if (files.length) void read(() => readPickedFolder(files));
						event.target.value = "";
					}}
				/>
			</div>
		</Dialog>
	);
}
