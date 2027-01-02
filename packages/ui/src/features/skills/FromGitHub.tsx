import { ApiError, type SkillDraft } from "@heygofer/protocol";
import { useState } from "react";
import { Button } from "../../primitives/Button.tsx";
import { Dialog } from "../../primitives/Dialog.tsx";
import { Input } from "../../primitives/Input.tsx";
import { useToast } from "../../primitives/Toast.tsx";
import { answerInTime, SEND_FILES_MS, useStore } from "../../client/store.ts";
import { sizeText } from "../../shared/skill-files.ts";
import { Checkbox } from "../../primitives/Checkbox.tsx";

const said = (error: unknown, fallback: string) =>
	error instanceof ApiError && error.message ? error.message : error instanceof Error ? error.message : fallback;

export function FromGitHub({ onClose, onAdded }: { onClose: () => void; onAdded: () => void }) {
	const store = useStore();
	const toast = useToast();
	const [url, setUrl] = useState("");
	const [found, setFound] = useState<SkillDraft[]>();
	const [chosen, setChosen] = useState<string[]>([]);
	const [problem, setProblem] = useState<string>();
	const [busy, setBusy] = useState<"reading" | "adding">();
	const preview = async () => {
		setProblem(undefined);
		setBusy("reading");
		try {
			const { skills } = await store.api.previewGitHubSkills({ url: url.trim() });
			setFound(skills);
			setChosen(skills.map((s) => s.name));
		} catch (cause) {
			setProblem(said(cause, "Could not read that repository."));
		} finally {
			setBusy(undefined);
		}
	};
	const add = async () => {
		setProblem(undefined);
		setBusy("adding");
		try {
			const { skills, missing } = await answerInTime(
				store.api.addGitHubSkills({ url: url.trim(), names: chosen }),
				onAdded,
				SEND_FILES_MS,
			);
			onAdded();
			if (missing)
				toast({
					text: `Added ${skills.length === 1 ? "1 skill" : `${skills.length} skills`}`,
					detail: `${missing === 1 ? "1 file" : `${missing} files`} could not be brought from GitHub; the skills were added without ${missing === 1 ? "it" : "them"}.`,
					tone: "warning",
				});
			else toast({ text: `Added ${skills.length === 1 ? "1 skill" : `${skills.length} skills`}`, tone: "success" });
			onClose();
		} catch (cause) {
			setProblem(said(cause, "The skills were not added."));
			setBusy(undefined);
		}
	};
	const files =
		found?.filter((skill) => chosen.includes(skill.name)).reduce((sum, skill) => sum + (skill.files?.length ?? 0), 0) ??
		0;
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && busy !== "adding" && onClose()}
			title="Add skills from GitHub"
			width={560}
			footer={
				<>
					{busy === "adding" && files > 0 && (
						<span className="kb-settings__hint">Bringing {files === 1 ? "1 file" : `${files} files`}…</span>
					)}
					<span className="kb-create__spacer" />
					<Button variant="secondary" disabled={busy === "adding"} onClick={onClose}>
						Cancel
					</Button>
					{found ? (
						<Button variant="primary" disabled={chosen.length === 0 || busy !== undefined} onClick={() => void add()}>
							{busy === "adding" ? "Adding…" : `Add ${chosen.length === 1 ? "1 skill" : `${chosen.length} skills`}`}
						</Button>
					) : (
						<Button
							variant="primary"
							disabled={!/^https:\/\/github\.com\/[^/\s]+\/[^/\s]+/.test(url.trim()) || busy !== undefined}
							onClick={() => void preview()}
						>
							{busy === "reading" ? "Reading…" : "Preview"}
						</Button>
					)}
				</>
			}
		>
			<div className="kb-dialog__body kb-settings">
				<Input
					aria-label="Repository URL"
					placeholder="https://github.com/owner/repo"
					value={url}
					onChange={(e) => (setUrl(e.target.value), setFound(undefined))}
				/>
				{!found && !problem && (
					<p className="kb-settings__hint">
						A repository, or a folder in one (…/tree/main/skills). Each skill's references, scripts and assets come with
						it.
					</p>
				)}
				{problem && (
					<p className="kb-create__error kb-skill-file__problem" role="alert">
						{problem}
					</p>
				)}
				{found && found.length === 0 && <p className="kb-settings__hint">No skills found in that repository.</p>}
				{found?.map((skill) => {
					const size = skill.files?.reduce((sum, file) => sum + file.size, 0) ?? 0;
					return (
						<label key={skill.name} className="kb-recipe__check">
							<Checkbox
								checked={chosen.includes(skill.name)}
								onCheckedChange={(checked) =>
									setChosen((list) => (checked ? [...list, skill.name] : list.filter((n) => n !== skill.name)))
								}
							/>
							<span>
								{skill.name}
								{skill.description && `: ${skill.description}`}
								<br />
								<span className="kb-skill-upload__files">
									{skill.files?.length
										? `${skill.files.length === 1 ? "1 file" : `${skill.files.length} files`} · ${sizeText(size)}`
										: "Steps only"}
								</span>
							</span>
						</label>
					);
				})}
			</div>
		</Dialog>
	);
}
