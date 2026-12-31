import type { Principal } from "@heygofer/core/auth";
import { BotError, ownedBot } from "@heygofer/core/bots";
import { HelperAway } from "@heygofer/core/memory";
import { fetchGitHubSkills, importFromGitHub, NoSkills, previewDrafts, SkillError, SkillLibrary, Teaching, textOf, toBase64 } from "@heygofer/core/skills";
import { screensRecheck, stopTeaching } from "@heygofer/adapters";
import type { Sql } from "@heygofer/ports";
import { computerFor } from "./computer.ts";
import type { Handlers, RouteDependencies } from "./index.ts";
import { HttpError, localModelsConfig } from "./index.ts";

const notFound = (what: string) => new HttpError(404, "not_found", `no ${what}`);

function asHttp(error: unknown): unknown {
	if (error instanceof SkillError) return error.message.startsWith("no such") ? notFound(error.message.slice(3)) : new HttpError(400, "refused", error.message);
	if (error instanceof HelperAway) return new HttpError(400, "refused", error.message);
	if (error instanceof BotError) return new HttpError(error.status, error.code, error.message);
	return error;
}

const inLibrary = <T>(deps: RouteDependencies, principal: Principal, work: (skills: SkillLibrary, sql: Sql) => Promise<T>): Promise<T> =>
	deps.database.account(principal.accountId, async (sql) => {
		try {
			return await work(new SkillLibrary(sql, principal.accountId), sql);
		} catch (error) {
			throw asHttp(error);
		}
	});

export const SKILL_HANDLERS: Handlers = {
	listSkills: async (deps, principal, filter) => ({
		skills: await inLibrary(deps, principal, (skills) =>
			skills.list({
				...(filter.scope !== undefined ? { scope: filter.scope } : {}),
				...(filter.botId !== undefined ? { botId: filter.botId } : {}),
				...(filter.q !== undefined ? { q: filter.q } : {}),
			}),
		),
	}),
	createSkill: async (deps, principal, { botId, ...fields }) =>
		inLibrary(deps, principal, async (skills, sql) => {
			if (botId) await ownedBot(sql, botId);
			return skills.add({ ...fields, scope: botId ? "bot" : "user", ...(botId ? { botId } : {}) });
		}),
	updateSkill: async (deps, principal, { id, ...patch }) =>
		inLibrary(deps, principal, async (skills) => {
			await skills.update(id, {
				...(patch.name !== undefined ? { name: patch.name } : {}),
				...(patch.description !== undefined ? { description: patch.description } : {}),
				...(patch.content !== undefined ? { content: patch.content } : {}),
				...(patch.ownerOnly !== undefined ? { ownerOnly: patch.ownerOnly } : {}),
			}, "owner");
			await skills.markOwnerEdited(id);
			return (await skills.get(id))!;
		}),
	listSkillRevisions: async (deps, principal, { id }) =>
		inLibrary(deps, principal, async (skills) => {
			if (!(await skills.get(id))) throw new SkillError("no such skill");
			return { revisions: await skills.revisions(id) };
		}),
	restoreSkillRevision: async (deps, principal, { id, version }) =>
		inLibrary(deps, principal, async (skills) => {
			const restored = await skills.restore(id, Number(version), "owner");
			await skills.markOwnerEdited(id);
			return restored;
		}),
	deleteSkill: async (deps, principal, { id }) => {
		await inLibrary(deps, principal, (skills) => skills.delete(id));
		return { ok: true };
	},
	shareSkill: async (deps, principal, { id }) => inLibrary(deps, principal, (skills) => skills.share(id)),
	readSkillFile: async (deps, principal, { id, path }) => {
		const body = await inLibrary(deps, principal, (skills) => skills.readFile(id, path));
		if (!body) throw notFound("such file in that skill");
		const text = textOf(body);
		return { path, size: body.byteLength, ...(text === undefined ? { base64: toBase64(body) } : { text }) };
	},
	putSkillFile: async (deps, principal, { id, file }) =>
		inLibrary(deps, principal, async (skills) => {
			await skills.putFiles(id, [file]);
			await skills.markOwnerEdited(id);
			return (await skills.get(id))!;
		}),
	deleteSkillFile: async (deps, principal, { id, path }) =>
		inLibrary(deps, principal, async (skills) => {
			await skills.deleteFile(id, path);
			await skills.markOwnerEdited(id);
			return (await skills.get(id))!;
		}),
	previewGitHubSkills: async (_deps, _principal, { url }) => {
		try {
			return { skills: previewDrafts(await importFromGitHub(url)) };
		} catch (error) {
			if (error instanceof NoSkills) throw new HttpError(404, "no_skills", "that repository has no skills");
			throw new HttpError(400, "not_github", "paste a GitHub repository URL");
		}
	},
	addGitHubSkills: async (deps, principal, { url, names }) => {
		const found = await fetchGitHubSkills(url, names);
		const skills = await inLibrary(deps, principal, async (library) => {
			const added = [];
			for (const { uploads, ...draft } of found.skills) added.push(await library.add({ ...draft, files: uploads, scope: "user" }));
			return added;
		});
		return { skills, ...(found.missing ? { missing: found.missing } : {}) };
	},
	startTeaching: async (deps, principal, { botId, goal }) => {
		const started = await inLibrary(deps, principal, async (_skills, sql) => {
			await ownedBot(sql, botId);
			return new Teaching(sql, principal.accountId, botId).start(goal);
		});
		await screensRecheck(deps.computerRoutes.config, await computerFor(deps, principal, botId));
		return started;
	},
	stopTeaching: async (deps, principal, { botId, sessionId }) => {
		await inLibrary(deps, principal, (_skills, sql) => ownedBot(sql, botId));
		const draft = await stopTeaching(localModelsConfig(deps), principal.accountId, botId, sessionId).catch((error: unknown) => {
			throw asHttp(error);
		});
		await screensRecheck(deps.computerRoutes.config, await computerFor(deps, principal, botId));
		return draft;
	},
	discardTeaching: async (deps, principal, { botId, sessionId }) => {
		await inLibrary(deps, principal, async (_skills, sql) => {
			await ownedBot(sql, botId);
			await new Teaching(sql, principal.accountId, botId).discard(sessionId);
		});
		await screensRecheck(deps.computerRoutes.config, await computerFor(deps, principal, botId));
		return { ok: true };
	},
};
