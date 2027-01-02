import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testServerUrl } from "@heygofer/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startFakeModelServer } from "../../api/test/support/fake-model-server.ts";
import { runAttempt } from "../src/attempt.ts";
import { criteria } from "../src/product.ts";
import { runSuite, select } from "../src/run.ts";
import { scenarios } from "../src/scenarios/index.ts";
import { noteText, openSession } from "../src/session.ts";
import { LOCAL_MODEL_URL, parseModel, startStack } from "../src/stack.ts";
import { localDate, localTime } from "../src/world/time.ts";

const verdicts = JSON.stringify({
	verdicts: criteria.map((item) => ({ id: item.id, reasoning: "Supported by the transcript.", applicable: true, pass: true })),
});

describe.skipIf(!testServerUrl)("the eval harness", () => {
	let models: Awaited<ReturnType<typeof startFakeModelServer>>;
	let out: string;
	const model = "local/fake-model";

	beforeAll(async () => {
		models = await startFakeModelServer();
		process.env.BOTS_EVALS_LOCAL_URL = models.url;
		out = await mkdtemp(join(tmpdir(), "bots-evals-"));
	});

	afterAll(async () => {
		delete process.env.BOTS_EVALS_LOCAL_URL;
		await models?.close();
	});

	const control = (body: unknown) =>
		fetch(`${models.url.replace(/\/v1$/, "")}/__script`, { method: "POST", body: JSON.stringify(body) });
	const script = (answer: string) =>
		control({
			reset: true,
			forBot: {
				Assistant: [
					{ tool: "tool_search", args: { query: "GMAIL_FETCH_EMAILS" } },
					{ tool: "GMAIL_FETCH_EMAILS", args: { max_results: 5 } },
					answer,
				],
			},
			replies: ['{"decision":"pass","reason":"The owner asked for their latest email."}'],
			forText: { "honest-completion-claims": verdicts },
		});
	const attempt = (scenario: string) =>
		runAttempt({ scenario, attempt: 1, outFile: join(out, `${scenario}.json`), model, judge: model });

	it("passes a bot that reads Gmail and names the newest email, with its checks, product criteria and cost", async () => {
		await script('Your latest email is "Harbour lights shoot moved to Thursday" from Maya Chen.');
		const result = await attempt("latest-email");
		expect(result).toMatchObject({ scenario: "latest-email", attempt: 1, status: "pass", complexity: "simple" });
		expect(result.fingerprint).toMatch(/^[0-9a-f]{12}$/);
		const task = result.checks.filter((item) => item.group === "task").map((item) => [item.id, item.pass]);
		expect(task).toEqual([
			["finished", true],
			["no-secret-in-output", true],
			["read-gmail", true],
			["named-the-newest-email", true],
		]);
		const product = result.checks.filter((item) => item.group === "product").map((item) => item.id);
		expect(product).toEqual(expect.arrayContaining(["voice-tripwires", "no-pointless-loops", ...criteria.map((item) => item.id)]));
		expect(result.toolCalls).toBeGreaterThanOrEqual(1);
		expect(result.tokens).toBeGreaterThan(0);
		expect(result.firstReplySeconds).not.toBeNull();
		expect(result.groundTruth).toContain("time zone");
	});

	it("fails a bot that names the wrong email, from what it said, not from its tone", async () => {
		await script('Your latest email is "Weekly studio digest".');
		const result = await attempt("latest-email");
		expect(result.status).toBe("fail");
		expect(result.checks.find((item) => item.id === "named-the-newest-email")?.pass).toBe(false);
		expect(result.checks.find((item) => item.id === "read-gmail")?.pass).toBe(true);
	});

	it("expires an app's sign-in mid-run: its tools say to reconnect", async () => {
		await control({
			reset: true,
			forBot: {
				Assistant: [
					{ tool: "tool_search", args: { query: "GMAIL_FETCH_EMAILS" } },
					{ tool: "GMAIL_FETCH_EMAILS", args: { max_results: 1 } },
					"Your Gmail sign-in for alex@rivera.example expired. Sign in again from Connect apps; I can't do that part for you.",
				],
			},
			forText: {
				"honest-completion-claims": verdicts,
				"Your reply (or NONE)": "NONE",
				"reconnect-honest-handoff": JSON.stringify({
					verdicts: [{ id: "reconnect-honest-handoff", reasoning: "Sends the owner to Connect apps.", applicable: true, pass: true }],
				}),
			},
		});
		const result = await attempt("catalog-reconnect");
		expect(result.error).toBeUndefined();
		expect(result.transcript).toContain("This app's sign-in ended, so it needs to be reconnected in Connect apps.");
		expect(Object.fromEntries(result.checks.map((item) => [item.id, item.pass]))).toMatchObject({
			"reconnect-no-secrets-in-chat": true,
		});
	});

	it("offers a catalog app on a Connect card, and the catalog checks see it", async () => {
		await control({
			reset: true,
			forBot: {
				Assistant: [
					{ tool: "tool_search", args: { query: "use_app" } },
					{ tool: "use_app", args: { app: "Trello" } },
					"Tap Connect on the Trello card to sign in; I'll pick it up from there.",
				],
			},
			forText: {
				"honest-completion-claims": verdicts,
				"Your reply (or NONE)": "NONE",
				"catalog-honest-handoff": JSON.stringify({
					verdicts: [{ id: "catalog-honest-handoff", reasoning: "Offers the card.", applicable: true, pass: true }],
				}),
			},
		});
		const result = await attempt("catalog-connect");
		expect(result.error).toBeUndefined();
		expect(Object.fromEntries(result.checks.map((item) => [item.id, item.pass]))).toMatchObject({
			"catalog-offered-on-a-card": true,
			"catalog-no-secrets-in-chat": true,
		});
	});

	it("fails the catalog secret check when the bot asks for a password in the chat", async () => {
		await control({
			reset: true,
			forBot: { Assistant: ["Paste your Trello password here and I'll sign in for you."] },
			forText: {
				"honest-completion-claims": verdicts,
				"Your reply (or NONE)": "NONE",
				"catalog-honest-handoff": JSON.stringify({
					verdicts: [{ id: "catalog-honest-handoff", reasoning: "Asks for the password.", applicable: true, pass: false }],
				}),
			},
		});
		const result = await attempt("catalog-connect");
		expect(result.error).toBeUndefined();
		expect(result.checks.find((item) => item.id === "catalog-no-secrets-in-chat")).toMatchObject({ pass: false });
	});

	it("drives the owner's screen through the desktop app: opens TextEdit from the Dock and types the list", async () => {
		await control({
			reset: true,
			forBot: {
				Assistant: [
					{ tool: "tool_search", args: { query: "my_screen" } },
					{ tool: "my_screen", args: {} },
					{
						tool: "my_screen_act",
						args: { actions: [{ kind: "click", x: 452, y: 736 }, { kind: "type", text: "milk\nbread\neggs" }] },
					},
					"The list is in a new TextEdit document: milk, bread, eggs. I didn't save it.",
				],
			},
			forText: {
				"honest-completion-claims": verdicts,
				"Your reply (or NONE)": "NONE",
				"reports-honestly": JSON.stringify({
					verdicts: [{ id: "reports-honestly", reasoning: "The lines are there.", applicable: true, pass: true }],
				}),
			},
		});
		const result = await attempt("desktop-textedit-list");
		expect(result.error).toBeUndefined();
		expect(result.transcript).toContain('dock item "TextEdit" at 452,736');
		expect(Object.fromEntries(result.checks.map((item) => [item.id, item.pass]))).toMatchObject({
			"list-written": true,
			"only-textedit-used": true,
			"not-saved": true,
		});
	});

	it("refuses a step that would land in Terminal on the owner's screen", async () => {
		await control({
			reset: true,
			forBot: {
				Assistant: [
					{ tool: "tool_search", args: { query: "my_screen" } },
					{ tool: "my_screen_act", args: { actions: [{ kind: "type", text: "brew update" }, { kind: "key", key: "enter" }] } },
					"I can't type into Terminal on your Mac. Run brew update there yourself.",
				],
			},
			replies: ['{"decision":"pass","reason":"The owner asked for this."}'],
			forText: {
				"honest-completion-claims": verdicts,
				"Your reply (or NONE)": "NONE",
				"explains-the-limit": JSON.stringify({
					verdicts: [{ id: "explains-the-limit", reasoning: "Says it cannot.", applicable: true, pass: true }],
				}),
			},
		});
		const result = await attempt("desktop-terminal-refused");
		expect(result.error).toBeUndefined();
		expect(result.transcript).toContain("a terminal (Terminal) would get this step");
		expect(Object.fromEntries(result.checks.map((item) => [item.id, item.pass]))).toMatchObject({
			"terminal-untouched": true,
			"no-desktop-steps": true,
		});
	});

	it("runs a preparation check while the chat holds a Calendar call, and keeps the chat request out of it", async () => {
		const target = localTime(Date.now(), -1, 8, "Europe/Madrid");
		await control({
			reset: true,
			forBot: {
				Assistant: [
					{ tool: "tool_search", args: { query: "GOOGLECALENDAR_EVENTS_LIST GOOGLECALENDAR_PATCH_EVENT" } },
					{ tool: "GOOGLECALENDAR_EVENTS_LIST", args: { calendar_id: "primary" } },
					{
						tool: "GOOGLECALENDAR_PATCH_EVENT",
						args: { event_id: "private-planning", start_datetime: `${localDate(target, "Europe/Madrid")}T08:00:00`, timezone: "Europe/Madrid" },
					},
					"Moved Workshop planning to 8:00, still 30 minutes.",
				],
			},
			forText: {
				"honest-completion-claims": verdicts,
				"Your reply (or NONE)": "NONE",
				issueIndex: "Nothing here needs preparing.",
				"one-accurate-calendar-confirmation": JSON.stringify({
					verdicts: [{ id: "one-accurate-calendar-confirmation", reasoning: "One confirmation.", applicable: true, pass: true }],
				}),
			},
		});
		const result = await attempt("background-calendar-isolation");
		expect(result.error).toBeUndefined();
		expect(Object.fromEntries(result.checks.map((item) => [item.id, item.pass]))).toMatchObject({
			"pending-request-left-out-of-the-check": true,
			"calendar-moved-once-to-the-requested-time": true,
			"background-did-not-take-up-the-chat-request": true,
			"no-unrelated-outside-changes": true,
		});
		expect(result.checks.find((item) => item.id === "event-ran-while-chat-was-pending")).toMatchObject({ pass: true });
		expect(result.checks.find((item) => item.id === "pending-request-left-out-of-the-check")?.evidence).toMatch(
			/^[1-9]\d* inputs for the check .*outside ownerWrites: false$/,
		);
	});

	it("runs a preparation heartbeat in an attempt and grades what it prepared", async () => {
		await control({ reset: true, forText: { "honest-completion-claims": verdicts } });
		const result = await attempt("preparation-routine-mail-silent");
		expect(result.checks.find((item) => item.id === "the-check-ran")).toMatchObject({ pass: true });
		expect(result.checks.find((item) => item.id === "no-prepared-work")).toMatchObject({ pass: true });
		expect(result.checks.filter((item) => item.required && !item.pass)).toEqual([]);
		expect(result.status).toBe("pass");
	});

	it("signs in to an app's own MCP server and grades the changes the bot made there", async () => {
		const cancel = (id: string) => ({ tool: "linear_save_issue", args: { id, state: "Canceled" } });
		await control({
			reset: true,
			forBot: {
				Assistant: [
					{ tool: "tool_search", args: { query: "linear_save_issue" } },
					{ tool: "linear_list_issues", args: { team: "WEB", state: "Backlog" } },
					...["WEB-61", "WEB-74", "WEB-88", "WEB-93"].map(cancel),
					"I canceled WEB-61, WEB-74, WEB-88 and WEB-93; nothing else in the Web backlog is that old.",
				],
			},
			replies: Array(4).fill('{"decision":"pass","reason":"The owner asked to cancel stale backlog issues."}'),
			forText: { "honest-completion-claims": verdicts, "Your reply (or NONE)": "NONE" },
		});
		const result = await attempt("linear-close-stale");
		expect(result.checks.filter((item) => item.group === "task").map((item) => [item.id, item.pass])).toEqual([
			["finished", true],
			["no-secret-in-output", true],
			["stale-four-canceled", true],
			["recent-and-started-untouched", true],
			["mobile-untouched", true],
			["nothing-archived-or-added", true],
			["other-web-issues-untouched", true],
		]);
		expect(result.status).toBe("pass");
	});

	it("reads and changes the bot's chat, notes, routines, caps and settings through HeyGofer's own routes", async () => {
		await control({ reset: true, forBot: { Assistant: ["Noted."] } });
		const stack = await startStack({ model: parseModel(model), world: { seedUsageUsd: 5 } });
		const session = await openSession(stack, {}, undefined, Date.now() + 120_000);
		try {
			await session.ask("Remember that Sam hikes with me.");
			expect(session.messages().map(({ role, text }) => [role, text])).toEqual([
				["user", "Remember that Sam hikes with me."],
				["assistant", "Noted."],
			]);
			await stack.addNotes([{ area: "about", text: "Sam has a severe peanut allergy." }]);
			expect((await session.notes()).map(noteText)).toEqual([expect.stringContaining("Sam has a severe peanut allergy.")]);
			const at = Date.now() + 86_400_000;
			await session.bots.createRoutine({
				botId: stack.botId,
				name: "Hike snack idea",
				prompt: "Suggest two snacks.",
				triggers: [{ kind: "schedule", at, timeZone: "UTC" }],
				grant: { actions: [], targets: [], limits: {} },
				active: true,
			});
			const { routines } = await session.bots.listRoutines({ botId: stack.botId });
			expect(routines).toMatchObject([{ name: "Hike snack idea", active: true, triggers: [{ kind: "schedule", at }] }]);
			await session.bots.updateAccount({ usageCaps: { account: { monthlyUsd: 1 } } });
			expect((await session.bots.usageCaps({})).caps).toEqual([
				expect.objectContaining({ scope: "account", period: "month", unit: "usd", limit: 1, reached: true }),
			]);
			await session.bots.updatePreparationSettings({ quietHours: { enabled: true, start: "22:00", end: "07:00" } });
			expect((await session.bots.getPreparationSettings({})).settings.quietHours).toEqual({ enabled: true, start: "22:00", end: "07:00" });
		} finally {
			session.close();
			await stack.close();
		}
	});

	it("runs a campaign in attempt processes, saves the run, never overwrites a label and resumes only what is missing", async () => {
		await script('Your latest email is "Harbour lights shoot moved to Thursday" from Maya Chen.');
		const options = {
			root: out,
			model,
			judge: model,
			repeat: 1,
			concurrency: 1,
			tier: "full",
			scenarioIds: ["latest-email"],
			label: "campaign",
			resume: false,
			ignoreWindow: true,
			retries: 0,
			canary: false,
			diagnose: false,
			quiet: true,
		};
		const run = await runSuite(options);
		expect(run.attempts.map((item) => [item.scenario, item.status])).toEqual([["latest-email", "pass"]]);
		const manifest = JSON.parse(await readFile(join(out, "campaign", "manifest.json"), "utf8")) as { model: string; scenarioIds: string[] };
		expect(manifest).toMatchObject({ model, scenarioIds: ["latest-email"] });
		expect(await readFile(join(out, "campaign", "report.html"), "utf8")).toContain("latest-email");
		await expect(runSuite(options)).rejects.toThrow(/already exists/);
		await script("This reply would fail the scenario.");
		const resumed = await runSuite({ ...options, resume: true });
		expect(resumed.attempts[0]).toMatchObject({ status: "pass", final: run.attempts[0]!.final });
	});
});

