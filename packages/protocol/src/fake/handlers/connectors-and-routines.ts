import type { CapLimits, CapState, CatalogEntry, Skill } from "../../entities.ts";
import { hasReminded, isReminder } from "../../entities/conversations.ts";
import { freeRoutineColor } from "../../routine-colors.ts";
import type { FakeContext } from "../context.ts";
import {
	APP_EVENTS,
	FAKE_BOT_TOOLS,
	FAKE_SERVER_TOOLS,
	FakeHttpError,
	GITHUB_FILES,
	type Handlers,
	defined,
	safeHost,
} from "../support.ts";

const registersNoApps = (url: string) => safeHost(url)?.startsWith("no-registration.") === true;

export function connectorHandlers(ctx: FakeContext, handlers: Handlers) {
	const {
		markOnboarding,
		vars,
		state,
		newId,
		now,
		skillFiles,
		skillRevisions,
		fileSize,
		withFiles,
		hub,
		find,
		bot,
		slug,
		startRun,
	} = ctx;
	return {
		listCatalog: ({ q, category }) => {
			const needle = q?.toLowerCase();
			return {
				entries: state.catalog.filter(
					(e) =>
						(category === undefined || e.category === category) &&
						(!needle || `${e.name} ${e.maker} ${e.description}`.toLowerCase().includes(needle)),
				),
			};
		},
		listBotTools: ({ botId }) => ({
			tools: FAKE_BOT_TOOLS.map((tool) => ({
				...tool,
				enabled: !(bot(botId).disabledTools ?? []).includes(tool.name),
			})),
		}),
		getCatalogEntry: ({ appId }) => find(state.catalog, appId, "app"),
		listAppEvents: ({ appId }) => ({ events: APP_EVENTS[find(state.catalog, appId, "app").id] ?? [] }),
		listAppKeyFields: () => ({ fields: [] }),
		connectApp: ({ appId, skills, client }) => {
			const entry = find(state.catalog, appId, "app");
			if (client && entry.signIn)
				entry.signIn = { callbackUrl: entry.signIn.callbackUrl, ...(client.id ? { clientId: client.id } : {}) };
			if (entry.url && registersNoApps(entry.url) && !entry.signIn?.clientId)
				throw new FakeHttpError(
					400,
					"connector",
					"This server does not register apps by itself. Add a client ID from its developer settings.",
				);
			if (entry.connection?.status !== "connected")
				for (const one of state.bots) if (!one.appIds.includes(appId)) one.appIds = [...one.appIds, appId];
			entry.connection = { status: "connected", connectedAt: now() };
			if (entry.custom) {
				entry.health = { status: "ok", checkedAt: now(), toolCount: FAKE_SERVER_TOOLS.length };
				entry.tools = FAKE_SERVER_TOOLS;
			}
			markOnboarding("app");
			if (skills)
				for (const skill of entry.skills)
					if (!state.skills.some((s) => s.appId === appId && s.name === skill.name))
						state.skills.push({
							id: newId("sk"),
							name: skill.name,
							description: skill.description,
							content: skill.description,
							scope: "app",
							appId,
							updatedAt: now(),
						});
			return { entry };
		},
		disconnectApp: ({ appId }) => {
			const entry = find(state.catalog, appId, "app");
			const signedIn = entry.connection !== undefined && entry.signIn !== undefined;
			entry.connection = undefined;
			return { ok: true, ...(signedIn ? { stillAllowed: true } : {}) };
		},
		updateConnection: ({ appId, ...patch }) => Object.assign(find(state.catalog, appId, "app"), defined(patch)),
		addCustomServer: ({ name, url, auth }) => {
			const host = safeHost(url);
			if (!host || !url.startsWith("https://"))
				throw new FakeHttpError(400, "invalid", "a remote MCP server is reached over https");
			const entry: CatalogEntry = {
				id: slug(name, (c) => state.catalog.some((e) => e.id === c)),
				name,
				maker: host,
				category: "developer" as const,
				icon: "",
				description: "Your own MCP server.",
				auth: auth?.kind === "oauth" ? "oauth" : auth?.kind === "token" || auth?.kind === "header" ? "api_key" : "none",
				skills: [],
				permissions: { reads: "auto" as const, writes: "approval" as const, tools: {} },
				custom: true,
				url,
				...(auth?.kind === "oauth"
					? {
							signIn: {
								callbackUrl: "https://app.example/api/mcp/callback",
								...(auth.clientId ? { clientId: auth.clientId } : {}),
							},
						}
					: {}),
				...(registersNoApps(url)
					? {}
					: {
							connection: { status: "connected" as const, connectedAt: now() },
							health: { status: "ok" as const, checkedAt: now(), toolCount: FAKE_SERVER_TOOLS.length },
							tools: FAKE_SERVER_TOOLS,
						}),
			};
			state.catalog.push(entry);
			return entry;
		},
		searchServerRegistry: ({ q }) => ({
			servers: [
				{
					name: "app.example/notes",
					title: `${q} notes`,
					description: "A server the registry lists.",
					url: "https://mcp.example.com/mcp",
				},
			],
		}),
		testServer: ({ url, auth }) => {
			const host = safeHost(url);
			if (!host || !url.startsWith("https://"))
				return { ok: false, tools: [], error: "A remote MCP server is reached over https." };
			if (host.startsWith("down.")) return { ok: false, tools: [], error: `${host} did not answer.` };
			if (host.startsWith("auth.") && (!auth || auth.kind === "none"))
				return { ok: false, tools: [], needsSignIn: true, error: "This server needs a sign-in." };
			return { ok: true, tools: FAKE_SERVER_TOOLS.map((tool) => tool.name) };
		},
		checkConnection: ({ appId }) => {
			const entry = find(state.catalog, appId, "app");
			if (entry.custom) entry.health = { status: "ok", checkedAt: now(), toolCount: entry.tools?.length ?? 0 };
			return entry;
		},
		removeCustomServer: ({ appId }) => {
			const entry = find(state.catalog, appId, "app");
			if (!entry.custom) throw new FakeHttpError(400, "invalid", "only your own servers can be removed");
			state.catalog.splice(state.catalog.indexOf(entry), 1);
			for (const bot of state.bots) bot.appIds = bot.appIds.filter((id) => id !== appId);
			return { ok: true, ...(entry.connection && entry.signIn ? { stillAllowed: true } : {}) };
		},

		listHelperPresets: () => ({ presets: [] }),
		listSkills: ({ scope, botId, q }) => {
			const needle = q?.toLowerCase();
			return {
				skills: state.skills.filter(
					(s) =>
						(scope === undefined || s.scope === scope) &&
						(botId === undefined || s.botId === undefined || s.botId === botId) &&
						(!needle || `${s.name} ${s.description}`.toLowerCase().includes(needle)),
				),
			};
		},
		createSkill: ({ botId, files, ...fields }) => {
			const skill = withFiles(
				{ id: newId("sk"), ...fields, scope: botId ? "bot" : "user", botId, updatedAt: now() },
				files,
			);
			state.skills.push(skill);
			return skill;
		},
		readSkillFile: ({ id, path }) => {
			const file = skillFiles.get(id)?.get(path);
			if (!file) throw new FakeHttpError(404, "not_found", "no such file in that skill");
			return {
				path,
				size: fileSize(file),
				...(file.encoding === "base64" ? { base64: file.content } : { text: file.content }),
			};
		},
		putSkillFile: ({ id, file }) => withFiles(find(state.skills, id, "skill"), [file]),
		deleteSkillFile: ({ id, path }) => {
			const skill = find(state.skills, id, "skill");
			skillFiles.get(id)?.delete(path);
			return withFiles(skill, []);
		},
		updateSkill: ({ id, ...patch }) => {
			const skill = find(state.skills, id, "skill");
			const list = skillRevisions.get(id) ?? [];
			skillRevisions.set(id, [
				{
					version: (list[0]?.version ?? 0) + 1,
					name: skill.name,
					description: skill.description,
					content: skill.content,
					writtenAt: skill.updatedAt,
					replacedAt: now(),
					replacedBy: "owner",
				},
				...list,
			]);
			return Object.assign(skill, defined(patch), { updatedAt: now() });
		},
		listSkillRevisions: ({ id }) => {
			find(state.skills, id, "skill");
			return { revisions: skillRevisions.get(id) ?? [] };
		},
		restoreSkillRevision: ({ id, version }) => {
			const revision = (skillRevisions.get(id) ?? []).find((entry) => entry.version === Number(version));
			if (!revision) throw new FakeHttpError(404, "not_found", "no such version of that skill");
			return handlers.updateSkill({
				id,
				name: revision.name,
				description: revision.description,
				content: revision.content,
			});
		},
		deleteSkill: ({ id }) => {
			state.skills = state.skills.filter((s) => s.id !== id);
			return { ok: true };
		},
		shareSkill: ({ id }) =>
			Object.assign(find(state.skills, id, "skill"), { scope: "user" as const, botId: undefined }),
		previewGitHubSkills: ({ url }) => {
			const files = Object.entries(GITHUB_FILES).map(([path, content]) => ({ path, size: content.length }));
			if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+/.test(url))
				throw new FakeHttpError(400, "not_github", "paste a GitHub repository URL");
			if (url.endsWith("/empty")) throw new FakeHttpError(404, "no_skills", "that repository has no skills");
			return {
				skills: [
					{
						name: "release-notes",
						description: "Write release notes from merged PRs",
						content: "Group merged PRs by area and write one line each.",
						files,
					},
				],
			};
		},
		addGitHubSkills: ({ names }) => {
			const added = names.map((name): Skill =>
				withFiles(
					{
						id: newId("sk"),
						name,
						description: "Write release notes from merged PRs",
						content: "Group merged PRs by area and write one line each.",
						scope: "user",
						updatedAt: now(),
					},
					Object.entries(GITHUB_FILES).map(([path, content]) => ({ path, content })),
				),
			);
			state.skills.push(...added);
			return { skills: added };
		},

		usageCaps: () => {
			const caps: CapState[] = [];
			const at = new Date(now());
			const nextDay = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() + 1);
			const nextMonth = Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1);
			const measure = (limits: CapLimits | undefined, scope: "account" | "bot", botId?: string) => {
				const rows = state.usage.filter((row) => botId === undefined || row.botId === botId);
				const usd = rows.reduce((sum, row) => sum + row.costUsd, 0);
				const tokens = rows.reduce((sum, row) => sum + row.inputTokens + row.outputTokens, 0);
				for (const [field, period, unit, used] of [
					["dailyUsd", "day", "usd", usd / 12],
					["monthlyUsd", "month", "usd", usd],
					["dailyTokens", "day", "tokens", Math.round(tokens / 12)],
					["monthlyTokens", "month", "tokens", tokens],
				] as const) {
					const limit = limits?.[field];
					if (!limit) continue;
					const percent = Math.round((used / limit) * 100);
					caps.push({
						id: `${scope}${botId ? `:${botId}` : ""}:${period}:${unit}`,
						scope,
						botId,
						period,
						unit,
						limit,
						used,
						percent,
						warn: percent >= 80,
						reached: percent >= 100,
						resetsAt: period === "day" ? nextDay : nextMonth,
					});
				}
			};
			measure(state.account.usageCaps?.account, "account");
			for (const bot of state.bots) measure(bot.caps, "bot", bot.id);
			return { caps };
		},
		listRoutines: ({ botId }) => ({ routines: state.routines.filter((r) => botId === undefined || r.botId === botId) }),
		routineCalendar: ({ from, to }) => ({
			runs: state.routines
				.filter((r) => r.active && r.nextRunAt !== undefined && r.nextRunAt >= from && r.nextRunAt < to)
				.map((r) => ({ routineId: r.id, botId: r.botId, at: r.nextRunAt! }))
				.sort((x, y) => x.at - y.at),
		}),
		getRoutine: ({ id }) => find(state.routines, id, "routine"),
		createRoutine: ({ requestId, model, endsAt, until, chain, watch, ...fields }) => {
			bot(fields.botId);
			const id = requestId ? `rt_${requestId}` : newId("rt");
			state.routines = state.routines.filter((r) => r.id !== id);
			const routine = {
				id,
				...fields,
				...(model ? { model } : {}),
				...(chain ? { chain } : {}),
				...(watch ? { watch } : {}),
				color: fields.color ?? freeRoutineColor(state.routines.map((entry) => entry.color)),
				...(endsAt ? { endsAt } : {}),
				...(until ? { until } : {}),
			};
			state.routines.push(routine);
			hub.emit({ kind: "routines", botId: routine.botId });
			return routine;
		},
		updateRoutine: ({ id, ifUpdatedAt, model, endsAt, until, chain, watch, ...patch }) => {
			const stored = find(state.routines, id, "routine");
			if (ifUpdatedAt !== undefined && stored.updatedAt !== undefined && stored.updatedAt !== ifUpdatedAt)
				throw new FakeHttpError(409, "conflict", "This routine changed since you opened it.");
			const routine = Object.assign(stored, defined(patch), { updatedAt: Date.now() });
			if (model === null) delete routine.model;
			else if (model !== undefined) routine.model = model;
			if (endsAt === null) delete routine.endsAt;
			else if (endsAt !== undefined) routine.endsAt = endsAt;
			if (until === null) delete routine.until;
			else if (until !== undefined) routine.until = until;
			if (chain === null) delete routine.chain;
			else if (chain !== undefined) routine.chain = chain;
			if (watch === null) delete routine.watch;
			else if (watch !== undefined) routine.watch = watch;
			if (patch.active === true || endsAt === null || (endsAt !== undefined && endsAt > Date.now()))
				delete routine.ended;
			const past = routine.triggers.every((t) => t.kind === "schedule" && (t.at ?? 0) <= Date.now());
			if (routine.active && isReminder(routine.triggers) && past) {
				routine.active = false;
				if (!hasReminded(routine)) routine.ended = "Its time has passed";
			}
			hub.emit({ kind: "routines", botId: routine.botId });
			return routine;
		},
		deleteRoutine: ({ id }) => {
			const gone = state.routines.find((r) => r.id === id);
			state.routines = state.routines.filter((r) => r.id !== id);
			if (gone) hub.emit({ kind: "routines", botId: gone.botId });
			return { ok: true };
		},
		testRoutine: ({ id }) => {
			const routine = find(state.routines, id, "routine");
			routine.lastRunAt = Date.now();
			return startRun(routine.botId, routine.name, { id: routine.id, source: "test", title: "Test run" });
		},
		mintWebhook: ({ id }) => {
			const routine = find(state.routines, id, "routine");
			const hookId = newId("wh");
			const kept = routine.triggers.find((existing) => existing.kind === "webhook");
			const trigger = { ...kept, kind: "webhook" as const, id: hookId };
			routine.triggers = [...routine.triggers.filter((existing) => existing.kind !== "webhook"), trigger];
			return { trigger, url: `https://bots.knightcode.dev/hooks/${hookId}/${newId("secret")}` };
		},
		routineFeed: () => (vars.feed ? { on: true, createdAt: vars.feed } : { on: false }),
		mintRoutineFeed: () => {
			vars.feed = Date.now();
			return { url: `https://bots.knightcode.dev/feeds/routines/${newId("feed")}.ics`, createdAt: vars.feed };
		},
		stopRoutineFeed: () => {
			vars.feed = undefined;
			return { ok: true };
		},
		testWebhook: ({ id }) => {
			const routine = find(state.routines, id, "routine");
			if (!routine.active) return { fired: 0, ignored: "The routine is paused or has ended." };
			const trigger =
				routine.triggers.find(
					(existing): existing is Extract<typeof existing, { kind: "webhook" }> =>
						existing.kind === "webhook" && Boolean(existing.id),
				) ??
				routine.triggers.find(
					(existing): existing is Extract<typeof existing, { kind: "webhook" }> => existing.kind === "webhook",
				);
			const body: Record<string, unknown> = { type: trigger?.eventType ?? "test", test: true };
			for (const filter of trigger?.filters ?? []) {
				const trimmed = filter.path.trim();
				const normalized = trimmed.startsWith("/")
					? trimmed
							.slice(1)
							.split("/")
							.map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"))
							.join(".")
					: trimmed.replace(/^\$\.?/, "");
				const parts = normalized.split(".");
				let at = body;
				for (const part of parts.slice(0, -1))
					at = (at[part] = typeof at[part] === "object" && at[part] !== null ? at[part] : {}) as Record<
						string,
						unknown
					>;
				at[parts.at(-1)!] = filter.equals;
			}
			const type = typeof body.type === "string" && body.type.trim() ? body.type.trim().slice(0, 256) : undefined;
			startRun(routine.botId, routine.name, {
				id: routine.id,
				source: "webhook",
				title: type ? `Received a webhook: ${type}` : "Received a webhook",
				event: JSON.stringify(body, null, 2),
			});
			return { fired: 1 };
		},
		estimateWatch: ({ trigger }) => {
			if (trigger.kind !== "watch" || trigger.target === "connector") return { computerHoursPerMonth: 0 };
			const checksPerMonth = (30 * 24 * 60) / Math.max(60, trigger.everyMinutes);
			return { computerHoursPerMonth: Math.round(((checksPerMonth * 10) / 60) * 10) / 10 };
		},
		listRuns: ({ botId, routineId, status, from, to }) => ({
			runs: state.runs.filter(
				(r) =>
					(botId === undefined || r.botId === botId) &&
					(routineId === undefined || r.routineId === routineId) &&
					(status === undefined || r.status === status) &&
					(from === undefined || r.startedAt >= from) &&
					(to === undefined || r.startedAt <= to),
			),
		}),
		stopRun: ({ id }) =>
			Object.assign(find(state.runs, id, "run"), {
				status: "stopped" as const,
				endedAt: now(),
				summary: "Stopped by hand.",
			}),
		listUsage: () => ({ rows: state.usage }),
	} satisfies Partial<Handlers>;
}
