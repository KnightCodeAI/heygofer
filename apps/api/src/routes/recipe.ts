import type { Principal } from "@heygofer/core/auth";
import {
	botEntity,
	exportRecipe,
	instructionVersions,
	nameTaken,
	ownedBot,
	SettingsStore,
	updateBot,
} from "@heygofer/core/bots";
import { getFile, listFiles } from "@heygofer/core/files";
import { NotesStore, redactSecrets } from "@heygofer/core/memory";
import { createGroup, groupOf } from "@heygofer/core/groups";
import { PageStore } from "@heygofer/core/pages";
import { parseCron, RoutineStore } from "@heygofer/core/routines";
import { asUpload, keepableUploads, SkillLibrary } from "@heygofer/core/skills";
import { addCard, viewOfFrames } from "@heygofer/core/threads";
import { framesSince } from "@heygofer/db";
import { type Bot, type DroppedSkillFile, type Group, type Recipe, TEAM_FORMAT, TEAM_VERSION, type TeamFile, type Trigger, jsonbText } from "@heygofer/protocol";
import type { Sql } from "@heygofer/ports";
import { putFile } from "@heygofer/core/files";
import { type Handlers, HttpError, newBot, type RouteDependencies } from "./index.ts";
import { randomToken } from "@heygofer/core/auth";
import { guardedFetch } from "@heygofer/core/web";
import { publicOnlyFetch } from "@heygofer/adapters";
import { parseTeamFile } from "@heygofer/protocol";

import { sharedTeam } from "../team-links.ts";
import { readDoc, recordSecurityEvent, updateDoc, writeDoc } from "@heygofer/core/account";
import { emptyShared, SHARED_MEMORY, type SharedMemory, verifyPasskey } from "@heygofer/adapters";

const EXPORT_CHALLENGE = "export_challenge";
const EXPORT_CHALLENGE_MS = 5 * 60_000;

const hasPasskey = async (sql: Sql) => (await sql.query("SELECT 1 FROM passkeys LIMIT 1")).rows.length > 0;