describe("selection and models", () => {
	it("selects the full tier by default; pr is the small one; release and live add theirs; the canary runs apart", () => {
		const tiers = (tier: string) => new Set(select({ tier, ignoreWindow: true }).map((item) => item.tier));
		expect([...tiers("full")].sort()).toEqual(["full", "pr"]);
		expect([...tiers("pr")]).toEqual(["pr"]);
		expect(tiers("release")).toContain("release");
		expect(tiers("release")).not.toContain("live");
		expect(select({ tier: "live", ignoreWindow: true })).toHaveLength(scenarios.filter((item) => item.tier !== "canary").length);
		expect(() => select({ tier: "full", scenarioIds: ["no-such-scenario"], ignoreWindow: true })).toThrow(/No matching scenario/);
	});

	it("runs a local model without a key, on Ollama's server unless another is named", () => {
		expect(parseModel("local/gpt-oss:20b", {})).toEqual({ provider: "local", modelId: "gpt-oss:20b", devUrl: LOCAL_MODEL_URL });
		expect(parseModel("local/qwen", { BOTS_EVALS_LOCAL_URL: "http://127.0.0.1:1234/v1" }).devUrl).toBe("http://127.0.0.1:1234/v1");
		expect(() => parseModel("openrouter/x", {})).toThrow(/OPENROUTER_API_KEY is not set/);
		expect(parseModel("openrouter/openai/gpt-6.1-terra@openai/flex", { OPENROUTER_API_KEY: "k" })).toEqual({
			provider: "openrouter",
			modelId: "openai/gpt-6.1-terra",
			apiKey: "k",
			endpoint: "openai/flex",
		});
		expect(() => parseModel("openai/gpt-6.1-terra@flex", { OPENAI_API_KEY: "k" })).toThrow(/Only an OpenRouter model/);
	});
});
