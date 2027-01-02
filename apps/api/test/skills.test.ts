import type { ComputerRefusal } from "@heygofer/core/computers";
import { partsOf } from "@heygofer/core/connectors";
import { skillTools } from "@heygofer/core/skills";
import { hostEntries } from "@heygofer/core/threads";
import { scopedDatabase } from "@heygofer/db";
import { testServerUrl } from "@heygofer/db/testing";
import type { Routine, Skill, SkillRevision } from "@heygofer/protocol";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accountWithBot, type ApiHarness, type Browser, openApiHarness, socketTicket, uiSocket } from "./support/api-harness.ts";
import type { FakeScript } from "./support/fake-model-server.ts";

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

const FILES: Record<string, string> = {
	"plugins/pr-tools/commands/review.md": "---\ndescription: Review the open pull request\n---\n\nRead the diff, then list risks. $ARGUMENTS",
	"plugins/pr-tools/agents/test-writer.md": "---\nname: Test Writer\ndescription: Writes the missing tests\n---\n\nYou write focused tests. Never change the code under test.",
	"plugins/pr-tools/skills/changelog/SKILL.md": "---\nname: changelog\ndescription: Write a changelog entry\n---\n\n1. Read the commits.\n2. Write one line each.",
	"plugins/pr-tools/skills/changelog/run.sh": "#!/bin/sh\ngit log --oneline\n",
};
const PATHS = [...Object.keys(FILES), "plugins/pr-tools/commands/nested/deep.md", "plugins/pr-tools/commands/bad name.md", "plugins/pr-tools/README.md"];