export const RECIPE_HANDLERS: Handlers = {
	exportBot: async (deps, principal, { botId }) => (await botExport(deps, principal, botId)).recipe as never,
	duplicateBot: async (deps, principal, { botId }) => {
		const source = await deps.database.account(principal.accountId, async (sql) =>
			botEntity(sql, principal.accountId, await ownedBot(sql, botId)),
		);
		let name = `${source.name} copy`;
		for (let n = 2; await deps.database.account(principal.accountId, (sql) => nameTaken(sql, name)); n++)
			name = `${source.name} copy ${n}`;
		return newBot(deps, principal, {
			name,
			...(source.model ? { model: source.model } : {}),
			purpose: source.purpose,
			instructions: source.instructions,
			avatar: source.avatar,
			approvals: source.approvals,
			computerAccess: source.computerAccess,
			notify: source.notify,
			preparation: source.preparation,
			showTools: source.showTools,
			appIds: source.appIds,
			...(source.disabledTools ? { disabledTools: source.disabledTools } : {}),
		} as never);
	},
	restoreInstructions: async (deps, principal, { botId, version }) => {
		const bot = await deps.database.account(principal.accountId, async (sql) => {
			const found = (await instructionVersions(sql, principal.accountId, await ownedBot(sql, botId))).find(
				(candidate) => candidate.version === version,
			);
			if (!found) throw new HttpError(404, "not_found", `no version ${version}`);
			return updateBot(sql, principal.accountId, botId, { instructions: found.text });
		});
		return bot;
	},
	importRecipe: async (deps, principal, request) => {
		const { recipe } = request;
		const bot = await newBot(deps, principal, {
			name: recipe.profile.name,
			...(request.model ? { model: request.model } : {}),
			instructions: recipe.profile.description,
		} as never);
		const { unmatchedPlugins, droppedFiles } = await importParts(deps, principal, bot.id, request);
		if (recipe.gettingStarted && request.runSetup)
			await deps.tellBot(principal.accountId, bot.id, `Run the setup skill "${recipe.gettingStarted.skill}".`, `setup:${bot.id}`);
		const fresh = await deps.database.account(principal.accountId, (sql) =>
			botEntity(sql, principal.accountId, bot.id),
		);
		return { bot: fresh, unmatchedPlugins, droppedFiles };
	},
	exportTeam: async (deps, principal, { groupId }) => teamOf(deps, principal, groupId),
	getTeamLink: async (deps, principal, { groupId }) => {
		const { rows } = await deps.database.account(principal.accountId, (sql) =>
			sql.query<{ token: string }>("SELECT token FROM shared_teams WHERE group_id = $1", [groupId]),
		);
		return rows[0] ? { url: `${deps.appOrigin}/t/${rows[0].token}` } : {};
	},
	shareTeamLink: async (deps, principal, { groupId }) => {
		const { team, replaced } = await teamOf(deps, principal, groupId);
		const accountId = principal.accountId;
		const token = await deps.database.account(accountId, async (sql) => {
			const now = Date.now();
			const { rows } = await sql.query<{ token: string }>(
				"INSERT INTO shared_teams (token, account_id, group_id, team, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $5) ON CONFLICT (account_id, group_id) DO UPDATE SET team = excluded.team, updated_at = excluded.updated_at RETURNING token",
				[randomToken(18), accountId, groupId, jsonbText(team), now],
			);
			await recordSecurityEvent(sql, accountId, { kind: "data", text: `Shared the team "${team.name}" at a link` });
			return rows[0]!.token;
		});
		return { url: `${deps.appOrigin}/t/${token}`, replaced };
	},
	stopTeamLink: async (deps, principal, { groupId }) => {
		await deps.database.account(principal.accountId, async (sql) => {
			const { rowCount } = await sql.query("DELETE FROM shared_teams WHERE group_id = $1", [groupId]);
			if (rowCount) await recordSecurityEvent(sql, principal.accountId, { kind: "data", text: "Stopped sharing a team at a link" });
		});
		return { ok: true };
	},
	readTeamLink: async (deps, _principal, { url }) => {
		let link: URL;
		try {
			link = new URL(url.trim());
		} catch {
			throw new HttpError(400, "bad_link", "That is not a link.");
		}
		const own = /^\/t\/([A-Za-z0-9_-]{16,64})$/.exec(link.pathname);
		let json: unknown;
		if (own && link.origin === new URL(deps.appOrigin).origin) {
			json = await sharedTeam(deps, own[1]!);
			if (!json) throw new HttpError(404, "not_found", "No team is shared at that link any more.");
		} else {
			if (link.protocol !== "https:") throw new HttpError(400, "bad_link", "Team links start with https://.");
			const response = await guardedFetch(link.href, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) }, { allowPrivate: [], fetch: publicOnlyFetch() }).catch(() => undefined);
			const text = response?.ok ? await response.text().catch(() => "") : "";
			if (!text || text.length > 25 * 1024 * 1024) throw new HttpError(400, "bad_link", "No team file could be read at that link.");
			json = text;
		}
		try {
			return { team: parseTeamFile(json) };
		} catch (error) {
			throw new HttpError(400, "bad_team", error instanceof Error ? error.message : "That is not a team file.");
		}
	},

	importTeam: async (deps, principal, { team, bots: ticked, model }) => {
		const accountId = principal.accountId;
		const made = new Map<string, Bot>();
		const unmatched = new Set<string>();
		const dropped: DroppedSkillFile[] = [];
		for (const [index, entry] of team.bots.entries()) {
			if (!ticked.includes(index)) continue;
			const { recipe } = entry;
			let name = recipe.profile.name.trim() || "Bot";
			for (let n = 2; await deps.database.account(accountId, (sql) => nameTaken(sql, name)); n++) name = `${recipe.profile.name.trim()} ${n}`;
			const bot = await newBot(deps, principal, {
				name,
				...(model ? { model } : {}),
				instructions: recipe.profile.description,
				...(entry.purpose ? { purpose: entry.purpose } : {}),
			} as never);
			const all = (list: readonly unknown[]) => list.map((_, i) => i);
			const parts = await importParts(
				deps,
				principal,
				bot.id,
				{ recipe, origin: "other", memory: [], sharedMemory: [], skills: all(recipe.skills), routines: all(recipe.routines), plugins: all(recipe.plugins), runSetup: false },
				true,
			);
			for (const plugin of parts.unmatchedPlugins) unmatched.add(plugin);
			dropped.push(...parts.droppedFiles);
			made.set(entry.key, bot);
		}
		const groups: Group[] = [];
		for (const group of team.groups) {
			const members = group.members.map((key) => made.get(key)?.id);
			if (members.some((id) => id === undefined)) continue;
			const created = await deps.database.account(accountId, async (sql) => {
				const id = await createGroup(sql, accountId, { name: group.name, memberIds: members as string[], leadId: made.get(group.lead)!.id });
				return groupOf(sql, accountId, id);
			});
			if (created) groups.push(created);
		}
		const bots = await deps.database.account(accountId, async (sql) => Promise.all([...made.values()].map((bot) => botEntity(sql, accountId, bot.id))));
		return { bots, groups, unmatchedPlugins: [...unmatched], droppedFiles: dropped };
	},
	exportChallenge: async (deps, principal) => {
		const accountId = principal.accountId;
		return deps.database.account(accountId, async (sql) => {
			if (!(await hasPasskey(sql))) return {};
			const challenge = `export:${crypto.randomUUID()}`;
			await writeDoc(sql, accountId, EXPORT_CHALLENGE, { challenge, expiresAt: Date.now() + EXPORT_CHALLENGE_MS });
			return { challenge };
		});
	},
	exportAccount: async (deps, principal, { passkey }) => {
		const accountId = principal.accountId;
		const pending = await deps.database.account(accountId, async (sql) => {
			if (!(await hasPasskey(sql))) return undefined;
			const issued = await readDoc(sql, accountId, EXPORT_CHALLENGE, () => ({ challenge: "", expiresAt: 0 }));
			await writeDoc(sql, accountId, EXPORT_CHALLENGE, { challenge: "", expiresAt: 0 });
			return issued;
		});
		if (pending !== undefined) {
			const confirmed =
				pending.challenge !== "" &&
				pending.expiresAt > Date.now() &&
				passkey !== undefined &&
				(await verifyPasskey(deps.database, deps.appOrigin, accountId, pending.challenge, passkey));
			if (!confirmed)
				throw new HttpError(403, "passkey_required", "Confirm the export with your passkey, then try again.");
		}
		const botIds = await deps.database.account(accountId, async (sql) =>
			(await sql.query<{ id: string }>("SELECT id FROM bots ORDER BY created_at")).rows.map((row) => row.id),
		);
		const bots = [];
		for (const botId of botIds) bots.push(await botExport(deps, principal, botId));
		const { pages, fileRefs, skills, groups } = await deps.database.account(accountId, async (sql) => {
			const store = new PageStore(sql, accountId);
			const pages = [];
			for (const summary of await store.list("")) pages.push(await store.get(summary.id));
			const library = new SkillLibrary(sql, accountId);
			const skills = [];
			for (const skill of await library.list({ scope: "user" }))
				skills.push({
					name: skill.name,
					description: skill.description,
					content: skill.content,
					files: await skillFiles(library, skill),
				});
			const groups = (
				await sql.query<{ id: string; name: string; author: string | null; text: string | null; at: string | null }>(
					"SELECT g.id AS id, g.name AS name, m.author AS author, m.text AS text, m.at AS at FROM bot_groups g LEFT JOIN group_messages m ON m.group_id = g.id ORDER BY g.id, m.seq",
				)
			).rows.map((row) => ({ ...row, at: row.at === null ? null : Number(row.at) }));
			await recordSecurityEvent(sql, accountId, { kind: "data", text: "Exported the account's data" });
			const fileRefs = (await listFiles(sql, {})).filter((ref) => !isAccountExport(ref.name, ref.botId));
			return { pages, fileRefs, skills, groups };
		});
		const files = [];
		for (const ref of fileRefs) {
			const file = await getFile(deps.files, accountId, ref.id);
			if (file) files.push({ ref, base64: Buffer.from(file.body).toString("base64") });
		}
		const data = {
			exportedAt: new Date().toISOString(),
			chats: bots.map((bot) => ({ botId: bot.id, name: bot.name, messages: bot.chat })),
			groupChats: groups,
			notes: bots.map((bot) => ({ botId: bot.id, notes: bot.notes })),
			recipes: bots.map((bot) => bot.recipe),
			pages,
			files,
			skills,
		};
		const file = await putFile(
			deps.files,
			accountId,
			{ name: `${EXPORT_PREFIX}${data.exportedAt.slice(0, 10)}.json`, kind: "bot-output", mime: "application/json" },
			JSON.stringify(data),
		);
		return { fileId: file.id };
	},
};

