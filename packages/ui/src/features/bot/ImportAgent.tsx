import {
	type DroppedSkillFile,
	isTeamFile,
	parseRecipe,
	parseTeamFile,
	type Recipe,
	type TeamFile,
} from "@heygofer/protocol";
import { Check, Copy, FileUp, FolderUp } from "../../primitives/icons/index.ts";
import { type ReactNode, useRef, useState } from "react";
import { Button } from "../../primitives/Button.tsx";
import { Textarea } from "../../primitives/Input.tsx";
import { useToast } from "../../primitives/Toast.tsx";
import { useCopy } from "../../primitives/use-copy.ts";
import { navigate } from "../../framework/routes.ts";
import { BOTS, useStore } from "../../client/store.ts";
import {
	type FolderImport,
	isEmptyImport,
	type ReadAgent,
	readFolder,
	readZip,
	recipeFromFiles,
} from "./agent-folder.ts";
import { describeError } from "./CreateBot.tsx";
import { cleanRecipe, defaultSelection, RecipePreview, type RecipeSelection } from "./RecipePreview.tsx";
import { TeamPreview } from "./TeamPreview.tsx";
import { useMoment } from "../../framework/hooks.ts";

export const COPY_PROMPT = `I'm moving you to HeyGofer. Write yourself out as one JSON block in exactly this shape, and nothing else:

{
  "profile": { "name": "your name", "description": "your full instructions, word for word" },
  "memory": [{ "kind": "profile", "content": "one thing you remember about me" }],
  "skills": [{ "name": "short-name", "description": "when to use it", "content": "the full steps" }],
  "routines": [{ "name": "name", "slug": "name", "description": "when it runs (its trigger, in words)", "content": "the full prompt it runs", "schedule": { "cron": "five fields, such as 0 8 * * 1-5", "timeZone": "an IANA time zone, such as America/New_York" } }],
  "plugins": [{ "name": "app name", "pluginId": "app id" }],
  "gettingStarted": { "skill": "the name of a skill above to run first, if any" }
}

Include every routine, skill and connected app you have, and everything you remember about me, one fact per memory entry. Give a routine's "schedule" only when it runs on a schedule, in that routine's own time zone; leave it out otherwise. Leave out passwords, keys, tokens and anything else secret. Leave out "gettingStarted" if there is no setup skill.`;

export function extractJson(text: string): string {
	const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
	return (fenced ? fenced[1]! : text).trim();
}