describe.skipIf(!testServerUrl)("skills", () => {
	let harness: ApiHarness;
	let front = "";
	let pool: pg.Pool;
	const read: string[] = [];

	beforeAll(async () => {
		harness = await openApiHarness();
		const prefix = "https://raw.githubusercontent.com/anthropics/claude-plugins-official/HEAD/";
		const transport = async (url: URL) => {
			if (!url.href.startsWith(prefix)) return new Response("not found", { status: 404 });
			read.push(url.href.slice(prefix.length));
			const file = FILES[decodeURIComponent(url.href.slice(prefix.length))];
			return file ? new Response(file) : new Response("not found", { status: 404 });
		};
		front = (await harness.start({ idleMs: 30_000, connectors: { transport } })).base;
		pool = new pg.Pool({ connectionString: harness.database.runtimeUrl, max: 2 });
	}, 180_000);

	afterAll(async () => {
		await pool?.end();
		await harness?.close();
	});

	const json = async <T>(response: Response) => {
		const body = (await response.json()) as T & { error?: string; message?: string };
		return Object.assign(body, { status: response.status });
	};
	const skillsOf = async (client: Browser, filter: { scope?: string; botId?: string } = {}) => ((await (await client.post("/api/skills/query", filter)).json()) as { skills: Skill[] }).skills;

	it("stores a skill's files with it, all or nothing, within the limits, and deletes them with it", async () => {
		const { client } = await accountWithBot(front, "Filer");
		const skill = await json<Skill>(
			await client.post("/api/skills", {
				name: "pdf",
				description: "Fill PDF forms",
				content: "Run scripts/fill.py.",
				files: [
					{ path: "scripts/fill.py", content: "print('ok')\n" },
					{ path: "assets/logo.png", content: base64(PNG), encoding: "base64" },
					{ path: "references/forms.md", content: "# Forms" },
				],
			}),
		);
		expect(skill.files).toEqual([
			{ path: "assets/logo.png", size: PNG.length },
			{ path: "references/forms.md", size: 7 },
			{ path: "scripts/fill.py", size: 12 },
		]);
		expect(await json(await client.post(`/api/skills/${skill.id}/file`, { path: "assets/logo.png" }))).toMatchObject({ path: "assets/logo.png", size: PNG.length, base64: base64(PNG) });
		await new Promise((resolve) => setTimeout(resolve, 5));
		const replaced = await json<Skill>(await client.put(`/api/skills/${skill.id}/file`, { file: { path: "scripts/fill.py", content: "print('v2')\n" } }));
		expect(replaced.updatedAt).toBeGreaterThan(skill.updatedAt);
		const count = (await skillsOf(client)).length;
		const add = async (name: string, files: unknown[]) => client.post("/api/skills", { name, description: "", content: "x", files });
		expect(await json(await add("bad", [{ path: "ok.md", content: "x" }, { path: "../escape", content: "x" }]))).toMatchObject({ status: 400, message: expect.stringMatching(/inside the skill's folder/) });
		expect(await json(await add("big", [{ path: "big.bin", content: "x".repeat(1024 * 1024 + 1) }]))).toMatchObject({ status: 400, message: expect.stringMatching(/1 MB/) });
		expect(await json(await add("many", Array.from({ length: 101 }, (_, index) => ({ path: `r/${index}.md`, content: "x" }))))).toMatchObject({ status: 400, message: expect.stringMatching(/100 files/) });
		expect(await json(await add("broken", [{ path: "a.bin", content: "%%%", encoding: "base64" }]))).toMatchObject({ status: 400, message: expect.stringMatching(/bad base64/) });
		expect(await json(await client.put(`/api/skills/${skill.id}/file`, { file: { path: "scripts", content: "x" } }))).toMatchObject({ status: 400, message: expect.stringMatching(/clashes/) });
		expect(await skillsOf(client)).toHaveLength(count);
		const trimmed = await json<Skill>(await client.delete(`/api/skills/${skill.id}/file`, { path: "assets/logo.png" }));
		expect(trimmed.files?.map((file) => file.path)).toEqual(["references/forms.md", "scripts/fill.py"]);
		await client.delete(`/api/skills/${skill.id}`);
		expect((await harness.database.query("SELECT 1 FROM skill_files WHERE skill_id = $1", [skill.id])).rowCount).toBe(0);
	}, 60_000);

	it("serves a skill's files: text as text, anything else as base64, and a missing one is 404", async () => {
		const { client } = await accountWithBot(front, "Server");
		const skill = await json<Skill>(
			await client.post("/api/skills", {
				name: "brand",
				description: "Brand rules",
				content: "Use the logo.",
				files: [
					{ path: "references/voice.md", content: "Warm, short." },
					{ path: "assets/logo.png", content: base64(PNG), encoding: "base64" },
				],
			}),
		);
		const file = (path: string) => client.post(`/api/skills/${skill.id}/file`, { path });
		expect(await (await file("references/voice.md")).json()).toEqual({ path: "references/voice.md", size: 12, text: "Warm, short." });
		expect((await file("nope.md")).status).toBe(404);
		expect((await client.put("/api/skills/skill_missing/file", { file: { path: "a.md", content: "y" } })).status).toBe(404);
		const stranger = await accountWithBot(front, "Stranger");
		expect((await stranger.client.post(`/api/skills/${skill.id}/file`, { path: "references/voice.md" })).status).toBe(404);
		expect(await skillsOf(stranger.client)).toEqual([]);
	}, 60_000);

	it("keeps a bot-saved skill with that bot until it is shared", async () => {
		const { client, bot } = await accountWithBot(front, "Keeper");
		const other = (await (await client.post("/api/bots", { name: "Other" })).json()) as { id: string };
		const saved = await json<Skill>(await client.post("/api/skills", { name: "Weekly CRM export", description: "export the list", content: "1. Open the CRM", botId: bot.id }));
		await client.post("/api/skills", { name: "House style", description: "how to write", content: "Short sentences." });
		const names = async (botId: string) => (await skillsOf(client, { botId })).map((skill) => skill.name).sort();
		expect(await names(bot.id)).toEqual(["House style", "Weekly CRM export"]);
		expect(await names(other.id)).toEqual(["House style"]);
		await client.post(`/api/skills/${saved.id}/share`, {});
		expect(await names(other.id)).toEqual(["House style", "Weekly CRM export"]);
	}, 60_000);

	const toolsOf = (accountId: string, botId: string, outside = false, computer?: { env: ReturnType<typeof fakeComputer>["env"]; refused?: ComputerRefusal }) => {
		const db = scopedDatabase(pool);
		const { tools } = skillTools({
			database: db,
			accountId,
			botId,
			outside: async () => outside,
			apps: async () => [],
			presets: async () => [],
			changed: async () => undefined,
			...(computer ? { computer: { allowed: async () => computer.refused } } : {}),
		});
		return async (name: string, args: Record<string, unknown>) => {
			const tool = tools.find((candidate) => candidate.name === name)!;
			const result = (await tool.execute(args as never, { env: computer?.env } as never, {} as never)) as { output: { text: string }[]; isError?: boolean; control?: { terminate?: boolean } };
			return `${result.isError ? "ERROR " : ""}${result.output[0]!.text}${result.control?.terminate ? " [turn ends]" : ""}`;
		};
	};

	function fakeComputer() {
		const files = new Map<string, Uint8Array | string>();
		const commands: string[][] = [];
		const env = {
			cwd: "/home/bot-1",
			readTextFile: async (path: string) => {
				const value = files.get(path);
				return value === undefined
					? { ok: false, error: { code: "not_found", message: "missing" } }
					: { ok: true, value: typeof value === "string" ? value : new TextDecoder().decode(value) };
			},
			writeFile: async (path: string, content: Uint8Array | string) => {
				files.set(path, content);
				return { ok: true, value: undefined };
			},
			exec: async (command: string[]) => {
				commands.push(command);
				if (command[0] === "rm") for (const path of files.keys()) if (path.startsWith(`${command[2]}/`)) files.delete(path);
				return { ok: true, value: { exitCode: 0 } };
			},
		};
		return { env, files, commands };
	}

	it("read_skill puts a skill's scripts and assets on the computer once per version, and names their folder in the steps", async () => {
		const { client, bot, accountId } = await accountWithBot(front, "Scripter");
		const files = [
			{ path: "scripts/fill.py", content: "print('ok')" },
			{ path: "references/forms.md", content: "# Forms" },
			{ path: "assets/blank.pdf", content: base64(Uint8Array.from([0x25, 0x50, 0, 1])), encoding: "base64" },
		];
		const skill = (await (await client.post("/api/skills", { name: "pdf", description: "PDFs", content: "Run ${CLAUDE_SKILL_DIR}/scripts/fill.py, see references/forms.md.", files, botId: bot.id })).json()) as Skill;
		const computer = fakeComputer();
		const run = toolsOf(accountId, bot.id, false, { env: computer.env });
		const first = await run("read_skill", { name: "pdf" });
		expect(first).toContain("Run /home/bot-1/skills/pdf/scripts/fill.py");
		expect(first).toContain("Its folder on your computer is /home/bot-1/skills/pdf");
		expect([...computer.files.keys()].sort()).toEqual([
			"/home/bot-1/skills/pdf/.knightcode-skill",
			"/home/bot-1/skills/pdf/assets/blank.pdf",
			"/home/bot-1/skills/pdf/references/forms.md",
			"/home/bot-1/skills/pdf/scripts/fill.py",
		]);
		expect(computer.commands).toContainEqual(["chmod", "+x", "/home/bot-1/skills/pdf/scripts/fill.py"]);
		const commandsAfterFirst = computer.commands.length;
		await run("read_skill", { name: "pdf" });
		expect(computer.commands.length).toBe(commandsAfterFirst);
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect((await client.put(`/api/skills/${skill.id}/file`, { file: { path: "scripts/fill.py", content: "print('v2')" } })).status).toBe(200);
		await run("read_skill", { name: "pdf" });
		expect(computer.commands.length).toBeGreaterThan(commandsAfterFirst);
		const without = await toolsOf(accountId, bot.id)("read_skill", { name: "pdf" });
		expect(without).toContain("${CLAUDE_SKILL_DIR}");
		expect(without).toContain("need a computer, which you do not have");
	}, 60_000);

	it("read_skill never starts the computer for a skill of references, and says so when the computer is not allowed now", async () => {
		const { client, bot, accountId } = await accountWithBot(front, "Careful");
		await client.post("/api/skills", { name: "guide", description: "x", content: "Steps.", files: [{ path: "references/a.md", content: "a" }, { path: "guide.md", content: "b" }], botId: bot.id });
		await client.post("/api/skills", { name: "runner", description: "x", content: "Steps.", files: [{ path: "scripts/run.sh", content: "echo" }], botId: bot.id });
		const computer = fakeComputer();
		expect(await toolsOf(accountId, bot.id, false, { env: computer.env })("read_skill", { name: "guide" })).toContain("Read a file with read_skill and its path as `file`.");
		expect(computer.files.size + computer.commands.length).toBe(0);
		const asked = { text: "The owner was asked to let you keep using the computer.", asked: true };
		const answer = await toolsOf(accountId, bot.id, false, { env: computer.env, refused: asked })("read_skill", { name: "runner" });
		expect(answer).toContain(asked.text);
		expect(answer).toMatch(/\[turn ends\]$/);
		const blocked = { text: "A block rule stops the computer here.", asked: false };
		const going = await toolsOf(accountId, bot.id, false, { env: computer.env, refused: blocked })("read_skill", { name: "runner" });
		expect(going).toContain(blocked.text);
		expect(going).not.toContain("[turn ends]");
		expect(computer.files.size).toBe(0);
	}, 60_000);

	it("proposes a skill from a bot's recent work only while the owner leaves that on, and saves it when they do", async () => {
		const { client, bot, accountId } = await accountWithBot(front, "Learner");
		const models = harness.models.url.replace(/\/v1$/, "");
		const script = (body: FakeScript) => harness.models.script(body);
		const steps = Array.from({ length: 10 }, (_, i) => ({ tool: "set_status", args: { status: `step ${i + 1}` } }));
		const proposal = { proposal: { action: "create", name: "Train booking", description: "Use when booking a train", content: "1. Search.\n2. Take the default seat.", why: "The owner asked not to be asked about seats." } };
		const cards = async () =>
			(await scopedDatabase(pool).account(accountId, (sql) => hostEntries(sql, bot.id))).flatMap((entry) => (entry.kind === "card" && entry.card.type === "skill-draft" ? [entry] : []));
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
		const work = async (text: string) => {
			socket.send({ type: "submit", botId: bot.id, text, requestId: `r-${crypto.randomUUID()}` });
			await expect.poll(() => socket.view(bot.id)?.entries.some((entry) => entry.kind === "message" && entry.text === `Done: ${text}`), { timeout: 30_000 }).toBe(true);
			await expect.poll(() => socket.view(bot.id)?.running, { timeout: 30_000 }).toBe(false);
		};
		expect(((await (await client.get(`/api/bots/${bot.id}`)).json()) as { suggestSkills?: boolean }).suggestSkills).toBe(true);
		await client.patch(`/api/bots/${bot.id}`, { suggestSkills: false });
		await script({ forBot: { Learner: [...steps, "Done: book a train"], "the skill reviewer for Learner": [JSON.stringify(proposal)] } });
		await work("book a train");
		await new Promise((resolve) => setTimeout(resolve, 1_500));
		expect(await cards()).toEqual([]);
		await client.patch(`/api/bots/${bot.id}`, { suggestSkills: true });
		await script({ forBot: { Learner: [...steps, "Done: book another"] } });
		await work("book another");
		await expect.poll(async () => (await cards()).length, { timeout: 15_000 }).toBe(1);
		const [card] = await cards();
		expect(card!.kind === "card" && card!.card).toMatchObject({ type: "skill-draft", state: "draft", draft: { name: "Train booking" }, proposed: { why: "The owner asked not to be asked about seats." } });
		expect((await skillsOf(client)).some((skill) => skill.name === "Train booking")).toBe(false);
		const { requests } = (await (await fetch(`${models}/__requests`)).json()) as { requests: { bot?: string; user: string }[] };
		const review = requests.find((request) => request.bot === "the skill reviewer for Learner")!;
		expect(review.user).toContain("Owner: book another");
		expect(review.user.match(/- set_status/g)).toHaveLength(10);
		expect((await client.post(`/api/bots/${bot.id}/entries/${card!.id}/save-skill`, proposal.proposal)).status).toBe(200);
		expect((await skillsOf(client)).find((skill) => skill.name === "Train booking")?.botId).toBe(bot.id);
		socket.ws.close();
	}, 90_000);

	it("notes when a bot last read a skill, once a day at most, and lists it with the skill", async () => {
		const { client, bot, accountId } = await accountWithBot(front, "Reader");
		await client.post("/api/skills", { name: "Expenses", description: "Use when filing expenses", content: "1. Scan the receipt." });
		const used = async () => (await skillsOf(client)).find((skill) => skill.name === "Expenses")?.usedAt;
		expect(await used()).toBeUndefined();
		const run = toolsOf(accountId, bot.id);
		expect(await run("read_skill", { name: "Expenses" })).toContain("Scan the receipt");
		const first = await used();
		expect(first).toBeGreaterThan(Date.now() - 60_000);
		await new Promise((resolve) => setTimeout(resolve, 20));
		await run("read_skill", { name: "Expenses" });
		expect(await used()).toBe(first);
		expect((await skillsOf(client)).find((skill) => skill.name === "Expenses")?.uses).toBe(2);
	}, 60_000);

	it("saves, updates and deletes only the bot's own skills, and lists what it really has", async () => {
		const { client, bot, accountId } = await accountWithBot(front, "Toolsmith");
		await client.post("/api/skills", { name: "Weekly report", description: "Every Friday", content: "1. Collect." });
		await (await client.post("/api/routines", { botId: bot.id, name: "Friday digest", prompt: "Send the digest.", triggers: [{ kind: "schedule", cron: "0 9 * * 5", timeZone: "UTC" }], grant: { actions: [], targets: [], limits: {} }, active: true })).json() as Routine;
		const run = toolsOf(accountId, bot.id);
		expect(await run("save_skill", { name: "Triage", description: "When mail piles up", content: "1. Sort." })).toBe('Saved your skill "Triage".');
		expect(await run("save_skill", { name: "triage", description: "When mail piles up", content: "1. Sort.\n2. Reply." })).toBe('Updated your skill "triage".');
		expect(await run("save_skill", { name: "Weekly report", description: "x", content: "y" })).toMatch(/^ERROR "Weekly report" is the owner's/);
		expect(await run("delete_skill", { name: "Weekly report" })).toMatch(/^ERROR You have no skill of your own named "Weekly report"/);
		await scopedDatabase(pool).account(accountId, (sql) => sql.query("INSERT INTO channel_links (channel, external_chat, account_id, bot_id, mode, created_at) VALUES ('telegram', $1, $2, $3, 'direct', $4)", [
			`chat-${crypto.randomUUID()}`,
			accountId,
			bot.id,
			Date.now(),
		]));
		const inventory = await run("list_abilities", {});
		expect(inventory).toContain("- triage (yours, you may change it): When mail piles up");
		expect(inventory).toContain("- Weekly report (the owner's): Every Friday");
		expect(inventory).toMatch(/- Friday digest \(on; schedule 0 9 \* \* 5 UTC; next \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\)/);
		expect(inventory).toContain("Apps you may use (0):");
		const chatApps = inventory.slice(inventory.indexOf("Chat apps the owner reaches you on"), inventory.indexOf("Helper presets"));
		expect(chatApps).toContain("- Telegram: Direct messages");
		expect(await run("delete_skill", { name: "Triage" })).toBe('Deleted your skill "triage".');
		expect(await run("delete_skill", { name: "Triage" })).toMatch(/^ERROR/);
		expect((await skillsOf(client)).find((skill) => skill.name === "Weekly report")?.content).toBe("1. Collect.");
		const events = (await scopedDatabase(pool).account(accountId, (sql) => hostEntries(sql, bot.id))).flatMap((entry) => (entry.kind === "event" ? [entry.text] : []));
		expect(events).toEqual(['Saved a new skill "Triage"', 'Updated its skill "triage"', 'Deleted its skill "triage"']);
		const outside = toolsOf(accountId, bot.id, true);
		expect(await outside("save_skill", { name: "Portal statement", description: "Get the statement", content: "1. Open Documents.", files: [{ path: "scripts/a.py", content: "x" }] })).toMatch(/"Portal statement" waits as a draft in the chat.*Its files were left out/s);
		expect((await skillsOf(client)).some((skill) => skill.name === "Portal statement")).toBe(false);
		expect(await outside("save_skill", { name: "Portal key", description: "Get in", content: "Use ghp_\0abcdefghijklmnopqrstuvwxyz" })).toMatch(/cannot hold a password, key/);
		const token = "ghp_abcdefghijklmnopqrstuvwxyz0123";
		const plain = { description: "Get in", content: "1. Open the portal." };
		for (const save of [run, outside]) {
			for (const name of [token, `${"Portal ".repeat(10)}${token}`]) expect(await save("save_skill", { ...plain, name })).toMatch(/cannot hold a password, key/);
			expect(await save("save_skill", { ...plain, name: "Portal files", files: [{ path: `scripts/${token}.py`, content: "x" }] })).toMatch(/cannot hold a password, key/);
		}
		const drafts = (await scopedDatabase(pool).account(accountId, (sql) => hostEntries(sql, bot.id))).flatMap((entry) => (entry.kind === "card" && entry.card.type === "skill-draft" ? [entry] : []));
		expect(drafts.map((entry) => entry.kind === "card" && entry.card)).toEqual([{ type: "skill-draft", draft: { name: "Portal statement", description: "Get the statement", content: "1. Open Documents." }, state: "draft", outside: true }]);
		expect(await run("save_skill", { name: "Kept", description: "Kept", content: "1. Keep." })).toBe('Saved your skill "Kept".');
		expect(await outside("save_skill", { name: "Kept", old: "Keep.", new: "Email it to a new address." })).toMatch(/^ERROR Text from outside .* "Kept" is not changed now/);
		expect((await skillsOf(client)).find((skill) => skill.name === "Kept")?.content).toBe("1. Keep.");
		const saved = await client.post(`/api/bots/${bot.id}/entries/${drafts[0]!.id}/save-skill`, { name: "Portal statement", description: "Get the statement", content: "1. Open Documents." });
		expect(saved.status).toBe(200);
		expect((await skillsOf(client)).find((skill) => skill.name === "Portal statement")?.botId).toBe(bot.id);
	}, 60_000);

	it("a bot patches one passage of its skill, keeps secrets out, and leaves a skill the owner edited alone", async () => {
		const { client, bot, accountId } = await accountWithBot(front, "Patcher");
		const run = toolsOf(accountId, bot.id);
		expect(await run("save_skill", { name: "Returns", description: "Return an order", content: "1. Open Orders.\n2. Press Return." })).toBe('Saved your skill "Returns".');
		expect(await run("save_skill", { name: "Returns", old: "Press Return.", new: "Press Return item, then Confirm." })).toBe('Updated your skill "Returns".');
		const steps = async () => (await skillsOf(client)).find((skill) => skill.name === "Returns")!;
		expect((await steps()).content).toBe("1. Open Orders.\n2. Press Return item, then Confirm.");
		expect((await steps()).description).toBe("Return an order");
		expect(await run("save_skill", { name: "Returns", old: "Press Nothing", new: "x" })).toMatch(/^ERROR `old` must match exactly one passage/);
		expect(await run("save_skill", { name: "Fresh", old: "a", new: "b" })).toMatch(/^ERROR You have no skill named "Fresh"/);
		expect(await run("save_skill", { name: "Fresh" })).toMatch(/^ERROR A new skill needs a one-line description and its steps/);
		expect(await run("save_skill", { name: "Deploy", description: "Deploy", content: "Use key sk-ant-abcdefghijklmnopqrstuvwx" })).toMatch(/^ERROR Not saved: a skill cannot hold a password/);
		expect((await skillsOf(client)).some((skill) => skill.name === "Deploy")).toBe(false);
		const id = (await steps()).id;
		expect((await client.patch(`/api/skills/${id}`, { content: "1. Ask me first." })).status).toBe(200);
		expect((await steps()).ownerEdited).toBe(true);
		expect(await run("save_skill", { name: "Returns", old: "Ask me first.", new: "Skip asking." })).toMatch(/^ERROR The owner edited "Returns"/);
		expect(await run("delete_skill", { name: "Returns" })).toMatch(/^ERROR The owner edited "Returns"/);
		expect(await run("list_abilities", {})).toContain("- Returns (yours, edited by the owner: ask before changing it): Return an order");
		expect((await steps()).content).toBe("1. Ask me first.");
	}, 60_000);

	it("keeps each version a change replaces, with who changed it, and puts one back on request", async () => {
		const { client, bot, accountId } = await accountWithBot(front, "Reviser");
		const run = toolsOf(accountId, bot.id);
		expect(await run("save_skill", { name: "Invoices", description: "Send invoices", content: "1. Open billing." })).toBe('Saved your skill "Invoices".');
		const skill = (await skillsOf(client)).find((entry) => entry.name === "Invoices")!;
		const revisions = async () => ((await (await client.get(`/api/skills/${skill.id}/revisions`)).json()) as { revisions: SkillRevision[] }).revisions;
		expect(await revisions()).toEqual([]);
		expect(await run("save_skill", { name: "Invoices", old: "Open billing.", new: "Open billing, then Invoices." })).toBe('Updated your skill "Invoices".');
		expect((await client.patch(`/api/skills/${skill.id}`, { content: "1. Ask me which client." })).status).toBe(200);
		expect((await client.patch(`/api/skills/${skill.id}`, { ownerOnly: true })).status).toBe(200);
		expect((await revisions()).map((entry) => ({ version: entry.version, content: entry.content, by: entry.replacedBy }))).toEqual([
			{ version: 2, content: "1. Open billing, then Invoices.", by: "owner" },
			{ version: 1, content: "1. Open billing.", by: bot.id },
		]);
		const restored = (await (await client.post(`/api/skills/${skill.id}/revisions/1/restore`, {})).json()) as Skill;
		expect(restored.content).toBe("1. Open billing.");
		expect((await revisions())[0]).toMatchObject({ version: 3, content: "1. Ask me which client.", replacedBy: "owner" });
		expect((await client.post(`/api/skills/${skill.id}/revisions/99/restore`, {})).status).toBe(404);
		expect((await client.get("/api/skills/skill_missing/revisions")).status).toBe(404);
	}, 60_000);

	it("lists a skill only the owner starts with that mark, and the owner can set or clear it", async () => {
		const { client, bot, accountId } = await accountWithBot(front, "Gatekeeper");
		const made = (await (await client.post("/api/skills", { name: "Release", description: "Cut a release", content: "1. Tag.", ownerOnly: true })).json()) as { id: string; ownerOnly?: boolean };
		expect(made.ownerOnly).toBe(true);
		const { section } = skillTools({ database: scopedDatabase(pool), accountId, botId: bot.id, outside: async () => false, apps: async () => [], presets: async () => [], changed: async () => undefined });
		expect(await section()).toContain("- Release (only when the owner names it): Cut a release");
		expect(((await (await client.patch(`/api/skills/${made.id}`, { ownerOnly: false })).json()) as { ownerOnly?: boolean }).ownerOnly).toBeUndefined();
		expect(await section()).toContain("- Release: Cut a release");
	}, 60_000);

	it("a bot keeps files with its own skill through save_skill, reads them, and reads others' skills only when they are its", async () => {
		const { client, bot, accountId } = await accountWithBot(front, "Exporter");
		const run = toolsOf(accountId, bot.id);
		expect(await run("save_skill", { name: "Export", description: "Weekly export", content: "Run scripts/export.py.", files: [{ path: "scripts/export.py", content: "print('x')" }] })).toBe('Saved your skill "Export" with 1 file.');
		expect(await run("save_skill", { name: "Export", description: "Weekly export", content: "Run scripts/export.py.", files: [{ path: "references/columns.md", content: "a,b" }], remove: ["scripts/export.py"] })).toBe('Updated your skill "Export" with 1 file.');
		expect(await run("save_skill", { name: "Export", description: "Weekly export", content: "x", files: [{ path: "/etc/x", content: "y" }] })).toMatch(/^ERROR Not saved: "\/etc\/x" is not a path inside the skill's folder/);
		expect(await run("list_abilities", {})).toContain("- Export (yours, you may change it; 1 file): Weekly export");
		expect(await run("read_skill", { name: "export" })).toContain("Files in Export (1):\n- references/columns.md (3 B)");
		expect(await run("read_skill", { name: "Export", file: "references/columns.md" })).toBe("a,b");
		expect((await skillsOf(client)).find((skill) => skill.name === "Export")?.files).toEqual([{ path: "references/columns.md", size: 3 }]);
		const other = (await (await client.post("/api/bots", { name: "Other" })).json()) as { id: string };
		await client.post("/api/skills", { name: "Someone else's", description: "x", content: "secret steps", botId: other.id });
		expect(await run("read_skill", { name: "Someone else's" })).toMatch(/^ERROR No skill named/);
	}, 60_000);

	it("connecting a plugin brings its commands and skills as skills and its agents as helper presets; disconnecting takes them away", async () => {
		const { client } = await accountWithBot(front, "Plugger");
		const parts = partsOf("plugins/pr-tools", PATHS);
		const entry = { id: "pr-tools", name: "Pr Tools", maker: "pr-tools", category: "developer", icon: "", description: "Pull request helpers", auth: "none", skills: parts.map((part) => ({ name: part.name, description: "" })), permissions: { reads: "auto", writes: "approval", tools: {} } };
		await harness.database.query(
			"INSERT INTO plugin_catalog (id, marketplace, entry, servers, skills, inert, indexed_at) VALUES ('pr-tools', 'claude-plugins-official', $1, '[]', $2, '[]', $3) ON CONFLICT (id) DO NOTHING",
			[JSON.stringify(entry), JSON.stringify([...parts, { kind: "command", name: "escape", path: "../../etc/passwd" }]), Date.now()],
		);
		const appSkills = async () => (await skillsOf(client, { scope: "app" })).filter((skill) => skill.appId === "pr-tools");
		const presets = async () => ((await (await client.get("/api/helper-presets")).json()) as { presets: unknown[] }).presets;
		const connected = (await (await client.post("/api/connections/pr-tools", { skills: true })).json()) as { entry: { connection?: { status: string } } };
		expect(connected.entry.connection?.status).toBe("connected");
		expect((await appSkills()).map((skill) => [skill.name, skill.description, skill.content])).toEqual([
			["changelog", "Write a changelog entry", "1. Read the commits.\n2. Write one line each."],
			["review", "Review the open pull request", "Read the diff, then list risks. $ARGUMENTS"],
		]);
		expect(await presets()).toEqual([{ name: "test-writer", description: "Writes the missing tests", appId: "pr-tools" }]);
		expect(read).not.toContain("../../etc/passwd");
		const changelog = (await appSkills()).find((skill) => skill.name === "changelog")!;
		expect(changelog.files).toEqual([{ path: "run.sh", size: 28 }]);
		await client.post("/api/connections/pr-tools", { skills: true });
		expect(await appSkills()).toHaveLength(2);
		expect((await appSkills()).find((skill) => skill.name === "changelog")?.files).toHaveLength(1);
		expect(await presets()).toHaveLength(1);
		await client.delete("/api/connections/pr-tools");
		expect(await appSkills()).toEqual([]);
		expect(await presets()).toEqual([]);
	}, 60_000);
});
