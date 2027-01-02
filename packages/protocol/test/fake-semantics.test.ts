import { describe, expect, it } from "vitest";
import {
	ApiError,
	createApiClient,
	createFakeBackend,
	decodeFrame,
	defaultSeed,
	seedFrom,
	encodeFrame,
	type Entry,
	type ServerFrame,
} from "../src/index.ts";

const client = (fake = createFakeBackend()) => ({ fake, api: createApiClient(fake.fetch, "https://bots.test") });

describe("models are always the user's choice", () => {
	it("gives a new bot the account's chosen default model", async () => {
		const { fake, api } = client();
		const created = await api.createBot({ name: "Helper" });
		expect(created.model).toEqual(fake.state.account.defaultModel);
	});

	it("refuses to create a bot when the user has chosen no model", async () => {
		const seed = defaultSeed();
		seed.account.defaultModel = undefined;
		const { api } = client(createFakeBackend(seed));
		await expect(api.createBot({ name: "Helper" })).rejects.toMatchObject({ status: 400, code: "model_required" });
	});
});

describe("notes", () => {
	it("keeps a note waiting for its review when it is brought back", async () => {
		const seed = defaultSeed();
		const botId = seed.bots[0]!.id;
		const note = {
			name: "fair",
			description: "The fair",
			type: "fact" as const,
			body: "In May",
			outside: true,
			shared: false,
		};
		seed.notes[botId] = [{ ...note, updatedAt: 1, pending: true, letGo: { at: 2, reason: "forgotten" } }];
		const { api } = client(createFakeBackend(seed));
		await api.bringBackNote({ botId, name: "fair" });
		const { notes } = await api.listNotes({ botId });
		expect(notes).toMatchObject([{ name: "fair", pending: true }]);
		expect(notes[0]!.letGo).toBeUndefined();
	});

	it("keeps only the version of a note that the owner read", async () => {
		const { fake, api } = client();
		const botId = fake.state.bots[0]!.id;
		const note = {
			name: "fair",
			description: "The fair",
			type: "fact" as const,
			outside: true,
			shared: false,
			updatedAt: 1,
		};
		fake.state.notes[botId] = [{ ...note, body: "In June", version: 2, pending: true }];
		await expect(api.approveNote({ botId, name: "fair", version: 1 })).rejects.toMatchObject({ status: 409 });
		expect(fake.state.notes[botId]).toMatchObject([{ pending: true }]);
		await api.approveNote({ botId, name: "fair", version: 2 });
		expect(fake.state.notes[botId]![0]!.pending).toBeUndefined();
	});
});

