import { AVATAR_SHAPES, type AvatarShape } from "../avatars.ts";
import type {
	Approval,
	Bot,
	ConversationView,
	Entry,
	FileKind,
	InboxItem,
	LocalModelServer,
	ModelRef,
	Onboarding,
	Page,
	PinnedMessage,
	Reaction,
	RoutineRunEntry,
	Run,
	SavedSteps,
	Skill,
	SkillRevision,
} from "../entities.ts";
import { type FakeSeed, defaultSeed } from "./seed.ts";
import { FakeHub, type ThreadKey } from "./socket.ts";
import { type FakeClock, manualClock } from "./stream.ts";
import {
	COMPUTER_TOUR,
	DEFAULT_REPLY,
	FakeHttpError,
	POINTER_PATH,
	TOUR_MS,
	TOUR_STEP_MS,
	WANTS_COMPUTER,
	WANTS_LOGIN,
	WANTS_PAGE,
	WANTS_SIGN_IN,
	defined,
} from "./support.ts";

const AFTER_FOUND = 4;

export function fakeContext(seed: FakeSeed = defaultSeed(), options: { clock?: FakeClock } = {}) {
	const vars: {
		counter: number;
		backupModels: ModelRef[];
		computerModel: ModelRef | undefined;
		feed: number | undefined;
		localServers: LocalModelServer[];
	} = {
		counter: 0,
		backupModels: [],
		computerModel: undefined,
		feed: undefined,
		localServers: [],
	};
	const state: FakeSeed = structuredClone(seed);
	const asksOwner = (item: InboxItem) =>
		!item.done && (item.kind === "approval" || item.kind === "question" || item.kind === "takeover");
	for (const item of state.inbox.filter(asksOwner)) {
		const asking = state.bots.find((b) => b.id === item.botId);
		if (asking) asking.needsYou = true;
	}
	for (const managerId of Object.keys(state.managed)) {
		const manager = state.bots.find((b) => b.id === managerId);
		if (manager) manager.manager = true;
	}
	const clock = options.clock ?? manualClock();
	const executions = new Map<string, number>();
	const enrollments = new Map<string, { provider: string; expiresAt: number }>();
	const pageHistory = new Map<string, Page[]>();
	const shared = new Map<string, string>();
	const uploads = new Map<
		string,
		{ meta: { name: string; mime: string; kind: FileKind; botId?: string }; size: number; received: Set<number> }
	>();
	const newId = (prefix: string) => `${prefix}-${++vars.counter}`;
	const now = () => clock.now();
	const exported = (name: string, mime: string, size: number, botId?: string) => {
		const file = { id: newId("file"), name, mime, size, kind: "bot-output" as const, botId, createdAt: now() };
		state.files.push(file);
		return { fileId: file.id };
	};
	const skillFiles = new Map<string, Map<string, { content: string; encoding?: "utf8" | "base64" }>>();
	const pins = new Map<string, PinnedMessage[]>();
	const savedSteps = new Map<string, SavedSteps[]>();
	const skillRevisions = new Map<string, SkillRevision[]>();
	const fileSize = (file: { content: string; encoding?: string }) =>
		file.encoding === "base64"
			? Math.floor((file.content.length * 3) / 4) - (file.content.match(/=+$/)?.[0].length ?? 0)
			: new TextEncoder().encode(file.content).length;
	const withFiles = (
		skill: Skill,
		files: { path: string; content: string; encoding?: "utf8" | "base64" }[] = [],
	): Skill => {
		const own = skillFiles.get(skill.id) ?? new Map();
		for (const file of files) own.set(file.path, { content: file.content, encoding: file.encoding });
		skillFiles.set(skill.id, own);
		const list = [...own]
			.map(([path, file]) => ({ path, size: fileSize(file) }))
			.sort((a, b) => a.path.localeCompare(b.path));
		if (list.length) skill.files = list;
		else delete skill.files;
		skill.updatedAt = now();
		return skill;
	};
	const hub: FakeHub = new FakeHub(structuredClone(state.threads), {
		clock,
		accountId: state.account.id,
		replyFor: (botId) => state.replies[botId] ?? DEFAULT_REPLY,
		group: (groupId) => {
			const group = state.groups.find((g) => g.id === groupId);
			if (!group) return undefined;
			const names = Object.fromEntries(state.bots.map((b) => [b.id, b.name]));
			return { memberIds: group.memberIds, leadId: group.leadId, names };
		},
		onRunState: (botId, running, prompt) => {
			const bot = state.bots.find((b) => b.id === botId);
			if (!bot) return;
			bot.status = running ? "working" : "idle";
			bot.lastActivityAt = now();
			hub.emit({ kind: "bot", bot });
			const tour = state.computer.status === "awake" && WANTS_COMPUTER.test(prompt);
			if (running && state.computer.status === "awake" && !tour)
				POINTER_PATH.forEach(([x, y, click], index) =>
					clock.setTimeout(() => hub.emit({ kind: "cursor", botId, x, y, click }), 300 + index * 700),
				);
			if (running && tour)
				COMPUTER_TOUR.forEach((step, index) =>
					clock.setTimeout(
						() => {
							if (bot.status !== "working") return;
							hub.emit({ kind: "screen-step", botId, label: step.label });
							if (step.at) {
								const [x, y, click] = step.at;
								hub.emit({ kind: "cursor", botId, x, y, click });
							}
						},
						200 + index * TOUR_STEP_MS,
					),
				);
			if (!running && WANTS_PAGE.test(prompt))
				hub.postCard(botId, { type: "page", pageId: "roadmap", title: "Roadmap", version: 1 });
			if (!running && WANTS_LOGIN.test(prompt))
				hub.postCard(botId, {
					type: "secret-request",
					name: "example.com",
					origin: "https://example.com",
					kind: "login",
					state: "open",
					saved: [{ id: "v-example", name: "Work account" }],
				});
			if (!running && tour && WANTS_SIGN_IN.test(prompt)) {
				const reason = "Sign in to example.com";
				const entryId = hub.postCard(botId, { type: "takeover", reason, state: "requested" });
				const item: InboxItem = {
					id: `in-${entryId}-${botId}`,
					kind: "takeover",
					botId,
					title: reason,
					entryId,
					createdAt: now(),
					pinned: false,
					done: false,
					read: false,
				};
				state.inbox.push(item);
				hub.emit({ kind: "inbox", item });
				changed(Object.assign(bot, { needsYou: true }));
			}
		},
		computerTime: (_botId, prompt) => (state.computer.status === "awake" && WANTS_COMPUTER.test(prompt) ? TOUR_MS : 0),
		onAnswered: (entryId) => {
			for (const item of state.inbox)
				if (item.entryId === entryId && item.kind === "takeover") {
					const screens = state.computer.screens.filter((s) => s.botId !== item.botId);
					state.computer.screens = [...screens, { botId: item.botId, controller: "bot" }];
					hub.emit({ kind: "computer", state: state.computer });
				}
			settleInbox((item) => item.entryId === entryId);
		},
	});
	const threadView = (key: ThreadKey) => hub.view(key);
	const find = <T extends { id: string }>(list: T[], id: string, what: string): T => {
		const item = list.find((entry) => entry.id === id);
		if (!item) throw new FakeHttpError(404, "not_found", `no ${what} ${id}`);
		return item;
	};
	const bot = (id: string) => find(state.bots, id, "bot");
	const changed = (b: Bot) => {
		hub.emit({ kind: "bot", bot: b });
		return b;
	};
	function settleInbox(match: (item: InboxItem) => boolean): void {
		for (const item of state.inbox.filter(match)) {
			item.done = true;
			item.read = true;
			hub.emit({ kind: "inbox", item });
			const waiting = state.inbox.some((other) => other.botId === item.botId && asksOwner(other));
			const owner = state.bots.find((b) => b.id === item.botId);
			if (owner && owner.needsYou && !waiting) changed(Object.assign(owner, { needsYou: false }));
		}
	}
	const localModels = () => ({ servers: vars.localServers, desktopOnline: true });
	const githubSettings = () => ({
		installUrl: "https://github.com/apps/knightcode-bots/installations/new",
		githubLinked: true,
		installations: [
			{
				id: "1",
				account: "ada-test",
				organization: false,
				repositories: "selected" as const,
				manageUrl: "https://github.com/settings/installations/1",
			},
		],
	});
	function slug(name: string, taken: (candidate: string) => boolean): string {
		const base =
			name
				.toLowerCase()
				.replace(/[^a-z0-9]+/g, "-")
				.replace(/^-|-$/g, "") || "bot";
		let candidate = base;
		for (let n = 2; taken(candidate); n++) candidate = `${base}-${n}`;
		return candidate;
	}
	function chosenModel(model: Bot["model"] | undefined): Bot["model"] {
		const chosen = model ?? state.account.defaultModel;
		if (!chosen) throw new FakeHttpError(400, "model_required", "choose a model for this bot");
		return chosen;
	}
	function makeBot(fields: Partial<Bot> & Pick<Bot, "name" | "model">): Bot {
		const id = slug(fields.name, (candidate) => state.bots.some((b) => b.id === candidate));
		const shape: AvatarShape = AVATAR_SHAPES[state.bots.length % AVATAR_SHAPES.length]!;
		const created: Bot = {
			id,
			purpose: "",
			instructions: "",
			instructionsVersion: 1,
			avatar: { shape, color: "blue" },
			approvals: "default",
			computerAccess: true,
			notify: "input",
			preparation: true,
			suggestSkills: true,
			finishCheck: true,
			showTools: false,
			appIds: state.catalog.filter((entry) => entry.connection?.status === "connected").map((entry) => entry.id),
			status: "idle",
			pinned: false,
			archived: false,
			unread: 0,
			needsYou: false,
			createdAt: now(),
			...fields,
		};
		state.bots.push(created);
		state.instructionVersions[id] = [
			{ version: 1, text: created.instructions, createdAt: now(), author: { kind: "user" } },
		];
		return changed(created);
	}
	function updateBot(id: string, patch: Partial<Bot>): Bot {
		const target = bot(id);
		const fields = defined(patch);
		if (fields.instructions !== undefined && fields.instructions !== target.instructions) {
			target.instructionsVersion += 1;
			(state.instructionVersions[id] ??= []).push({
				version: target.instructionsVersion,
				text: fields.instructions,
				createdAt: now(),
				author: { kind: "user" },
			});
		}
		return changed(Object.assign(target, fields));
	}
	const speechKeys = new Set<string>();
	function startRun(
		botId: string,
		title: string,
		routineRun?: { id: string } & Pick<RoutineRunEntry, "source" | "title"> &
			Partial<Pick<RoutineRunEntry, "appId" | "event">>,
	): Run {
		const run: Run = {
			id: newId("run"),
			botId,
			routineId: routineRun?.id,
			title,
			startedBy: routineRun ? (routineRun.source === "webhook" ? "webhook" : "routine") : "user",
			status: "running",
			startedAt: now(),
		};
		state.runs.unshift(run);
		const routine = routineRun ? state.routines.find((candidate) => candidate.id === routineRun.id) : undefined;
		const key: ThreadKey = `bot:${botId}`;
		const entryId = routine ? newId("run-entry") : undefined;
		if (routine && routineRun && entryId) {
			const entry: Entry = {
				kind: "routine-run",
				id: entryId,
				createdAt: run.startedAt,
				routineId: routine.id,
				name: routine.name,
				source: routineRun.source,
				title: routineRun.title,
				...(routineRun.appId ? { appId: routineRun.appId } : {}),
				...(routineRun.event ? { event: routineRun.event } : {}),
				prompt: routine.prompt.trim(),
				status: "running",
				messages: [],
			};
			hub.commit(key, [["p", ["entries"], threadView(key).entries.length, 0, [entry]]]);
		}
		clock.setTimeout(() => {
			const index = entryId ? threadView(key).entries.findIndex((entry) => entry.id === entryId) : -1;
			if (run.status !== "running") {
				if (index >= 0) hub.commit(key, [["s", ["entries", index, "status"], "stopped"]]);
				return;
			}
			run.status = "succeeded";
			run.endedAt = now();
			if (index >= 0)
				hub.commit(key, [
					["s", ["entries", index, "status"], "done"],
					[
						"s",
						["entries", index, "messages"],
						[{ id: newId("msg"), text: state.replies[botId] ?? DEFAULT_REPLY, createdAt: run.endedAt }],
					],
				]);
		}, 1_500);
		return run;
	}
	const message = (entry: Entry) => (entry.kind === "message" ? entry : undefined);
	function settleApproval(approval: Approval, outcome: "allowed" | "denied" | "expired"): void {
		approval.state = outcome;
		if (outcome === "allowed") approval.outcome = "sending";
		hub.patchCards(
			(e) => e.kind === "card" && e.card.type === "approval" && e.card.approval.id === approval.id,
			(index) => [
				["s", ["entries", index, "card", "approval", "state"], outcome],
				...(outcome === "allowed"
					? [["s", ["entries", index, "card", "approval", "outcome"], "sending"] as const]
					: []),
			],
		);
		settleInbox((item) => item.approvalId === approval.id);
		hub.emit({ kind: "approval", approval });
	}
	function expireDue(): void {
		for (const approval of state.approvals)
			if (approval.state === "pending" && now() > approval.expiresAt) settleApproval(approval, "expired");
	}
	function wholeThread(key: ThreadKey): Entry[] {
		const { entries, from } = threadView(key);
		const older = state.olderEntries?.[key] ?? [];
		return older.length === 0 ? entries : [...older, ...entries.slice(entries.findIndex((entry) => entry.id === from))];
	}
	function history(
		key: ThreadKey,
		{ before, around, limit = 50 }: { before?: string; around?: string; limit?: number },
		keep: (entry: Entry) => boolean = () => true,
	): ConversationView {
		const whole = wholeThread(key);
		const place = before === undefined ? whole.length : whole.findIndex((entry) => entry.id === before);
		if (!around && place < 0 && key.startsWith("bot:"))
			throw new FakeHttpError(
				400,
				"unknown_place",
				"There is no such place in this chat. Send the last page's `from`.",
			);
		const entries = whole.filter(keep);
		const at = entries.findIndex((entry) => entry.id === around);
		const stop = around ? at + 1 + AFTER_FOUND : place < 0 ? entries.length : whole.slice(0, place).filter(keep).length;
		const page = entries.slice(Math.max(0, stop - limit), stop);
		const hasEarlier = stop > limit;
		return {
			entries: around && at < 0 ? [] : page,
			running: threadView(key).running,
			hasEarlier,
			...(hasEarlier && page[0] ? { from: page[0].id } : {}),
		};
	}
	function react(key: ThreadKey, entryId: string, emoji: string): { ok: true; reactions: Reaction[] } {
		const index = threadView(key).entries.findIndex((e) => e.id === entryId);
		const found = threadView(key).entries[index] ?? state.olderEntries?.[key]?.find((e) => e.id === entryId);
		const entry = found && message(found);
		if (!entry) throw new FakeHttpError(404, "not_found", `no message ${entryId}`);
		const reactions = (entry.reactions ?? []).map((r) => ({ ...r }));
		const existing = reactions.find((r) => r.emoji === emoji);
		if (!existing) reactions.push({ emoji, count: 1, mine: true });
		else if (existing.mine) Object.assign(existing, { count: existing.count - 1, mine: false });
		else Object.assign(existing, { count: existing.count + 1, mine: true });
		const left = reactions.filter((r) => r.count > 0);
		if (index < 0) entry.reactions = left;
		else hub.commit(key, [["s", ["entries", index, "reactions"], left]]);
		return { ok: true, reactions: left };
	}
	function savePage(page: Page, patch: Partial<Page>): Page {
		const versions = pageHistory.get(page.id) ?? [];
		versions.push(structuredClone(page));
		pageHistory.set(page.id, versions);
		return Object.assign(page, patch, { version: page.version + 1, updatedAt: now() });
	}
	function pageVersion(id: string, version: string): Page {
		const page = find(state.pages, id, "page");
		const wanted = Number(version);
		const found = page.version === wanted ? page : pageHistory.get(id)?.find((p) => p.version === wanted);
		if (!found) throw new FakeHttpError(404, "not_found", `no version ${version} of ${id}`);
		return found;
	}
	function testRoutineId(routineId: string): string {
		const routine = find(state.routines, routineId, "routine");
		return startRun(routine.botId, routine.name, { id: routine.id, source: "test", title: "Test run" }).id;
	}
	function cardEntry(entryId: string): { matterId?: string } | undefined {
		for (const b of state.bots)
			for (const entry of threadView(`bot:${b.id}`).entries)
				if (entry.id === entryId && entry.kind === "card" && entry.card.type === "nudge")
					return { matterId: entry.card.matterId };
		return undefined;
	}

	const markOnboarding = (id: Onboarding["items"][number]["id"]) => {
		const item = state.onboarding.items.find((candidate) => candidate.id === id);
		if (item) item.done = true;
	};

	return {
		vars,
		markOnboarding,
		state,
		clock,
		executions,
		enrollments,
		pageHistory,
		shared,
		uploads,
		newId,
		now,
		exported,
		skillFiles,
		pins,
		savedSteps,
		skillRevisions,
		fileSize,
		withFiles,
		hub,
		threadView,
		wholeThread,
		find,
		bot,
		changed,
		settleInbox,
		localModels,
		githubSettings,
		slug,
		chosenModel,
		makeBot,
		updateBot,
		speechKeys,
		startRun,
		message,
		settleApproval,
		expireDue,
		history,
		react,
		savePage,
		pageVersion,
		testRoutineId,
		cardEntry,
	};
}

export type FakeContext = ReturnType<typeof fakeContext>;
