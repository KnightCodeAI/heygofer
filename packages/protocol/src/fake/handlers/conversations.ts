import type { Approval, Skill } from "../../entities.ts";
import type { FakeContext } from "../context.ts";
import { FakeHttpError, type Handlers, SPEECH_NAMES, defined, safeHost } from "../support.ts";

export function conversationHandlers(ctx: FakeContext) {
	const {
		vars,
		state,
		clock,
		executions,
		uploads,
		newId,
		now,
		hub,
		threadView,
		find,
		bot,
		settleInbox,
		speechKeys,
		settleApproval,
		expireDue,
		history,
		react,
		cardEntry,
	} = ctx;
	const endRecording = (botId: string) => {
		const left = (state.computer.recordings ?? []).filter((one) => one.botId !== botId);
		if (left.length > 0) state.computer.recordings = left;
		else delete state.computer.recordings;
		hub.emit({ kind: "computer", state: state.computer });
	};
	return {
		getHistory: ({ botId, before, limit, routineId }) => {
			if (!routineId) return history(`bot:${bot(botId).id}`, before, limit);
			const routine = find(state.routines, routineId, "routine");
			const view = threadView(`bot:${bot(botId).id}`);
			const entries = view.entries.filter(
				(entry) =>
					(entry.kind === "routine-run" && entry.routineId === routine.id) ||
					(entry.kind === "message" && (entry.routineId ?? entry.aboutRoutineId) === routine.id),
			);
			const end = before ? entries.findIndex((entry) => entry.id === before) : entries.length;
			const stop = end < 0 ? entries.length : end;
			const start = Math.max(0, stop - (limit ?? 50));
			return { entries: entries.slice(start, stop), running: view.running, hasEarlier: start > 0 };
		},
		getGroupHistory: ({ groupId, before, limit }) =>
			history(`group:${find(state.groups, groupId, "group").id}`, before, limit),
		react: ({ botId, entryId, emoji }) => react(`bot:${bot(botId).id}`, entryId, emoji),
		reactInGroup: ({ groupId, entryId, emoji }) =>
			react(`group:${find(state.groups, groupId, "group").id}`, entryId, emoji),
		getExchange: ({ botId, entryId }) => {
			const entries = threadView(`bot:${bot(botId).id}`).entries;
			const row = entries.find((e) => e.id === entryId);
			if (row?.kind !== "bot-message") throw new FakeHttpError(404, "not_found", `no bot message ${entryId}`);
			const messages = entries.flatMap((e) =>
				e.kind === "bot-message" && e.peerBotId === row.peerBotId
					? [
							{
								from: e.direction === "to" ? botId : e.peerBotId,
								intent: e.intent,
								text: e.text,
								createdAt: e.createdAt,
							},
						]
					: [],
			);
			return { peerBotId: row.peerBotId, messages };
		},
		getPanelUrl: ({ botId, entryId }) => {
			const panel = threadView(`bot:${bot(botId).id}`).entries.find((e) => e.id === entryId);
			if (panel?.kind !== "card" || panel.card.type !== "app-panel")
				throw new FakeHttpError(404, "not_found", `no app panel ${entryId}`);
			return { url: `https://sandbox-fake.invalid/panel/${panel.card.resource}` };
		},
		appAction: ({ botId, entryId }) => {
			const panel = threadView(`bot:${bot(botId).id}`).entries.find((e) => e.id === entryId);
			if (panel?.kind !== "card" || panel.card.type !== "app-panel")
				throw new FakeHttpError(404, "not_found", `no app panel ${entryId}`);
			const approval: Approval = {
				id: newId("appr"),
				botId,
				digest: `sha256:${newId("d")}`,
				action: { tool: `${panel.card.appId}.action`, title: `Run an action from ${panel.card.title}` },
				expiresAt: now() + 3_600_000,
				state: "pending",
			};
			state.approvals.push(approval);
			return { approval };
		},
		discardSkillDraft: ({ entryId }) => {
			hub.patchCards(
				(e) => e.id === entryId && e.kind === "card" && e.card.type === "skill-draft",
				(index) => [["s", ["entries", index, "card", "state"], "discarded"]],
			);
			return { ok: true };
		},
		answerSecretRequest: ({ botId, entryId, value, once, savedId, myself }) => {
			const card = threadView(`bot:${bot(botId).id}`).entries.find((e) => e.id === entryId);
			if (card?.kind !== "card" || card.card.type !== "secret-request")
				throw new FakeHttpError(404, "not_found", `no secret request ${entryId}`);
			const { name, origin, kind } = card.card;
			const chosen = savedId ? card.card.saved?.find((login) => login.id === savedId) : undefined;
			const answered = myself
				? "myself"
				: chosen
					? "chosen"
					: !value
						? "dismissed"
						: once || kind === "code"
							? "once"
							: "saved";
			hub.patchCards(
				(e) => e.id === entryId,
				(index) => [
					["s", ["entries", index, "card", "state"], answered],
					...(chosen ? ([["s", ["entries", index, "card", "chose"], chosen.name]] as const) : []),
				],
			);
			if (answered === "saved")
				state.vault.push({ id: newId("v"), kind: kind === "code" ? "login" : kind, name, origin, createdAt: now() });
			return { ok: true };
		},
		getPreparationSettings: () => ({ settings: state.preparation, spentUsd: 0.42 }),
		updatePreparationSettings: (patch) => Object.assign(state.preparation, defined(patch)),
		listPrepared: ({ botId }) => ({
			items: state.prepared.filter((item) => item.botId === botId),
			coverage: bot(botId).appIds.map((appId) => ({
				sourceId: `apps:${appId}`,
				label: appId,
				status: "ready" as const,
			})),
		}),
		getPrepared: ({ id }) => find(state.prepared, id, "prepared work"),
		controlPrepared: ({ id, action, minutes }) => {
			const item = find(state.prepared, id, "prepared work");
			if (action === "dismiss") item.state = "dismissed";
			else if (action === "handled") item.state = "resolved";
			else if (action === "snooze") item.snoozedUntil = new Date(now() + (minutes ?? 60) * 60_000).toISOString();
			else item.feedback = action;
			item.updatedAt = new Date(now()).toISOString();
			if (item.state === "dismissed" || item.state === "resolved") {
				const state = item.state;
				hub.patchCards(
					(e) => e.kind === "card" && e.card.type === "nudge" && e.card.matterId === id,
					(index) => [["s", ["entries", index, "card", "state"], state]],
				);
				settleInbox(
					(entry) => entry.kind === "nudge" && entry.entryId !== undefined && cardEntry(entry.entryId)?.matterId === id,
				);
			}
			return item;
		},
		undoSettingsChange: ({ botId, entryId }) => {
			hub.patchCards(
				(e) => e.id === entryId && e.kind === "card" && e.card.type === "settings-change",
				(index) => [["s", ["entries", index, "card", "undone"], true]],
			);
			return bot(botId);
		},
		saveSkillDraft: ({ botId, entryId, ...draft }) => {
			const skill: Skill = { id: newId("sk"), ...draft, scope: "bot", botId, updatedAt: now() };
			state.skills.push(skill);
			hub.patchCards(
				(e) => e.id === entryId && e.kind === "card" && e.card.type === "skill-draft",
				(index) => [["s", ["entries", index, "card", "state"], "saved"]],
			);
			return skill;
		},
		linkPreview: ({ url }) => {
			const host = safeHost(url);
			return { title: host ?? url, site: host, description: `A page on ${host ?? "the web"}` };
		},
		voiceStatus: () => ({
			hears: true,
			speaks: speechKeys.size > 0,
			voices: [],
			providers: SPEECH_NAMES.map(([id, name]) => ({
				id,
				name,
				connected: speechKeys.has(id),
				voices: speechKeys.has(id)
					? [
							{ id: `${id}-one`, name: "Aria" },
							{ id: `${id}-two`, name: "Brook" },
						]
					: [],
			})),
		}),
		transcribeVoice: () => ({ text: "This is what I said out loud." }),
		speakText: () => ({}),
		connectSpeechProvider: ({ provider, apiKey }) => {
			if (apiKey === "bad") throw new FakeHttpError(409, "no_voice_key", "That service did not accept that key.");
			speechKeys.add(provider);
			return { ok: true };
		},
		disconnectSpeechProvider: ({ provider }) => {
			speechKeys.delete(provider);
			return { ok: true };
		},
		startLiveCall: () => {
			throw new FakeHttpError(
				409,
				"no_voice_key",
				"Live calls use your own OpenAI key. Add it in Settings, AI providers.",
			);
		},
		endLiveCall: () => ({ ended: false }),
		recordCall: () => ({ recorded: true }),
		uploadFile: ({ data, ...meta }) => {
			const file = { id: newId("file"), ...meta, size: Math.floor((data.length * 3) / 4), createdAt: now() };
			state.files.push(file);
			return file;
		},
		startUpload: ({ size, ...meta }) => {
			const id = newId("up");
			const partBytes = 8 * 1024 * 1024;
			uploads.set(id, { meta, size, received: new Set() });
			return { id, partBytes, parts: Math.max(1, Math.ceil(size / partBytes)) };
		},
		uploadPart: ({ id, index }) => {
			const upload = uploads.get(id);
			if (!upload) throw new FakeHttpError(400, "upload", "That upload has ended or never started; start it again.");
			upload.received.add(index);
			return { ok: true };
		},
		finishUpload: ({ id }) => {
			const upload = uploads.get(id);
			if (!upload) throw new FakeHttpError(400, "upload", "That upload has ended or never started; start it again.");
			uploads.delete(id);
			const file = { id: newId("file"), ...upload.meta, size: upload.size, createdAt: now() };
			state.files.push(file);
			return file;
		},
		listFiles: ({ botId, kind }) => ({
			files: state.files.filter(
				(f) => (botId === undefined || f.botId === botId) && (kind === undefined || f.kind === kind),
			),
		}),
		getFile: ({ id }) => ({ file: find(state.files, id, "file"), url: `/__fake/files/${encodeURIComponent(id)}` }),
		deleteFile: ({ id }) => {
			state.files = state.files.filter((f) => f.id !== id);
			return { ok: true };
		},
		pinFile: ({ id, pinned }) => {
			const file = find(state.files, id, "file");
			if (pinned) file.pinned = true;
			else delete file.pinned;
			return file;
		},
		listApprovals: ({ botId }) => {
			expireDue();
			return { approvals: state.approvals.filter((a) => botId === undefined || a.botId === botId) };
		},
		answerApproval: ({ id, decision }) => {
			const approval = find(state.approvals, id, "approval");
			expireDue();
			if (approval.state !== "pending") return { result: approval.state === "expired" ? "expired" : "used", approval };
			if (decision !== "deny") executions.set(id, (executions.get(id) ?? 0) + 1);
			if (decision === "always" && !["always", "list", "tell", "spend"].includes(approval.why?.kind ?? ""))
				state.approvalSettings.allow.push({
					id: newId("rule"),
					kind: "tool",
					value: approval.action.tool,
					...(approval.action.target ? { target: approval.action.target } : {}),
					botId: approval.botId,
				});
			settleApproval(approval, decision === "deny" ? "denied" : "allowed");
			return { result: "ok", approval };
		},

		exportChallenge: () => ({}),
		pauseBot: ({ botId }) => Object.assign(bot(botId), { paused: true }),
		resumeBot: ({ botId }) => {
			const found = bot(botId);
			delete found.paused;
			return found;
		},

		listNotes: ({ botId }) => ({ notes: state.notes[bot(botId).id] ?? [] }),
		getNote: ({ botId, name }) => {
			const note = (state.notes[botId] ?? []).find((n) => n.name === name);
			if (!note) throw new FakeHttpError(404, "not_found", `no note ${name}`);
			return note;
		},
		deleteNote: ({ botId, name }) => {
			state.notes[botId] = (state.notes[botId] ?? []).filter((n) => n.name !== name);
			return { ok: true };
		},
		approveNote: ({ botId, name, version }) => {
			const note = (state.notes[botId] ?? []).find((n) => n.name === name);
			if (!note) throw new FakeHttpError(404, "not_found", `no note ${name}`);
			if ((note.version ?? 0) !== version)
				throw new FakeHttpError(
					409,
					"conflict",
					"This note changed since you opened it, so it was not kept. Read it again first.",
				);
			delete note.pending;
			return { ok: true };
		},
		bringBackNote: ({ botId, name }) => {
			const note = (state.notes[botId] ?? []).find((n) => n.name === name);
			if (!note) throw new FakeHttpError(404, "not_found", `no note ${name}`);
			if (note.letGo?.reason === "ended") delete note.endsOn;
			delete note.letGo;
			note.updatedAt = now();
			return { ok: true };
		},
		shareNotes: ({ botId, names }) => {
			const notes = (state.notes[botId] ?? []).filter((n) => names.includes(n.name));
			const keep = notes.filter((n) => n.outside || /password|salary|address|phone|health/i.test(n.body));
			const move = notes.filter((n) => !keep.includes(n));
			state.notes[botId] = (state.notes[botId] ?? []).filter((n) => !move.includes(n));
			state.sharedMemory.notes.push(...move.map((n) => ({ ...n, shared: true })));
			return { shared: move.length, keptPrivate: keep.length };
		},
		getSharedMemory: () => state.sharedMemory,
		listOpenWork: ({ botId }) => ({ items: state.openWork[bot(botId).id] ?? [] }),
		addOpenWork: ({ botId, text }) => {
			const item = { id: newId("ow"), text, done: false, createdAt: now() };
			(state.openWork[botId] ??= []).push(item);
			return item;
		},
		updateOpenWork: ({ botId, id, ...patch }) =>
			Object.assign(find(state.openWork[botId] ?? [], id, "open work item"), defined(patch)),
		deleteOpenWork: ({ botId, id }) => {
			state.openWork[botId] = (state.openWork[botId] ?? []).filter((item) => item.id !== id);
			return { ok: true };
		},

		getComputer: () => state.computer,
		getScreen: ({ botId, mode }) => {
			if (
				state.computer.status === "off" ||
				state.computer.status === "sleeping" ||
				state.computer.status === "starting"
			) {
				state.computer.status = "starting";
				hub.emit({ kind: "computer", state: state.computer });
				clock.setTimeout(() => {
					if (state.computer.status !== "starting") return;
					state.computer.status = "awake";
					hub.emit({ kind: "computer", state: state.computer });
				}, 1200);
			}
			return { url: `/__fake/screen?bot=${encodeURIComponent(botId)}&mode=${mode}`, expiresAt: now() + 60_000 };
		},
		setControl: ({ botId, take }) => {
			const screens = state.computer.screens.filter((s) => s.botId !== botId);
			state.computer.screens = [...screens, { botId, controller: take ? "user" : "bot" }];
			hub.emit({ kind: "computer", state: state.computer });
			return state.computer;
		},
		runMaintenance: ({ action, giveUpSaves }) => {
			state.computer.status = "maintenance";
			state.computer.job = { action };
			hub.emit({ kind: "computer", state: state.computer });
			const steps =
				action === "stop"
					? ["Saving the workspace", "Stopping"]
					: action === "update"
						? ["Saving the workspace", "Rebuilding on the current image", "Restoring the workspace"]
						: [
								action === "recover" ? "Recreating the computer" : "Discarding unsaved changes",
								"Restoring the last save",
							];
			steps.forEach((step, i) =>
				clock.setTimeout(
					() => {
						if (!state.computer.job) return;
						state.computer.job = { action, step };
						hub.emit({ kind: "computer", state: state.computer });
					},
					(i * 2_000) / steps.length,
				),
			);
			clock.setTimeout(() => {
				state.computer.job = undefined;
				state.computer.status = action === "stop" ? "off" : "awake";
				if (action !== "stop") state.computer.lastSavedAt = now();
				if (action === "reset" && giveUpSaves) delete state.computer.saveUnreadable;
				hub.emit({ kind: "computer", state: state.computer });
			}, 2_000);
			return state.computer;
		},
		getSetupScript: () => ({ script: state.setupScript }),
		putSetupScript: ({ script }) => {
			state.setupScript = script;
			return { script };
		},
		protectedInput: () => ({ ok: true }),
		listSignIns: ({ botId }) => ({ sites: state.signIns[bot(botId).id] ?? [] }),
		signOutSite: ({ botId, site }) => {
			const id = bot(botId).id;
			state.signIns[id] = (state.signIns[id] ?? []).filter((one) => one.site !== site);
			return { sites: state.signIns[id] };
		},
		startTeaching: ({ botId }) => {
			const id = bot(botId).id;
			const sessionId = `${id}-teach-${++vars.counter}`;
			const others = (state.computer.recordings ?? []).filter((one) => one.botId !== id);
			state.computer.recordings = [...others, { botId: id, sessionId, startedAt: Date.now() }];
			hub.emit({ kind: "computer", state: state.computer });
			return { sessionId };
		},
		stopTeaching: ({ botId }) => {
			endRecording(bot(botId).id);
			const draft = {
				name: "export-weekly-list",
				description: "Export this week's list from the CRM to the shared folder",
				content:
					"1. Open the CRM and sign in with the saved login.\n2. Filter contacts by this week.\n3. Export as CSV.\n4. Save it to shared/exports/.",
			};
			const thread = `bot:${bot(botId).id}` as const;
			const card = { type: "skill-draft" as const, draft, state: "draft" as const };
			const entry = { kind: "card" as const, id: newId("card"), createdAt: now(), card };
			hub.commit(thread, [["p", ["entries"], threadView(thread).entries.length, 0, [entry]]]);
			return draft;
		},
		discardTeaching: ({ botId }) => {
			endRecording(bot(botId).id);
			return { ok: true };
		},
	} satisfies Partial<Handlers>;
}
