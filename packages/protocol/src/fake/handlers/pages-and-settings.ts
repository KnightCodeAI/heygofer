import { type LocalModelServer, unreadAfter } from "../../entities.ts";
import type { FakeContext } from "../context.ts";
import { CREDIT_MARKUP, FEE_FIXED, FEE_RATE, FakeHttpError, type Handlers, defined } from "../support.ts";

export function pageHandlers(ctx: FakeContext) {
	const {
		markOnboarding,
		vars,
		state,
		pageHistory,
		shared,
		newId,
		now,
		exported,
		hub,
		find,
		bot,
		localModels,
		githubSettings,
		slug,
		savePage,
		pageVersion,
		testRoutineId,
	} = ctx;
	const madeBy = new Map<string, string>();
	return {
		listPages: ({ q }) => ({
			pages: state.pages
				.filter((p) => !q || p.title.toLowerCase().includes(q.toLowerCase()))
				.map(({ id, title, ownerBotId, pinned, updatedAt }) => ({ id, title, ownerBotId, pinned, updatedAt })),
		}),
		getPage: ({ id }) => find(state.pages, id, "page"),
		deletePage: ({ id }) => {
			find(state.pages, id, "page");
			state.pages = state.pages.filter((p) => p.id !== id);
			shared.delete(id);
			hub.emit({ kind: "page", pageId: id, version: 0 });
			return { ok: true };
		},
		pinPage: ({ id, pinned }) => {
			const page = find(state.pages, id, "page");
			page.pinned = pinned;
			hub.emit({ kind: "page", pageId: id, version: page.version });
			return { ok: true };
		},
		updatePage: ({ id, baseVersion, ...patch }) => {
			const page = find(state.pages, id, "page");
			if (page.version !== baseVersion)
				throw new FakeHttpError(409, "conflict", "the page changed since you opened it");
			return savePage(page, defined(patch));
		},
		getPageVersion: ({ id, version }) => pageVersion(id, version),
		restorePageVersion: ({ id, version }) => {
			const { title, blocks } = pageVersion(id, version);
			return savePage(find(state.pages, id, "page"), { title, blocks: structuredClone(blocks) });
		},
		listPageVersions: ({ id }) => {
			const page = find(state.pages, id, "page");
			const held = [page, ...[...(pageHistory.get(id) ?? [])].reverse()];
			return {
				versions: held.map((version, i) => ({
					version: version.version,
					updatedAt: version.updatedAt,
					author: i === held.length - 1 ? page.ownerBotId : "user",
				})),
			};
		},
		pressPageButton: ({ id, blockId }) => {
			const page = find(state.pages, id, "page");
			const block = page.blocks.find((b) => b.id === blockId);
			if (block?.type !== "button") throw new FakeHttpError(404, "not_found", `no button ${blockId}`);
			if (block.action.kind === "routine") return { runId: testRoutineId(block.action.routineId) };
			const approval = {
				id: newId("appr"),
				botId: page.ownerBotId,
				digest: `sha256:${newId("d")}`,
				action: { tool: `${block.action.appId}.${block.action.tool}`, title: block.label },
				expiresAt: now() + 3_600_000,
				state: "pending" as const,
			};
			state.approvals.push(approval);
			return { approval };
		},
		exportPage: ({ id }) => {
			const page = find(state.pages, id, "page");
			return exported(`${page.title}.md`, "text/markdown", 1024, page.ownerBotId);
		},
		getPageShare: ({ id }) => {
			find(state.pages, id, "page");
			return shared.has(id) ? { access: "link", url: `https://fake/p/${shared.get(id)}` } : { access: "private" };
		},
		setPageShare: ({ id, access }) => {
			find(state.pages, id, "page");
			if (access === "private") shared.delete(id);
			else if (!shared.has(id)) shared.set(id, newId("share"));
			return shared.has(id) ? { access: "link", url: `https://fake/p/${shared.get(id)}` } : { access: "private" };
		},

		listInbox: () => ({ items: state.inbox, tasks: state.tasks }),
		countEndedApps: () => ({
			apps: new Set(
				state.inbox.flatMap(({ done, entryId = "" }) =>
					!done && entryId.startsWith("app:") ? [entryId.split(":")[1]] : [],
				),
			).size,
		}),
		markInboxRead: () => {
			const unread = state.inbox.filter((item) => !item.read);
			for (const item of unread) {
				item.read = true;
				hub.emit({ kind: "inbox", item });
			}
			return { marked: unread.length };
		},
		updateInboxItem: ({ id, ...patch }) => {
			const item = Object.assign(find(state.inbox, id, "inbox item"), defined(patch));
			hub.emit({ kind: "inbox", item });
			return item;
		},
		createTask: (fields) => {
			const task = { id: newId("task"), ...fields, status: "open" as const, source: "user" as const, createdAt: now() };
			state.tasks.push(task);
			return task;
		},
		updateTask: ({ id, ...patch }) => Object.assign(find(state.tasks, id, "task"), defined(patch)),

		createGroup: ({ name, memberIds, leadId, requestId }) => {
			for (const id of memberIds) bot(id);
			if (!memberIds.includes(leadId)) throw new FakeHttpError(400, "invalid", "the lead must be a member");
			const made = state.groups.find((g) => g.id === madeBy.get(requestId ?? ""));
			if (made) {
				hub.emit({ kind: "group", group: Object.assign(made, { name, memberIds, leadId }) });
				return made;
			}
			const group = {
				id: slug(name, (c) => state.groups.some((g) => g.id === c)),
				name,
				memberIds,
				leadId,
				turnBudget: 12,
				pinned: false,
				unread: 0,
				needsYou: false,
				createdAt: now(),
			};
			state.groups.push(group);
			if (requestId) madeBy.set(requestId, group.id);
			hub.emit({ kind: "group", group });
			return group;
		},
		getGroup: ({ groupId }) => find(state.groups, groupId, "group"),
		updateGroup: ({ groupId, ...patch }) => {
			const group = Object.assign(find(state.groups, groupId, "group"), defined(patch));
			hub.emit({ kind: "group", group });
			return group;
		},
		markGroupRead: ({ groupId, seen }) => {
			const group = find(state.groups, groupId, "group");
			group.unread = unreadAfter(group.unread, seen);
			hub.emit({ kind: "group", group });
			return group;
		},
		deleteGroup: ({ groupId }) => {
			state.groups = state.groups.filter((g) => g.id !== groupId);
			return { ok: true };
		},

		getApprovalSettings: () => state.approvalSettings,
		updateApprovalSettings: (patch) => {
			markOnboarding("approvals");
			return Object.assign(state.approvalSettings, defined(patch));
		},
		listSecurityEvents: () => ({
			events: [
				{
					id: "3",
					at: now() - 5 * 60_000,
					kind: "vault" as const,
					text: "Finley used the credential Billing API",
					botId: state.bots[0]?.id,
				},
				{ id: "2", at: now() - 2 * 60 * 60_000, kind: "app" as const, text: "Connected Gmail" },
				{ id: "1", at: now() - 26 * 60 * 60_000, kind: "sign-in" as const, text: "Signed in on the web" },
			].map(({ botId, ...event }) => ({ ...event, ...(botId ? { botId } : {}) })),
		}),
		getGitHubSettings: () => githubSettings(),
		getLocalModels: () => localModels(),
		findLocalModels: ({ url }) => {
			if (!url.startsWith("http://"))
				throw new FakeHttpError(400, "local_models", "Use an http:// address, such as http://localhost:11434/v1.");
			return { models: ["llama3.1:8b", "qwen2.5-coder:14b", "nomic-embed-text"] };
		},
		saveLocalServer: ({ id, name, url, key, models, vision, contextWindow }) => {
			const before = vars.localServers.find((server) => server.id === id);
			const visionModels = vision ?? before?.vision;
			const next: LocalModelServer = {
				id: before?.id ?? `srv${vars.localServers.length + 1}`,
				name,
				url,
				models,
				...(visionModels?.length ? { vision: visionModels.filter((m) => models.includes(m)) } : {}),
				contextWindow: contextWindow ?? before?.contextWindow ?? 32_768,
				hasKey: Boolean(key) || (before?.hasKey ?? false),
			};
			vars.localServers = before
				? vars.localServers.map((server) => (server.id === next.id ? next : server))
				: [...vars.localServers, next];
			return localModels();
		},
		removeLocalServer: ({ id }) => {
			vars.localServers = vars.localServers.filter((server) => server.id !== id);
			return localModels();
		},
		getComputerModel: () => (vars.computerModel ? { model: vars.computerModel } : {}),
		setComputerModel: ({ model }) => {
			vars.computerModel = model;
			return model ? { model } : {};
		},
		getBackupModels: () => ({ models: vars.backupModels }),
		setBackupModels: ({ models }) => {
			vars.backupModels = models;
			return { models };
		},
		listVault: () => ({ items: state.vault }),
		putVault: ({ value: _value, ...meta }) => {
			const item = {
				id: newId("v"),
				...meta,
				...(meta.kind === "login"
					? {
							fields: _value.trim().startsWith("{")
								? Object.keys(JSON.parse(_value) as object)
								: ["username", "password"],
						}
					: {}),
				createdAt: now(),
			};
			state.vault.push(item);
			return item;
		},
		deleteVault: ({ id }) => {
			state.vault = state.vault.filter((v) => v.id !== id);
			return { ok: true };
		},
		getHomeRouting: () => state.homeRouting,
		getNotificationChoices: () => state.notificationChoices,
		updateNotificationChoices: (patch) => Object.assign(state.notificationChoices, defined(patch)),
		updateHomeRouting: (patch) => Object.assign(state.homeRouting, defined(patch)),
		getTailscale: () => state.tailscale,
		joinTailscale: ({ exitNode }) => Object.assign(state.tailscale, { joined: true, hasKey: true, exitNode }),
		leaveTailscale: () => Object.assign(state.tailscale, { joined: false, exitNode: undefined }),

		getChannels: () => state.channels,
		createTelegramCode: () => ({
			code: `KC-ALL-${String(4821 + vars.counter++).padStart(4, "0")}`,
			expiresAt: now() + 10 * 60_000,
		}),
		slackInstall: () => ({ url: "/__fake/slack-install" }),
		createSlackChannelCode: () => ({
			code: `KCAL${String(4821 + vars.counter++).padStart(4, "0")}`,
			expiresAt: now() + 10 * 60_000,
		}),
		linkSlackDms: () => {
			const link = {
				id: newId("ch"),
				channel: "slack" as const,
				externalId: "slack:U123",
				label: "Slack direct messages",
				createdAt: now(),
			};
			state.channels.links.push(link);
			markOnboarding("chat-app");
			return link;
		},
		updateChannelLink: ({ id, botId, ...patch }) => {
			const link = Object.assign(find(state.channels.links, id, "channel link"), defined(patch));
			if (botId === null) delete link.botId;
			else if (botId !== undefined) link.botId = botId;
			return link;
		},
		deleteChannelLink: ({ id }) => {
			state.channels.links = state.channels.links.filter((l) => l.id !== id);
			return { ok: true };
		},

		getBilling: () => state.billing,
		subscribe: () => ({ url: "/__fake/checkout?plan=monthly" }),
		cancelSubscription: () =>
			Object.assign(state.billing, {
				endsAt: state.billing.plan === "trial" ? state.billing.trialEndsAt : state.billing.renewsAt,
				renewsAt: undefined,
			}),
		topUp: ({ amount }) => {
			const fee = Math.round((amount * FEE_RATE + FEE_FIXED) * 100) / 100;
			const credited = Math.round(((amount - fee) / CREDIT_MARKUP) * 100) / 100;
			state.billing.receipts.unshift({ id: newId("rc"), at: now(), amount, fee, credited });
			state.billing.credits = Math.round((state.billing.credits + credited) * 100) / 100;
			return { url: `/__fake/checkout?amount=${amount}` };
		},
		setSpendingLimit: ({ limit }) => Object.assign(state.billing, { spendingLimit: limit }),
		setAutoTopUp: (autoTopUp) => Object.assign(state.billing, { autoTopUp }),
	} satisfies Partial<Handlers>;
}