describe("webhooks", () => {
	it("shows the secret URL once and stores only the hook id", async () => {
		const { api } = client();
		const minted = await api.mintWebhook({ id: "rt-incident" });
		expect(minted.url).toMatch(/^https:\/\/bots\.knightcode\.dev\/hooks\//);
		const stored = await api.getRoutine({ id: "rt-incident" });
		expect(JSON.stringify(stored)).not.toContain(minted.url);
	});
});

describe("exports", () => {
	it("stores the account and page exports as files that open", async () => {
		const { api } = client();
		for (const { fileId } of [await api.exportAccount({}), await api.exportPage({ id: "roadmap", format: "markdown" })])
			expect((await api.getFile({ id: fileId })).file.kind).toBe("bot-output");
	});
});

describe("page versions", () => {
	it("lists only versions that open, the bot's first and the owner's after", async () => {
		const { api } = client();
		const page = await api.getPage({ id: "roadmap" });
		await api.updatePage({ id: "roadmap", baseVersion: page.version, pinned: !page.pinned });
		const { versions } = await api.listPageVersions({ id: "roadmap" });
		expect(versions.map((v) => v.version)).toEqual([page.version + 1, page.version]);
		expect(versions.map((v) => v.author)).toEqual(["user", page.ownerBotId]);
		for (const { version } of versions)
			expect((await api.getPageVersion({ id: "roadmap", version: String(version) })).version).toBe(version);
	});
});

describe("provider enrollment", () => {
	it("accepts an enrollment token once", async () => {
		const { api } = client();
		const { token } = await api.beginEnrollment({ provider: "fake-oauth" });
		expect(
			(await api.completeEnrollment({ provider: "fake-oauth", token, credential: { kind: "oauth" } })).status,
		).toBe("connected");
		await expect(api.completeEnrollment({ provider: "fake-oauth", token, credential: {} })).rejects.toBeInstanceOf(
			ApiError,
		);
	});
});

describe("pages", () => {
	it("restores an earlier version as a new one", async () => {
		const { api } = client();
		const page = await api.getPage({ id: "roadmap" });
		await api.updatePage({ id: "roadmap", baseVersion: page.version, title: "Renamed" });
		const restored = await api.restorePageVersion({ id: "roadmap", version: String(page.version) });
		expect(restored.title).toBe("Roadmap");
		expect(restored.version).toBe(page.version + 2);
	});
});

describe("threads", () => {
	it("resumes a subscription from a version with only the ops it missed", async () => {
		const fake = createFakeBackend();
		const frames: ServerFrame[] = [];
		const socket = fake.connect();
		socket.addEventListener("message", (e) => frames.push(decodeFrame(String(e.data)) as ServerFrame));
		socket.send(encodeFrame({ type: "auth", ticket: "t" }));
		socket.send(encodeFrame({ type: "subscribe", botId: "inbox" }));
		await fake.clock.runAll();
		const view = frames.find((f) => f.type === "view")!;
		const since = view.type === "view" ? view.version : -1;
		socket.send(encodeFrame({ type: "unsubscribe", botId: "inbox" }));
		await createApiClient(fake.fetch, "https://bots.test").answerApproval({ id: "appr-dana", decision: "deny" });
		frames.length = 0;
		socket.send(encodeFrame({ type: "subscribe", botId: "inbox", since }));
		await fake.clock.runAll();
		expect(frames.filter((f) => f.type !== "event").map((f) => f.type)).toEqual(["ops"]);
	});

	it("passes some turns when everyone in a group is asked", async () => {
		const fake = createFakeBackend();
		const socket = fake.connect();
		socket.send(encodeFrame({ type: "auth", ticket: "t" }));
		socket.send(encodeFrame({ type: "submit", groupId: "launch", text: "@everyone status?", requestId: "r1" }));
		await fake.clock.runAll();
		const { entries } = await createApiClient(fake.fetch, "https://bots.test").getGroupHistory({ groupId: "launch" });
		expect(entries.slice(-3).map((e) => e.kind)).toContain("turn");
	});
});

describe("review fixes", () => {
	it("expires an approval through the op log, settling its inbox item", async () => {
		const fake = createFakeBackend();
		const frames: ServerFrame[] = [];
		const socket = fake.connect();
		socket.addEventListener("message", (e) => frames.push(decodeFrame(String(e.data)) as ServerFrame));
		socket.send(encodeFrame({ type: "auth", ticket: "t" }));
		socket.send(encodeFrame({ type: "subscribe", botId: "inbox" }));
		await fake.clock.runAll();
		await fake.clock.advance(25 * 3_600_000);
		frames.length = 0;
		const api = createApiClient(fake.fetch, "https://bots.test");
		expect((await api.answerApproval({ id: "appr-dana", decision: "allow" })).result).toBe("expired");
		await fake.clock.runAll();
		expect(JSON.stringify(frames.filter((f) => f.type === "ops"))).toContain("expired");
		expect((await api.listInbox({})).items.find((i) => i.id === "in-approval")?.done).toBe(true);
		expect(fake.executed("appr-dana")).toBe(0);
	});

	it("counts the apps whose sign-in ended once each, and not the items that are done", async () => {
		const seed = defaultSeed();
		const item = (id: string, entryId: string, done = false) =>
			({
				id,
				kind: "review",
				botId: "account",
				title: id,
				entryId,
				createdAt: 1,
				pinned: false,
				done,
				read: false,
			}) as const;
		seed.inbox = [
			item("a", "app:gmail"),
			item("b", "app:gmail:ca_2"),
			item("c", "app:notion", true),
			item("d", "app-events:slack:X"),
		];
		const api = createApiClient(createFakeBackend(seed).fetch, "https://bots.test");
		expect(await api.countEndedApps({})).toEqual({ apps: 1 });
	});

	it("shows the account's one mail address, shared by its bots", async () => {
		const { api } = client();
		await api.createBot({ name: "Helper" });
		expect((await api.getChannels({})).address).toBe("raghav@bots.knightcode.dev");
	});

	it("ends a streamed reply with the full text and the run stopped", async () => {
		const fake = createFakeBackend();
		const socket = fake.connect();
		socket.send(encodeFrame({ type: "auth", ticket: "t" }));
		socket.send(encodeFrame({ type: "submit", botId: "inbox", text: "hello", requestId: "r1" }));
		await fake.clock.runAll();
		const view = await createApiClient(fake.fetch, "https://bots.test").getHistory({ botId: "inbox" });
		const last = view.entries.at(-1);
		expect(view.running).toBe(false);
		expect(last).toMatchObject({ kind: "message", role: "assistant", text: fake.state.replies.inbox });
		expect(last && "streaming" in last).toBe(false);
	});

	it("says ready with the seed's own account id", async () => {
		const fake = createFakeBackend();
		const frames: ServerFrame[] = [];
		const socket = fake.connect();
		socket.addEventListener("message", (e) => frames.push(decodeFrame(String(e.data)) as ServerFrame));
		socket.send(encodeFrame({ type: "auth", ticket: "t" }));
		await fake.clock.runAll();
		expect(frames[0]).toEqual({ type: "ready", accountId: fake.state.account.id });
	});

	it("commits a test-run entry matching the real backend when testing a routine", async () => {
		const { fake, api } = client();
		const routine = fake.state.routines[0]!;
		await api.testRoutine({ id: routine.id });
		const running = (await api.getHistory({ botId: routine.botId })).entries.at(-1);
		expect(running).toMatchObject({
			kind: "routine-run",
			routineId: routine.id,
			name: routine.name,
			source: "test",
			title: "Test run",
			prompt: routine.prompt.trim(),
			status: "running",
			messages: [],
		});
		await fake.clock.runAll();
		const done = (await api.getHistory({ botId: routine.botId })).entries.at(-1);
		expect(done).toMatchObject({
			kind: "routine-run",
			routineId: routine.id,
			name: routine.name,
			source: "test",
			title: "Test run",
			prompt: routine.prompt.trim(),
			status: "done",
		});
		expect(done?.kind === "routine-run" ? done.messages : []).toHaveLength(1);
	});

	it("commits a webhook routine-run entry matching the real backend when testing a webhook", async () => {
		const { fake, api } = client();
		const routine = fake.state.routines.find((candidate) => candidate.id === "rt-incident")!;
		expect(await api.testWebhook({ id: routine.id })).toEqual({ fired: 1 });
		const defaultRun = (await api.getHistory({ botId: routine.botId })).entries.at(-1);
		expect(defaultRun).toMatchObject({
			kind: "routine-run",
			routineId: routine.id,
			name: routine.name,
			source: "webhook",
			title: "Received a webhook: test",
			prompt: routine.prompt.trim(),
			event: JSON.stringify({ type: "test", test: true }, null, 2),
			status: "running",
			messages: [],
		});
		expect(defaultRun && "appId" in defaultRun).toBe(false);

		await api.updateRoutine({
			id: routine.id,
			triggers: [
				{
					kind: "webhook",
					id: "wh-incident",
					eventType: "deploy.done",
					filters: [{ path: "data.env", equals: "prod" }],
				},
			],
		});
		expect(await api.testWebhook({ id: routine.id })).toEqual({ fired: 1 });
		const typedRun = (await api.getHistory({ botId: routine.botId })).entries.at(-1);
		expect(typedRun).toMatchObject({
			kind: "routine-run",
			routineId: routine.id,
			name: routine.name,
			source: "webhook",
			title: "Received a webhook: deploy.done",
			event: JSON.stringify({ type: "deploy.done", test: true, data: { env: "prod" } }, null, 2),
			status: "running",
		});
		await fake.clock.runAll();
		const done = (await api.getHistory({ botId: routine.botId })).entries.at(-1);
		expect(done).toMatchObject({
			kind: "routine-run",
			routineId: routine.id,
			source: "webhook",
			title: "Received a webhook: deploy.done",
			status: "done",
		});
		expect(done?.kind === "routine-run" ? done.messages : []).toHaveLength(1);
	});
});

describe("seeds", () => {
	it("fills fields a partial seed leaves out from the default seed", () => {
		const seed = seedFrom({ bots: [] });
		expect(seed.bots).toEqual([]);
		expect(seed.catalog.length).toBeGreaterThan(0);
	});
});

describe("importing a recipe with a setup skill", () => {
	const recipe = {
		profile: { name: "Imported", description: "Help with the inbox" },
		memory: [],
		skills: [{ name: "setup", description: "Set up", content: "Ask three questions" }],
		routines: [],
		plugins: [],
		gettingStarted: { skill: "setup" },
	};
	const selection = { memory: [], sharedMemory: [], skills: [0], routines: [], plugins: [] };

	it("always adds a Run setup button and never runs setup unless asked", async () => {
		const { fake, api } = client();
		const { bot } = await api.importRecipe({ recipe, origin: "other", ...selection, runSetup: false });
		const view = await api.getHistory({ botId: bot.id });
		expect(view.entries.some((e) => e.kind === "card" && e.card.type === "run-setup" && e.card.skill === "setup")).toBe(
			true,
		);
		expect(fake.state.runs.some((run) => run.botId === bot.id)).toBe(false);
	});

	it("starts the setup run when the user ticked it", async () => {
		const { fake, api } = client();
		const { bot } = await api.importRecipe({ recipe, origin: "other", ...selection, runSetup: true });
		expect(fake.state.runs.find((run) => run.botId === bot.id)?.title).toBe("Setup: setup");
	});
});

describe("creating a bot from a template", () => {
	it("applies the template and adds its routines paused", async () => {
		const seed = defaultSeed();
		seed.templates = [
			{
				id: "daily",
				name: "Daily Briefing",
				area: "Productivity",
				description: "A morning summary",
				instructions: "Write the brief",
				avatar: { shape: "egg", color: "yellow" },
				connectors: ["gmail"],
				routines: [{ name: "Daily briefing", prompt: "Write this morning's briefing." }],
			},
		];
		const { fake, api } = client(createFakeBackend(seed));
		const bot = await api.createBot({ name: "Brief", templateId: "daily" });
		expect(bot.instructions).toBe("Write the brief");
		const routines = fake.state.routines.filter((r) => r.botId === bot.id);
		expect(routines.map((r) => [r.name, r.active])).toEqual([["Daily briefing", false]]);
	});
});

describe("onboarding", () => {
	it("ticks each step when the user does it", async () => {
		const { api } = client();
		const done = async () => (await api.getOnboarding({})).items.filter((item) => item.done).map((item) => item.id);
		expect(await done()).toEqual([]);
		await api.connectProvider({ provider: "fake", apiKey: "sk-test" });
		await api.createBot({ name: "Helper" });
		await api.connectApp({ appId: "sentry", skills: false });
		await api.updateApprovalSettings({});
		await api.linkSlackDms({});
		expect(await done()).toEqual(["providers", "bot", "app", "approvals", "chat-app"]);
	});
});

it("pages through the messages before the live chat, gives one with those around it, and finds them by search", async () => {
	const seed = defaultSeed();
	const said = (id: string, at: number): Entry => ({
		kind: "message",
		id,
		role: "user",
		text: `Old ${id}`,
		createdAt: at,
	});
	const live = seed.threads["bot:inbox"]!;
	seed.threads["bot:inbox"] = { ...live, hasEarlier: true, from: live.entries[0]!.id };
	seed.olderEntries = { "bot:inbox": Array.from({ length: 30 }, (_, index) => said(`o${index}`, index)) };
	const api = createApiClient(createFakeBackend(seed).fetch, "https://bots.test");
	const page = await api.getHistory({ botId: "inbox", before: live.entries[0]!.id, limit: 20 });
	expect(page).toMatchObject({ hasEarlier: true, from: "o10" });
	expect((await api.getHistory({ botId: "inbox", before: "o10", limit: 20 })).entries).toHaveLength(10);
	const around = await api.getHistory({ botId: "inbox", around: "o3" });
	expect(around.entries.map((entry) => entry.id)).toContain("o4");
	expect((await api.getHistory({ botId: "inbox", around: "gone" })).entries).toEqual([]);
	await expect(api.getHistory({ botId: "inbox", before: "gone" })).rejects.toMatchObject({
		status: 400,
		code: "unknown_place",
	});
	expect((await api.search({ q: "old o29" })).hits).toMatchObject([
		{ kind: "message", id: "o29", botId: "inbox", at: 29 },
	]);
});