export function ImportAgent({ tabs, onCancel }: { tabs: ReactNode; onCancel: () => void }) {
	const store = useStore();
	const toast = useToast();
	const [text, setText] = useState("");
	const [recipe, setRecipe] = useState<Recipe>();
	const [selection, setSelection] = useState<RecipeSelection>();
	const [problem, setProblem] = useState<string>();
	const [own, setOwn] = useState(false);
	const [copied, tick] = useMoment(1500);
	const [busy, setBusy] = useState(false);
	const file = useRef<HTMLInputElement>(null);
	const folder = useRef<HTMLInputElement>(null);
	const [found, setFound] = useState<FolderImport & { name: string }>();
	const [team, setTeam] = useState<TeamFile>();
	const [teamBots, setTeamBots] = useState<number[]>([]);

	const readAgent = async (work: Promise<ReadAgent>) => {
		try {
			const picked = await work;
			const next = recipeFromFiles(picked.files, picked.paths, picked.name, picked.skillFiles);
			if (isEmptyImport(next)) {
				setProblem(
					"Nothing to import was found there. Pick the agent's own folder: the OpenClaw workspace (or all of .openclaw), or .hermes.",
				);
				return;
			}
			setText("");
			setRecipe(next.recipe);
			setSelection(defaultSelection(next.recipe));
			setFound({ ...next, name: picked.name });
			setProblem(undefined);
			setOwn(true);
		} catch (cause) {
			setProblem(cause instanceof Error ? cause.message : "That could not be read.");
		}
	};
	const read = (value: string) => {
		setFound(undefined);
		setText(value);
		setTeam(undefined);
		if (!value.trim()) {
			setRecipe(undefined);
			setProblem(undefined);
			return;
		}
		if (/^https?:\/\/\S+$/i.test(value.trim())) {
			setRecipe(undefined);
			setProblem(undefined);
			void store.api
				.readTeamLink({ url: value.trim() })
				.then(({ team: linked }) => {
					setTeam(linked);
					setTeamBots(linked.bots.map((_, index) => index));
				})
				.catch((cause: unknown) =>
					setProblem(
						cause instanceof Error && cause.message ? cause.message : "No team file could be read at that link.",
					),
				);
			return;
		}
		let json: unknown;
		try {
			json = JSON.parse(extractJson(value));
		} catch {
			json = undefined;
		}
		if (isTeamFile(json)) {
			setRecipe(undefined);
			try {
				const parsed = parseTeamFile(json);
				setTeam(parsed);
				setTeamBots(parsed.bots.map((_, index) => index));
				setProblem(undefined);
			} catch (cause) {
				setProblem(cause instanceof Error ? cause.message : "This team file could not be read.");
			}
			return;
		}
		try {
			const parsed = parseRecipe(extractJson(value));
			setRecipe(parsed);
			setSelection(defaultSelection(parsed));
			setProblem(undefined);
		} catch (cause) {
			setRecipe(undefined);
			setProblem(cause instanceof Error ? cause.message : "This is not a recipe.");
		}
	};
	const copyText = useCopy();
	const [blocked, setBlocked] = useState(false);
	const copy = async () => {
		if (await copyText(COPY_PROMPT)) tick();
		else setBlocked(true);
		setOwn(true);
	};
	const addTeam = async () => {
		if (!team || teamBots.length === 0) return;
		setBusy(true);
		try {
			const added = await store.api.importTeam({ team, bots: teamBots });
			store.reload(BOTS);
			if (added.unmatchedPlugins.length)
				toast({ text: "Not in the catalog yet", detail: added.unmatchedPlugins.join(", "), tone: "warning" });
			if (added.droppedFiles.length)
				toast({ text: "Some skill files were left out", detail: droppedDetail(added.droppedFiles), tone: "warning" });
			const group = added.groups[0];
			if (group) navigate({ name: "group", groupId: group.id });
			else if (added.bots[0]) navigate({ name: "bot", botId: added.bots[0].id, pane: "closed" });
		} catch (cause) {
			setProblem(describeError(cause));
		} finally {
			setBusy(false);
		}
	};
	const create = async () => {
		if (!recipe || !selection) return;
		setBusy(true);
		try {
			const { bot, unmatchedPlugins, droppedFiles } = await store.api.importRecipe({
				recipe: cleanRecipe(recipe, selection),
				origin: own ? "self" : "other",
				memory: selection.memory,
				sharedMemory: own ? selection.sharedMemory : [],
				skills: selection.skills,
				routines: selection.routines,
				plugins: selection.plugins,
				runSetup: selection.runSetup,
			});
			store.reload(BOTS);
			if (unmatchedPlugins.length)
				toast({ text: "Not in the catalog yet", detail: unmatchedPlugins.join(", "), tone: "warning" });
			if (droppedFiles.length)
				toast({ text: "Some skill files were left out", detail: droppedDetail(droppedFiles), tone: "warning" });
			navigate({ name: "bot", botId: bot.id, pane: "closed" });
		} catch (cause) {
			setProblem(describeError(cause));
		} finally {
			setBusy(false);
		}
	};

	return (
		<>
			<div className="kb-dialog__body kb-create__body kb-import">
				<p className="kb-import__intro">
					Send this prompt to the assistant or bot you are leaving, then paste its answer here. Coming from OpenClaw or
					Hermes? Choose its folder, or a zip of it: it is read on this device. Got a team's link? Paste it here.
				</p>
				<div className="kb-import__actions">
					<Button variant="secondary" size="sm" onClick={() => void copy()}>
						{copied ? <Check size={14} /> : <Copy size={14} />} {copied ? "Copied" : "Copy prompt"}
					</Button>
					<Button variant="secondary" size="sm" onClick={() => file.current?.click()}>
						<FileUp size={14} /> Choose a file
					</Button>
					<input
						ref={file}
						type="file"
						accept=".json,application/json,.zip,application/zip"
						hidden
						onChange={async (event) => {
							const picked = event.target.files?.[0];
							event.target.value = "";
							if (!picked) return;
							if (/\.zip$/i.test(picked.name))
								await readAgent(picked.arrayBuffer().then((buffer) => readZip(new Uint8Array(buffer), picked.name)));
							else read(await picked.text());
						}}
					/>
					<Button variant="secondary" size="sm" onClick={() => folder.current?.click()}>
						<FolderUp size={14} /> Choose a folder
					</Button>
					<input
						ref={(node) => {
							folder.current = node;
							node?.setAttribute("webkitdirectory", "");
						}}
						type="file"
						multiple
						hidden
						aria-label="Agent folder"
						onChange={async (event) => {
							const picked = [...(event.target.files ?? [])];
							event.target.value = "";
							if (picked.length > 0) await readAgent(readFolder(picked));
						}}
					/>
				</div>
				{blocked && (
					<Textarea
						aria-label="Prompt"
						readOnly
						rows={4}
						value={COPY_PROMPT}
						onFocus={(event) => event.currentTarget.select()}
					/>
				)}
				<Textarea
					aria-label="Paste"
					placeholder="Paste the answer, a recipe or a team file"
					className="kb-import__paste"
					value={text}
					spellCheck={false}
					onChange={(event) => read(event.target.value)}
					aria-invalid={problem ? true : undefined}
				/>
				{problem && (
					<p className="kb-create__error" role="alert">
						{problem}
					</p>
				)}
				{found && recipe && (
					<div className="kb-import__found" role="status">
						<p>
							Read from {found.name || "the folder"}
							{found.source === "another app" ? "" : ` (${found.source})`}. Tick what to bring over. After creating the
							bot:
						</p>
						<ul>
							{found.checklist.map((item) => (
								<li key={item}>{item}</li>
							))}
						</ul>
					</div>
				)}
				{recipe && selection && (
					<RecipePreview recipe={recipe} selection={selection} onChange={setSelection} own={own} />
				)}
				{team && <TeamPreview team={team} selected={teamBots} onChange={setTeamBots} />}
			</div>
			<footer className="kb-dialog__footer">
				{tabs}
				<span className="kb-create__spacer" />
				<Button variant="secondary" onClick={onCancel}>
					Cancel
				</Button>
				{team ? (
					<Button variant="primary" disabled={teamBots.length === 0 || busy} onClick={() => void addTeam()}>
						{teamBots.length === 1 ? "Add 1 bot" : `Add ${teamBots.length} bots`}
					</Button>
				) : (
					<Button variant="primary" disabled={!recipe || busy} onClick={() => void create()}>
						Create bot
					</Button>
				)}
			</footer>
		</>
	);
}

const droppedDetail = (files: readonly DroppedSkillFile[]) =>
	files
		.map((file) => `${file.skill}: ${file.reason.includes(file.path) ? "" : `${file.path}: `}${file.reason}`)
		.join(" ");