const EXPORT_PREFIX = "heygofer-export-";
const isAccountExport = (name: string, botId: string | undefined) => !botId && name.startsWith(EXPORT_PREFIX) && name.endsWith(".json");

async function botExport(deps: RouteDependencies, principal: Principal, botId: string) {
	const accountId = principal.accountId;
	const view = viewOfFrames(await framesSince(deps.pool, accountId, botId, undefined));
	const chat = view.entries.flatMap((entry) =>
		entry.kind === "message" && entry.text ? [{ role: entry.role, ...(entry.from ? { from: entry.from } : {}), text: entry.text }] : [],
	);
	return deps.database.account(accountId, async (sql) => {
		await ownedBot(sql, botId);
		const settings = await new SettingsStore(sql, accountId, botId).read();
		const notes = (await new NotesStore(sql, accountId, botId).list()).map((note) => ({
			name: note.name,
			description: note.description,
			body: note.body,
			type: note.type,
			updatedAt: note.updatedAt,
		}));
		const library = new SkillLibrary(sql, accountId);
		const own = (await library.list({ botId })).filter((skill) => skill.scope === "bot" && skill.botId === botId);
		const skills: Recipe["skills"] = [];
		for (const skill of own) {
			const files = await skillFiles(library, skill);
			skills.push({
				name: skill.name,
				description: skill.description,
				content: skill.content,
				...(files.length ? { files } : {}),
			});
		}
		const recipe = exportRecipe({
			name: settings.name,
			instructions: settings.instructions,
			notes: notes.map((note) => ({ body: note.body, type: note.type ?? "fact", updatedAt: note.updatedAt ?? 0 })),
			skills,
			routines: (await new RoutineStore(sql, accountId, botId).list()).map((routine) => ({
				name: routine.name,
				prompt: routine.prompt,
			})),
			appIds: [],
		});
		return { id: botId, name: settings.name, chat, notes, recipe };
	});
}

