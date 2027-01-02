import type { RouteResponse } from "../../api.ts";
import { AVATAR_COLORS, AVATAR_SHAPES } from "../../avatars.ts";
import { type Bot, type Group, PINS_MAX, checkName } from "../../entities.ts";
import type { Recipe } from "../../recipe.ts";
import { freeRoutineColor } from "../../routine-colors.ts";
import { TEAM_FORMAT, TEAM_VERSION } from "../../team.ts";
import type { FakeContext } from "../context.ts";
import { FakeHttpError, type Handlers, defined } from "../support.ts";

export function accountHandlers(ctx: FakeContext, handlers: Handlers) {
	const {
		markOnboarding,
		state,
		enrollments,
		newId,
		now,
		exported,
		pins,
		savedSteps,
		withFiles,
		hub,
		threadView,
		wholeThread,
		find,
		bot,
		slug,
		chosenModel,
		makeBot,
		updateBot,
		startRun,
		message,
	} = ctx;
	const madeBy = new Map<string, string>();
	return {
		getAccount: () => state.account,
		updateAccount: (request) => Object.assign(state.account, defined(request)),
		claimHandle: ({ handle, timeZone }) => {
			const result = checkName(handle);
			if (result !== "ok") return { result };
			if (state.account.handle && state.account.handle !== handle) return { result: "taken" };
			state.account.handle = handle;
			if (timeZone && state.account.timeZone === "UTC") state.account.timeZone = timeZone;
			return { result: "ok" };
		},
		listSignInMethods: () => ({ ...state.signIn, linkable: ["github" as const, "google" as const] }),
		beginPasskey: () => ({ options: { challenge: "fake-challenge" } }),
		addPasskey: ({ name }) => {
			const passkey = { id: newId("pk"), name, createdAt: now() };
			state.signIn.passkeys.push(passkey);
			return passkey;
		},
		deletePasskey: ({ id }) => {
			state.signIn.passkeys = state.signIn.passkeys.filter((p) => p.id !== id);
			return { ok: true };
		},
		listDevices: () => ({ devices: state.devices }),
		signOutDevice: ({ id }) => {
			state.devices = state.devices.filter((device) => device.current || device.id !== id);
			return { ok: true };
		},
		signOutOtherDevices: () => {
			const signedOut = state.devices.filter((device) => !device.current).length;
			state.devices = state.devices.filter((device) => device.current);
			return { signedOut };
		},
		listAppAccounts: ({ appId }) => ({ accounts: state.catalog.find((entry) => entry.id === appId)?.accounts ?? [] }),
		addAppAccount: ({ appId, label }) => {
			const entry = state.catalog.find((one) => one.id === appId);
			if (entry?.connection?.status === "connected")
				entry.accounts = [
					...(entry.accounts ?? [{ id: newId("acct"), label: "Main", main: true, status: "connected" as const }]),
					{ id: newId("acct"), label, main: false, status: "connected" as const },
				];
			return {};
		},
		renameAppAccount: ({ appId, id, label }) => {
			const account = state.catalog.find((one) => one.id === appId)?.accounts?.find((one) => one.id === id);
			if (account) account.label = label;
			return { ok: true };
		},
		removeAppAccount: ({ appId, id }) => {
			const entry = state.catalog.find((one) => one.id === appId);
			if (entry?.accounts) entry.accounts = entry.accounts.filter((one) => one.main || one.id !== id);
			return { ok: true };
		},
		createChatAppCode: () => ({ code: "K7Q2M9PX", expiresAt: now() + 600_000 }),
		connectIMessage: (input) => {
			state.channels.imessage = input.photonProjectId
				? { via: "photon", url: input.photonProjectId }
				: { via: "bluebubbles", url: input.url ?? "" };
			return { webhookUrl: `https://bots.example/hooks/imessage/acct/secret` };
		},
		disconnectIMessage: () => {
			delete state.channels.imessage;
			return { ok: true };
		},
		getTeamLink: () => ({}),
		shareTeamLink: ({ groupId }) => ({ url: `https://bots.example/t/${groupId}`, replaced: 0 }),
		stopTeamLink: () => ({ ok: true }),
		readTeamLink: () => {
			throw new FakeHttpError(404, "not_found", "No team is shared at that link.");
		},
		listApiKeys: () => ({ keys: state.apiKeys }),
		createApiKey: ({ name, scope, outside, bots }) => {
			const key = `kcb_${newId("fake")}${"x".repeat(30)}`;
			const apiKey = {
				id: newId("key"),
				name,
				hint: key.slice(-4),
				scope,
				outside: outside === true,
				...(bots?.length ? { bots } : {}),
				createdAt: now(),
			};
			state.apiKeys = [apiKey, ...state.apiKeys];
			return { key, apiKey };
		},
		revokeApiKey: ({ id }) => {
			state.apiKeys = state.apiKeys.filter((key) => key.id !== id);
			return { ok: true };
		},
		listApiTasks: () => ({ tasks: state.apiTasks }),
		exportAccount: () =>
			exported(`heygofer-export-${new Date(now()).toISOString().slice(0, 10)}.json`, "application/json", 2048),
		deleteAccount: ({ confirm }) => {
			if (confirm !== state.account.handle)
				throw new FakeHttpError(400, "confirm_mismatch", "type your handle to confirm");
			return { ok: true };
		},
		issueTicket: () => ({ ticket: newId("ticket"), expiresAt: now() + 60_000 }),
		getOnboarding: () => state.onboarding,
		getCatchUp: () => ({ catchUp: state.catchUp, until: now() }),
		markCatchUpSeen: () => {
			state.catchUp = null;
			return { ok: true };
		},
		search: ({ q }) => {
			const lowered = (text: string) => text.replaceAll("İ", "I").toLowerCase();
			const needle = lowered(q);
			const hits: RouteResponse<"search">["hits"] = [];
			for (const b of state.bots)
				if (b.name.toLowerCase().includes(needle))
					hits.push({ kind: "bot", id: b.id, botId: b.id, title: b.name, snippet: b.purpose });
			for (const g of state.groups)
				if (g.name.toLowerCase().includes(needle)) hits.push({ kind: "group", id: g.id, groupId: g.id, title: g.name });
			for (const p of state.pages)
				if (p.title.toLowerCase().includes(needle)) hits.push({ kind: "page", id: p.id, title: p.title });
			for (const s of state.skills)
				if (s.name.toLowerCase().includes(needle))
					hits.push({ kind: "skill", id: s.id, title: s.name, snippet: s.description });
			const said = [
				...state.bots.map((b) => ({ key: `bot:${b.id}` as const, title: b.name, chat: { botId: b.id } })),
				...state.groups.map((g) => ({ key: `group:${g.id}` as const, title: g.name, chat: { groupId: g.id } })),
			].flatMap(({ key, title, chat }) =>
				wholeThread(key).flatMap((entry) => {
					const m = message(entry);
					if (!m || !lowered(m.text).includes(needle)) return [];
					return [
						{
							kind: "message" as const,
							id: m.id,
							...chat,
							title,
							snippet: m.text.slice(0, 140),
							at: m.createdAt,
							...(m.routineId ? { routineId: m.routineId } : {}),
						},
					];
				}),
			);
			said.sort((a, b) => b.at - a.at);
			if (!/[\p{L}\p{N}]{2}/u.test(q)) return { hits, messagesSearched: "no-word" };
			const messagesSearched = state.messagesSearched?.shift() ?? "all";
			if (messagesSearched === "none") return { hits, messagesSearched };
			if (messagesSearched === "cut") return { hits, moreMessages: true };
			return { hits: [...hits, ...said], ...(messagesSearched === "part" ? { messagesSearched } : {}) };
		},
		getPushKey: () => ({
			publicKey: "BCcCyt1dE9dYZ5vxCiAFE9CZtZHUCyyee0do-9pNsoPa4ZmdpJCiNvHP3ktP323tej7-mj4K-UPGysK7LgP6-zM",
		}),
		subscribePush: () => ({ ok: true }),
		unsubscribePush: () => ({ ok: true }),

		listProviders: () => ({ providers: state.providers }),
		connectProvider: ({ provider }) => {
			const live = state.providers.find((p) => p.provider === provider);
			if (!live) throw new FakeHttpError(404, "not_found", `no provider ${provider}`);
			live.status = "connected";
			markOnboarding("providers");
			return live;
		},
		beginEnrollment: ({ provider }) => {
			if (!state.providers.some((p) => p.provider === provider))
				throw new FakeHttpError(404, "not_found", `no provider ${provider}`);
			const token = newId("enroll");
			const expiresAt = now() + 10 * 60_000;
			enrollments.set(token, { provider, expiresAt });
			return { token, expiresAt };
		},
		completeEnrollment: ({ provider, token }) => {
			const enrollment = enrollments.get(token);
			enrollments.delete(token);
			if (!enrollment || enrollment.provider !== provider || now() > enrollment.expiresAt)
				throw new FakeHttpError(410, "enrollment_expired", "start connecting again");
			const live = state.providers.find((p) => p.provider === provider)!;
			live.status = "connected";
			return live;
		},
		beginSignIn: ({ provider }) => {
			const live = state.providers.find((p) => p.provider === provider);
			if (!live) throw new FakeHttpError(404, "not_found", `no provider ${provider}`);
			live.status = "connected";
			return { status: "connected" as const };
		},
		readSignIn: () => ({ status: "idle" as const }),
		answerSignIn: () => ({ status: "idle" as const }),
		cancelSignIn: () => ({ ok: true }),
		disconnectProvider: ({ provider }) => {
			const live = state.providers.find((p) => p.provider === provider);
			if (live) live.status = "available";
			return { ok: true };
		},
		listModels: () => ({ models: state.models }),

		listBots: ({ archived }) => ({
			bots: state.bots.filter((b) => b.archived === (archived ?? false)),
			groups: state.groups.map((g) => {
				const last = threadView(`group:${g.id}`).entries.findLast((e) => e.kind === "message" && !e.streaming);
				return last?.kind === "message" ? { ...g, preview: last.text } : g;
			}),
			sections: state.sections,
			pins: state.pins ?? [],
		}),
		createBot: ({ templateId, requestId, ...fields }) => {
			const template = templateId ? state.templates.find((t) => t.id === templateId) : undefined;
			const given = {
				...(template
					? {
							purpose: template.description,
							instructions: template.instructions,
							avatar: template.avatar,
							appIds: template.connectors,
							...(template.starters?.length ? { starters: template.starters } : {}),
							...(template.manager ? { manager: true } : {}),
						}
					: {}),
				...defined(fields),
			};
			const made = state.bots.find((b) => b.id === madeBy.get(requestId ?? ""));
			if (made) return updateBot(made.id, { purpose: "", instructions: "", starters: [], ...given });
			const created = makeBot({
				...given,
				name: fields.name,
				model: chosenModel(fields.model),
			});
			for (const routine of template?.routines ?? [])
				state.routines.push({
					id: newId("rt"),
					botId: created.id,
					color: freeRoutineColor(state.routines.map((entry) => entry.color)),
					name: routine.name,
					prompt: routine.prompt,
					triggers: [],
					grant: { actions: [], targets: [], limits: {} },
					active: false,
				});
			markOnboarding("bot");
			if (requestId) madeBy.set(requestId, created.id);
			return created;
		},
		getBot: ({ botId }) => bot(botId),
		updateBot: ({ botId, ...patch }) => updateBot(botId, patch),
		duplicateBot: ({ botId }) => {
			const { id: _id, manager: _manager, ...source } = bot(botId);
			return makeBot({
				...structuredClone(source),
				name: `${source.name} copy`,
				unread: 0,
				needsYou: false,
				pinned: false,
			});
		},
		clearConversation: ({ botId }) => {
			bot(botId);
			hub.commit(`bot:${botId}`, [["s", ["entries"], []]]);
			pins.delete(botId);
			return { ok: true };
		},
		listPins: ({ botId }) => ({ pins: pins.get(bot(botId).id) ?? [] }),
		listSavedSteps: ({ botId }) => ({ savedSteps: savedSteps.get(bot(botId).id) ?? [] }),
		pointOnScreen: ({ botId, x }) => {
			bot(botId);
			return x > 0.5
				? { reason: "That spot is not on the page in the bot's browser." }
				: {
						url: "https://shop.example/checkout",
						title: "Checkout",
						element: { ref: "7", role: "button", name: "Pay now", selector: "#pay", text: "Pay now" },
					};
		},
		stopTabRecording: ({ botId }) => {
			bot(botId);
			return { ok: true };
		},
		deleteSavedSteps: ({ botId, id }) => {
			savedSteps.set(
				bot(botId).id,
				(savedSteps.get(botId) ?? []).filter((item) => item.id !== id),
			);
			return { ok: true };
		},
		pinMessage: ({ botId, ...pin }) => {
			const list = [
				{ ...pin, pinnedAt: now() },
				...(pins.get(bot(botId).id) ?? []).filter((entry) => entry.entryId !== pin.entryId),
			].slice(0, PINS_MAX);
			pins.set(botId, list);
			return { pins: list };
		},
		unpinMessage: ({ botId, entryId }) => {
			const list = (pins.get(bot(botId).id) ?? []).filter((entry) => entry.entryId !== entryId);
			pins.set(botId, list);
			return { pins: list };
		},
		archiveBot: ({ botId }) => updateBot(botId, { archived: true, pinned: false }),
		restoreBot: ({ botId }) => updateBot(botId, { archived: false }),
		markUnread: ({ botId, unread }) => updateBot(botId, { unread: unread ? Math.max(1, bot(botId).unread) : 0 }),
		setPins: ({ itemIds }) => {
			state.pins = itemIds;
			return { itemIds };
		},
		setSections: ({ sections }) => {
			state.sections = sections;
			return { sections };
		},
		listInstructionVersions: ({ botId }) => ({ versions: state.instructionVersions[bot(botId).id] ?? [] }),
		restoreInstructions: ({ botId, version }) => {
			const found = (state.instructionVersions[botId] ?? []).find((v) => v.version === version);
			if (!found) throw new FakeHttpError(404, "not_found", `no version ${version}`);
			return updateBot(botId, { instructions: found.text });
		},
		setBotApps: ({ botId, appIds }) => updateBot(botId, { appIds }),
		listTemplates: () => ({ templates: state.templates }),
		exportBot: ({ botId }) => {
			const source = bot(botId);
			return {
				profile: {
					name: source.name,
					description: source.instructions,
					avatarColor: source.avatar.color,
					avatarShape: source.avatar.shape,
				},
				memory: (state.notes[botId] ?? []).map((n) => ({
					kind: "profile" as const,
					content: `${n.description}: ${n.body}`,
				})),
				skills: state.skills
					.filter((s) => s.botId === botId)
					.map((s) => ({ name: s.name, description: s.description, content: s.content })),
				routines: state.routines
					.filter((r) => r.botId === botId)
					.map((r) => ({ name: r.name, slug: slug(r.name, () => false), description: r.name, content: r.prompt })),
				plugins: source.appIds.map((appId) => ({
					name: state.catalog.find((e) => e.id === appId)?.name ?? appId,
					pluginId: appId,
				})),
			};
		},
		exportTeam: ({ groupId }) => {
			const group = find(state.groups, groupId, "group");
			return {
				team: {
					format: TEAM_FORMAT,
					version: TEAM_VERSION,
					name: group.name,
					bots: group.memberIds.map((id) => ({
						key: id,
						purpose: bot(id).purpose,
						recipe: { ...(handlers.exportBot({ botId: id }) as Recipe), memory: [] },
					})),
					groups: [{ name: group.name, members: group.memberIds, lead: group.leadId }],
				},
				replaced: 0,
			};
		},
		importTeam: ({ team, bots, model }) => {
			const made = new Map<string, Bot>();
			const unmatched: string[] = [];
			for (const [index, entry] of team.bots.entries()) {
				if (!bots.includes(index)) continue;
				const all = (list: readonly unknown[]) => list.map((_, i) => i);
				const { bot: created, unmatchedPlugins } = handlers.importRecipe({
					recipe: entry.recipe,
					origin: "other",
					memory: [],
					sharedMemory: [],
					skills: all(entry.recipe.skills),
					routines: all(entry.recipe.routines),
					plugins: all(entry.recipe.plugins),
					runSetup: false,
					...(model ? { model } : {}),
				}) as { bot: Bot; unmatchedPlugins: string[] };
				unmatched.push(...unmatchedPlugins);
				made.set(entry.key, created);
			}
			const groups = team.groups.flatMap((group) =>
				group.members.every((key) => made.has(key))
					? [
							handlers.createGroup({
								name: group.name,
								memberIds: group.members.map((key) => made.get(key)!.id),
								leadId: made.get(group.lead)!.id,
							}) as Group,
						]
					: [],
			);
			return { bots: [...made.values()], groups, unmatchedPlugins: unmatched, droppedFiles: [] };
		},
		replayApprovalRule: () => ({ checked: 0, total: 0, changed: [] }),
		importRecipe: (request) => {
			const { recipe } = request;
			const shape = AVATAR_SHAPES.find((s) => s === recipe.profile.avatarShape);
			const created = makeBot({
				name: recipe.profile.name,
				model: chosenModel(request.model),
				instructions: recipe.profile.description,
				...(shape
					? { avatar: { shape, color: AVATAR_COLORS.find((c) => c === recipe.profile.avatarColor) ?? "blue" } }
					: {}),
			});
			const ticked = <T>(list: T[], indexes: number[]) => list.filter((_, index) => indexes.includes(index));
			const shared = request.origin === "self" ? request.sharedMemory : [];
			for (const [index, item] of recipe.memory.entries()) {
				if (!request.memory.includes(index) && !shared.includes(index)) continue;
				const note = {
					name: `imported-${index + 1}`,
					description: item.content.slice(0, 60),
					type: "fact" as const,
					body: item.content,
					updatedAt: now(),
					shared: shared.includes(index),
					outside: request.origin === "other",
				};
				if (note.shared) state.sharedMemory.notes.push(note);
				else (state.notes[created.id] ??= []).push(note);
			}
			for (const { files, ...skill } of ticked(recipe.skills, request.skills))
				state.skills.push(withFiles({ id: newId("sk"), ...skill, scope: "user", updatedAt: now() }, files));
			for (const routine of ticked(recipe.routines, request.routines))
				state.routines.push({
					id: newId("rt"),
					botId: created.id,
					color: freeRoutineColor(state.routines.map((entry) => entry.color)),
					name: routine.name,
					prompt: routine.content,
					triggers: [],
					grant: { actions: [], targets: [], limits: {} },
					active: false,
					note: routine.description,
				});
			const catalogIds = new Set(state.catalog.map((e) => e.id));
			const plugins = ticked(recipe.plugins, request.plugins);
			const matched = plugins.map((p) =>
				catalogIds.has(p.pluginId)
					? p.pluginId
					: state.catalog.find((e) => e.name.toLowerCase() === p.name.toLowerCase())?.id,
			);
			updateBot(created.id, { appIds: matched.filter((id): id is string => id !== undefined) });
			if (recipe.gettingStarted) {
				if (request.runSetup) startRun(created.id, `Setup: ${recipe.gettingStarted.skill}`);
				hub.commit(`bot:${created.id}`, [
					[
						"p",
						["entries"],
						0,
						0,
						[
							{
								kind: "card",
								id: newId("card"),
								createdAt: now(),
								card: { type: "run-setup", skill: recipe.gettingStarted.skill },
							},
						],
					],
				]);
			}
			return {
				bot: bot(created.id),
				unmatchedPlugins: plugins.filter((_, index) => matched[index] === undefined).map((p) => p.name),
				droppedFiles: [],
			};
		},
		listManagedBots: ({ botId }) => ({ bots: (state.managed[botId] ?? []).map(bot) }),
		setManagedBots: ({ botId, botIds }) => {
			state.managed[botId] = botIds;
			for (const id of botIds) updateBot(id, { managedBy: botId });
			return { bots: botIds.map(bot) };
		},
	} satisfies Partial<Handlers>;
}
