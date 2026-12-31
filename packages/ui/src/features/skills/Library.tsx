import type { Skill } from "@heygofer/protocol";
import { ArrowUpRight, Plus, Sparkles, Upload } from "../../primitives/icons/index.ts";
import { useState } from "react";
import { BrowserDialog, Chips, Row, SearchRow, Section } from "../../primitives/browser.tsx";
import { BotAvatar } from "../../primitives/avatar/BotAvatar.tsx";
import { NotLoaded } from "../../primitives/settings-parts.tsx";
import { useBots, useResource, useStore } from "../../client/store.ts";
import { FromGitHub } from "./FromGitHub.tsx";
import { SkillEditor } from "./SkillEditor.tsx";
import { UploadSkills } from "./UploadSkills.tsx";

type Filter = "all" | "yours" | "apps" | "browse";

const GROUPS: { id: Exclude<Filter, "all">; title: string; matches: (skill: Skill) => boolean }[] = [
	{ id: "yours", title: "Your skills", matches: (s) => s.scope === "user" || s.scope === "bot" },
	{ id: "apps", title: "From apps", matches: (s) => s.scope === "app" },
	{ id: "browse", title: "Browse", matches: (s) => s.scope === "catalog" },
];

export function SkillsLibrary({ onClose }: { onClose: () => void }) {
	const { data: botList } = useBots();
	const ownerBot = (skill: Skill) =>
		skill.scope === "bot" ? botList?.bots.find((bot) => bot.id === skill.botId) : undefined;
	const ownerOf = (skill: Skill) =>
		skill.scope === "user"
			? "All bots"
			: skill.scope === "bot"
				? (botList?.bots.find((bot) => bot.id === skill.botId)?.name ?? "A bot")
				: undefined;
	const store = useStore();
	const { data, error, reload } = useResource("skills:all", (api) => api.listSkills({}));
	const [query, setQuery] = useState("");
	const [filter, setFilter] = useState<Filter>("all");
	const [editing, setEditing] = useState<Skill | "new">();
	const [github, setGithub] = useState(false);
	const [upload, setUpload] = useState(false);
	const needle = query.trim().toLowerCase();
	const skills = (data?.skills ?? []).filter(
		(s) => !needle || `${s.name} ${s.description}`.toLowerCase().includes(needle),
	);
	const refresh = () => store.reloadAll("skills:");
	return (
		<BrowserDialog
			title="Skills"
			onClose={onClose}
			side={
				<button type="button" className="kb-browser__connected" onClick={() => setEditing("new")}>
					<Plus size={14} /> New skill
				</button>
			}
		>
			<SearchRow
				label="Search skills"
				placeholder="Search skills"
				value={query}
				onChange={setQuery}
				side={
					<>
						<button type="button" className="kb-browser__side" onClick={() => setUpload(true)}>
							Upload
							<Upload size={14} className="kb-browser__side-arrow" />
						</button>
						<button type="button" className="kb-browser__side" onClick={() => setGithub(true)}>
							From GitHub
							<ArrowUpRight size={16} className="kb-browser__side-arrow" />
						</button>
					</>
				}
			/>
			<Chips
				label="Skill groups"
				value={filter}
				onChange={(next) => setFilter(next as Filter)}
				items={[{ value: "all", label: "All" }, ...GROUPS.map((g) => ({ value: g.id, label: g.title }))]}
			/>
			<div className="kb-browser__scroll">
				{!data && <NotLoaded error={error} onRetry={reload} />}
				{GROUPS.filter((g) => data && (filter === "all" || filter === g.id)).map((group) => (
					<Section key={group.id} title={group.title} empty={filter === group.id ? "Nothing here yet." : undefined}>
						{skills.filter(group.matches).map((skill) => (
							<Row
								key={skill.id}
								icon={
									ownerBot(skill) ? (
										<span className="kb-app-tile kb-app-tile--bot" data-avatar-box="" aria-hidden>
											<BotAvatar bot={ownerBot(skill)!} size={28} />
										</span>
									) : (
										<span className="kb-app-tile kb-app-tile--skill" data-app-icon="" aria-hidden>
											<Sparkles size={18} strokeWidth={1.75} />
										</span>
									)
								}
								title={skill.name}
								tag={ownerOf(skill)}
								detail={[
									skill.ownerOnly ? "Only when you name it" : "",
									skill.files?.length ? (skill.files.length === 1 ? "1 file" : `${skill.files.length} files`) : "",
									usedText(skill.usedAt, skill.uses),
									skill.description,
								]
									.filter(Boolean)
									.join(" · ")}
								onOpen={() => setEditing(skill)}
								action={
									group.id === "browse" ? (
										<button
											type="button"
											className="kb-pill"
											aria-label={`Add ${skill.name}`}
											onClick={() =>
												void store.api
													.createSkill({ name: skill.name, description: skill.description, content: skill.content })
													.then(refresh)
											}
										>
											Add
										</button>
									) : (
										<button
											type="button"
											className="kb-pill"
											aria-label={`Edit ${skill.name}${ownerOf(skill) ? ` (${ownerOf(skill)})` : ""}`}
											onClick={() => setEditing(skill)}
										>
											Edit
										</button>
									)
								}
							/>
						))}
					</Section>
				))}
			</div>
			{editing && (
				<SkillEditor
					skill={editing === "new" ? undefined : editing}
					onClose={() => setEditing(undefined)}
					onSaved={refresh}
				/>
			)}
			{github && <FromGitHub onClose={() => setGithub(false)} onAdded={refresh} />}
			{upload && <UploadSkills onClose={() => setUpload(false)} onAdded={refresh} />}
		</BrowserDialog>
	);
}

export function usedText(usedAt: number | undefined, uses?: number, now = Date.now()): string {
	if (!usedAt) return "Not used yet";
	const days = Math.floor((now - usedAt) / 86_400_000);
	const when =
		days < 1
			? "today"
			: days === 1
				? "yesterday"
				: days < 30
					? `${days} days ago`
					: new Date(usedAt).toLocaleDateString(undefined, { month: "short", day: "numeric" });
	if (uses && uses > 1) return `Used ${uses} times, last ${when}`;
	return days < 30 ? `Used ${when}` : `Last used ${when}`;
}