async function skillFiles(
	library: SkillLibrary,
	skill: { id: string; files?: { path: string }[] },
): Promise<NonNullable<Recipe["skills"][number]["files"]>> {
	const files: NonNullable<Recipe["skills"][number]["files"]> = [];
	for (const file of skill.files ?? []) {
		const bytes = await library.readFile(skill.id, file.path);
		if (bytes) files.push(asUpload(file.path, bytes));
	}
	return files;
}

type ImportRequest = Parameters<NonNullable<Handlers["importRecipe"]>>[2];

async function importParts(
	deps: RouteDependencies,
	principal: Principal,
	botId: string,
	request: ImportRequest,
	own = false,
): Promise<{ unmatchedPlugins: string[]; droppedFiles: DroppedSkillFile[] }> {
	const accountId = principal.accountId;
	const { recipe } = request;
	const shared = request.origin === "self" ? request.sharedMemory : [];
	const catalog = await deps.connectorRoutes.connectors(accountId).catalog({});
	const plugins = recipe.plugins.filter((_, index) => request.plugins.includes(index));
	const matched = plugins.map(
		(plugin) =>
			catalog.find((entry) => entry.id === plugin.pluginId || entry.name.toLowerCase() === plugin.name.toLowerCase())
				?.id,
	);
	const droppedFiles: DroppedSkillFile[] = [];
	await deps.database.account(accountId, async (sql) => {
		const notes = new NotesStore(sql, accountId, botId);
		const sharedNotes: SharedMemory["notes"] = [];
		for (const [index, item] of recipe.memory.entries()) {
			if (!request.memory.includes(index) && !shared.includes(index)) continue;
			const note = { name: `imported-${index + 1}`, description: item.content.slice(0, 60), type: "fact" as const, body: item.content };
			if (shared.includes(index)) sharedNotes.push({ ...note, updatedAt: Date.now(), shared: true, outside: false });
			else await notes.write({ ...note, outside: request.origin === "other" });
		}
		if (sharedNotes.length > 0)
			await updateDoc(sql, accountId, SHARED_MEMORY, emptyShared, (doc: SharedMemory) => {
				const names = new Set(sharedNotes.map((note) => note.name));
				doc.notes = [...doc.notes.filter((note) => !names.has(note.name)), ...sharedNotes];
				return doc;
			});
		const library = new SkillLibrary(sql, accountId);
		for (const [index, skill] of recipe.skills.entries()) {
			if (!request.skills.includes(index)) continue;
			const fields = own
				? { name: skill.name, description: skill.description, content: skill.content, scope: "bot" as const, botId }
				: { name: skill.name, description: skill.description, content: skill.content, scope: "user" as const };
			const { kept, dropped } = keepableUploads(skill.files ?? []);
			await library.add({ ...fields, files: kept });
			droppedFiles.push(...dropped.map((file) => ({ skill: skill.name, ...file })));
		}
		const routines = new RoutineStore(sql, accountId, botId);
		for (const [index, routine] of recipe.routines.entries())
			if (request.routines.includes(index))
				await routines.create({
					name: routine.name,
					prompt: routine.content,
					triggers: scheduleOf(routine),
					grant: { actions: [], targets: [], limits: {} },
					active: false,
				});
		await updateBot(sql, accountId, botId, {
			appIds: matched.filter((id): id is string => id !== undefined),
		} as Partial<Bot>);
		if (recipe.gettingStarted) await addCard(sql, accountId, botId, { type: "run-setup", skill: recipe.gettingStarted.skill });
	});
	return { unmatchedPlugins: plugins.filter((_, index) => matched[index] === undefined).map((plugin) => plugin.name), droppedFiles };
}

function scheduleOf(routine: Recipe["routines"][number]): Trigger[] {
	const schedule = routine.schedule;
	if (!schedule) return [];
	try {
		parseCron(schedule.cron);
		new Intl.DateTimeFormat("en", { timeZone: schedule.timeZone });
	} catch {
		return [];
	}
	return [{ kind: "schedule", cron: schedule.cron.trim(), timeZone: schedule.timeZone }];
}

async function teamOf(deps: RouteDependencies, principal: Principal, groupId: string): Promise<{ team: TeamFile; replaced: number }> {
		const accountId = principal.accountId;
		const group = await deps.database.account(accountId, (sql) => groupOf(sql, accountId, groupId));
		if (!group) throw new HttpError(404, "not_found", "no such group");
		const catalog = await deps.connectorRoutes.connectors(accountId).catalog({});
		let replaced = 0;
		const clean = (text: string) => {
			const out = redactSecrets(text);
			if (out !== text) replaced++;
			return out;
		};
		const bots: TeamFile["bots"] = [];
		for (const botId of group.memberIds) {
			const { recipe } = await botExport(deps, principal, botId);
			const { purpose, appIds, routines } = await deps.database.account(accountId, async (sql) => ({
				purpose: (await new SettingsStore(sql, accountId, botId).read()).purpose,
				appIds: (await new SettingsStore(sql, accountId, botId).read()).appIds ?? [],
				routines: await new RoutineStore(sql, accountId, botId).list(),
			}));
			bots.push({
				key: botId,
				...(purpose ? { purpose: clean(purpose) } : {}),
				recipe: {
					...recipe,
					profile: { ...recipe.profile, description: clean(recipe.profile.description) },
					memory: [],
					skills: recipe.skills.map((skill) => ({
						...skill,
						content: clean(skill.content),
						...(skill.files
							? { files: skill.files.map((file) => (file.encoding === "base64" ? file : { ...file, content: clean(file.content) })) }
							: {}),
					})),
					routines: routines.map((routine) => {
						const schedule = routine.triggers.find((trigger) => trigger.kind === "schedule" && trigger.cron);
						return {
							name: routine.name,
							slug: routine.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "routine",
							description: routine.triggers.map((trigger) => trigger.kind).join(", ") || "by hand",
							content: clean(routine.prompt),
							...(schedule?.kind === "schedule" && schedule.cron ? { schedule: { cron: schedule.cron, timeZone: schedule.timeZone } } : {}),
						};
					}),
					plugins: appIds.flatMap((id) => {
						const entry = catalog.find((candidate) => candidate.id === id);
						return entry ? [{ name: entry.name, pluginId: entry.id }] : [];
					}),
				},
			});
		}
		const team: TeamFile = {
			format: TEAM_FORMAT,
			version: TEAM_VERSION,
			name: group.name,
			bots,
			groups: [{ name: group.name, members: group.memberIds, lead: group.leadId }],
		};
		return { team, replaced };
}
