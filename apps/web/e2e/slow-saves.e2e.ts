import { defaultSeed } from "@heygofer/protocol";
import type { Locator, Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { expect, REAL, test } from "./fixtures.ts";

const GAVE_UP = "The server did not answer, so this may not be saved. Try again.";

const menu = async (page: Page, item: string) => {
	await page.locator(".kb-sidebar").getByRole("button", { name: "Reviewer actions", exact: true }).click();
	await page.getByRole("menuitem", { name: item }).click();
};

const skillFolder = (folder: string, names: string[]) => {
	for (const name of names) {
		mkdirSync(`${folder}/${name}`, { recursive: true });
		writeFileSync(`${folder}/${name}/SKILL.md`, `---\nname: ${name}-skill\ndescription: The ${name} one\n---\n\nDo it.\n`);
	}
	return folder;
};

const upload = async (page: Page, folder: string) => {
	await page.getByRole("button", { name: "Upload" }).click();
	const form = page.getByRole("dialog", { name: "Upload skills" });
	await form.getByLabel("Choose a folder").setInputFiles(folder);
	return form;
};

const editMain = (page: Page, edits: [string, string][]) =>
	page.route("**/src/main.tsx*", async (route) => {
		let script = await (await route.fetch()).text();
		for (const [from, to] of edits) {
			expect(script).toContain(from);
			script = script.replaceAll(from, to);
		}
		await route.fulfill({ body: script, contentType: "text/javascript" });
	});

type Form = {
	what: string;
	path: string;
	route: string;
	seconds?: number;
	open: (page: Page) => Promise<Locator>;
	send: string;
	kept: (page: Page) => Locator;
};

const FORMS: Form[] = [
	{
		what: "an API key",
		path: "/settings/api",
		route: "createApiKey",
		open: async (page) => {
			await page.getByRole("button", { name: "Make a key" }).click();
			const form = page.getByRole("dialog", { name: "Make an API key" });
			await form.getByLabel("Key name").fill("Nightly report");
			return form;
		},
		send: "Make key",
		kept: (page) => page.getByText("Nightly report", { exact: true }),
	},
	{
		what: "a local model server",
		path: "/settings/providers",
		route: "saveLocalServer",
		open: async (page) => {
			await page.getByRole("button", { name: "Add a server" }).click();
			const form = page.getByRole("dialog", { name: "Add a local model server" });
			await form.getByLabel("Server address").fill("http://localhost:11434");
			await form.getByLabel("Server name").fill("Desk Ollama");
			return form;
		},
		send: "Add server",
		kept: (page) => page.getByText("Desk Ollama", { exact: true }),
	},
	{
		what: "a new bot",
		path: "/new",
		route: "createBot",
		open: async (page) => {
			const form = page.getByRole("dialog", { name: "Create new bot" });
			await form.getByLabel("Bot name").fill("Ledger");
			return form;
		},
		send: "Create bot",
		kept: (page) => page.locator(".kb-sidebar").getByText("Ledger", { exact: true }),
	},
	{
		what: "a bot's new name",
		path: "/bots/analyst",
		route: "updateBot",
		open: async (page) => {
			await menu(page, "Rename");
			const form = page.getByRole("dialog", { name: "Rename Reviewer" });
			await form.getByLabel("Name").fill("Proofreader");
			return form;
		},
		send: "Rename",
		kept: (page) => page.locator(".kb-sidebar").getByText("Proofreader", { exact: true }),
	},
	{
		what: "skills from GitHub",
		path: "/skills",
		route: "addGitHubSkills",
		seconds: 120,
		open: async (page) => {
			await page.getByRole("button", { name: "From GitHub" }).click();
			const form = page.getByRole("dialog", { name: "Add skills from GitHub" });
			await form.getByLabel("Repository URL").fill("https://github.com/example/skills");
			await form.getByRole("button", { name: "Preview" }).click();
			await expect(form.getByRole("checkbox").first()).toBeChecked();
			return form;
		},
		send: "Add",
		kept: (page) => page.getByText("release-notes", { exact: true }),
	},
];

test.describe("a form the server is slow to answer", () => {
	test.skip(REAL, "the fake backend answers late");

	for (const { what, path, route, seconds = 30, open, send, kept } of FORMS)
		test(`stays until it knows, then says so and can be left: ${what}`, async ({ page }) => {
			await page.clock.install();
			await page.goto(`${path}?slow=${route}:${(seconds + 10) * 1_000}`);
			const form = await open(page);
			await form.getByRole("button", { name: new RegExp(`^${send}`) }).click();
			const cancel = form.getByRole("button", { name: "Cancel" });
			await expect(cancel).toBeDisabled();
			await page.keyboard.press("Escape");
			await page.clock.runFor((seconds - 2) * 1_000);
			await expect(cancel).toBeDisabled();
			await page.clock.runFor(3_000);
			await expect(form.getByText(GAVE_UP)).toBeVisible();
			await cancel.click();
			await expect(form).toHaveCount(0);
			await expect(kept(page)).toHaveCount(0);
			await page.clock.runFor(12_000);
			await expect(kept(page).first()).toBeVisible();
		});

	test("a provider's key stays typed until the provider has answered", async ({ page }) => {
		const seed = defaultSeed();
		seed.providers.push({ provider: "example", name: "Example", kind: "api_key", status: "available" });
		await page.route("**/__seed/key.json", (route) => route.fulfill({ json: seed }));
		await page.clock.install();
		await page.goto("/settings/providers?seed=key&slow=connectProvider:40000");
		const add = page.getByRole("button", { name: "Add key" });
		await add.click();
		const panel = page.locator("form.kb-prov__panel");
		const key = panel.getByLabel(/API key$/);
		await key.press("Escape");
		await expect(panel).toHaveCount(0);
		await add.click();
		await key.fill("sk-test");
		await panel.getByRole("button", { name: "Save key" }).click();
		await expect(panel.getByRole("button", { name: "Cancel" })).toBeDisabled();
		await key.press("Escape");
		await expect(key).toHaveValue("sk-test");
		await page.clock.runFor(31_000);
		await expect(page.locator("[data-sileo-toast]").first()).toContainText(GAVE_UP);
		await expect(key).toHaveValue("sk-test");
		await expect(panel.getByRole("button", { name: "Cancel" })).toBeEnabled();
		await page.clock.runFor(10_000);
		await expect(panel).toHaveCount(0);
		await expect(page.locator('[data-provider="example"]')).toContainText("Connected");
	});

	test("an upload of several skills stops at the one without an answer, and keeps what was not sent", async ({ page }, info) => {
		const folder = skillFolder(info.outputPath("skills"), ["first", "second", "third"]);
		await page.clock.install();
		await page.goto("/skills?slow=createSkill:130000");
		const form = await upload(page, folder);
		await form.getByRole("button", { name: "Add 3 skills" }).click();
		await page.keyboard.press("Escape");
		await page.clock.runFor(121_000);
		await expect(form.getByRole("alert")).toHaveText(`first-skill: ${GAVE_UP} 2 skills were not sent.`);
		await expect(form.getByRole("button", { name: "Add 3 skills" })).toBeEnabled();
		await page.clock.runFor(10_000);
		await expect(form.getByRole("button", { name: "Add 2 skills" })).toBeEnabled();
		await expect(form.getByRole("alert")).toHaveText("2 skills were not sent.");
		await expect(form.getByRole("status")).toHaveText("Added after all: first-skill.");
		await form.getByRole("button", { name: "Cancel" }).click();
		await expect(form).toHaveCount(0);
	});

	test("an upload of several skills can be stopped after the one being sent", async ({ page }, info) => {
		const folder = skillFolder(info.outputPath("skills"), ["first", "second"]);
		await page.clock.install();
		await page.goto("/skills?slow=createSkill:20000");
		const form = await upload(page, folder);
		await form.getByRole("button", { name: "Add 2 skills" }).click();
		await form.getByRole("button", { name: "Stop" }).click();
		await expect(form.getByRole("button", { name: "Stopping after this one…" })).toBeDisabled();
		await expect(form.getByRole("checkbox").first()).toBeDisabled();
		await page.clock.runFor(21_000);
		await expect(form.getByRole("alert")).toHaveText("1 skill was not sent.");
		await form.getByRole("button", { name: "Cancel" }).click();
		await expect(page.getByText("first-skill", { exact: true })).toHaveCount(1);
		await expect(page.getByText("second-skill", { exact: true })).toHaveCount(0);
	});

	test("one skill that is added late is no longer called unsaved, and the upload can be closed", async ({ page }, info) => {
		await page.clock.install();
		await page.goto("/skills?slow=createSkill:130000");
		const form = await upload(page, skillFolder(info.outputPath("skills"), ["first"]));
		await form.getByRole("button", { name: "Add 1 skill" }).click();
		await page.clock.runFor(121_000);
		await expect(form.getByRole("alert")).toHaveText(`first-skill: ${GAVE_UP}`);
		await page.clock.runFor(10_000);
		await expect(form.getByRole("status")).toHaveText("Added after all: first-skill.");
		await expect(form.getByRole("alert")).toHaveCount(0);
		await form.getByRole("button", { name: "Close", exact: true }).click();
		await expect(form).toHaveCount(0);
	});

	test("a skill whose first sending has no answer yet is not sent a second time", async ({ page }, info) => {
		await page.clock.install();
		await page.goto("/skills?slow=createSkill:130000");
		const form = await upload(page, skillFolder(info.outputPath("skills"), ["first"]));
		const add = form.getByRole("button", { name: "Add 1 skill" });
		await add.click();
		await page.clock.runFor(121_000);
		await add.click();
		await expect(form.getByRole("alert")).toHaveText("first-skill: still being sent. Wait a moment.");
		await page.clock.runFor(10_000);
		await expect(form.getByRole("status")).toHaveText("Added after all: first-skill.");
		await page.clock.runFor(130_000);
		await form.getByRole("button", { name: "Close", exact: true }).click();
		await expect(page.getByText("first-skill", { exact: true })).toHaveCount(1);
	});

	test("a skill that is added late stays chosen in no other upload", async ({ page }, info) => {
		await page.clock.install();
		await page.goto("/skills?slow=createSkill:130000");
		const form = await upload(page, skillFolder(info.outputPath("skills"), ["first"]));
		await form.getByRole("button", { name: "Add 1 skill" }).click();
		await page.clock.runFor(121_000);
		await form.getByRole("button", { name: "Choose another" }).click();
		await form.getByLabel("Choose a folder").setInputFiles(skillFolder(info.outputPath("others"), ["third", "fourth"]));
		await expect(form.getByRole("button", { name: "Add 2 skills" })).toBeEnabled();
		await page.clock.runFor(10_000);
		await expect(page.getByText("first-skill", { exact: true })).toHaveCount(1);
		await expect(form.getByRole("button", { name: "Add 2 skills" })).toBeEnabled();
		await expect(form.getByRole("status")).toHaveText("Added after all: first-skill.");
	});

	test("a skill that is added late is not left chosen when its folder was picked again", async ({ page }, info) => {
		const folder = skillFolder(info.outputPath("skills"), ["first"]);
		await page.clock.install();
		await page.goto("/skills?slow=createSkill:130000");
		const form = await upload(page, folder);
		await form.getByRole("button", { name: "Add 1 skill" }).click();
		await page.clock.runFor(121_000);
		await form.getByRole("button", { name: "Choose another" }).click();
		await form.getByLabel("Choose a folder").setInputFiles(folder);
		await expect(form.getByRole("checkbox").first()).toBeChecked();
		await page.clock.runFor(10_000);
		await expect(form.getByRole("status")).toHaveText("Added after all: first-skill.");
		await expect(form.getByRole("checkbox").first()).not.toBeChecked();
	});

	test("a skill that is added late while the others are sent is not left to send again", async ({ page }, info) => {
		await page.clock.install();
		await page.goto("/skills?slow=createSkill:130000");
		const form = await upload(page, skillFolder(info.outputPath("skills"), ["first", "second"]));
		await form.getByRole("button", { name: "Add 2 skills" }).click();
		await page.clock.runFor(121_000);
		const first = form.getByRole("checkbox").first();
		await first.click();
		await first.click();
		await form.getByRole("button", { name: "Add 2 skills" }).click();
		await page.clock.runFor(121_000);
		await expect(form.getByRole("alert")).toHaveText(`second-skill: ${GAVE_UP}`);
		await expect(form.getByRole("button", { name: "Add 1 skill", exact: true })).toBeEnabled();
	});

	test("a key that is made late leaves the form for another key as it is", async ({ page }) => {
		await page.clock.install();
		await page.goto("/settings/api?slow=createApiKey:40000");
		const make = page.getByRole("button", { name: "Make a key" });
		const form = page.getByRole("dialog", { name: "Make an API key" });
		const shown = page.getByRole("dialog", { name: "Nightly report is ready" });
		await make.click();
		await form.getByLabel("Key name").fill("Nightly report");
		await form.getByRole("button", { name: "Make key" }).click();
		await page.clock.runFor(31_000);
		await form.getByRole("button", { name: "Cancel" }).click();
		await make.click();
		await form.getByLabel("Key name").fill("Weekly report");
		await page.clock.runFor(10_000);
		await shown.getByRole("button", { name: "Done" }).click();
		await expect(shown).toHaveCount(0);
		await expect(form.getByLabel("Key name")).toHaveValue("Weekly report");
	});

	test("a key that is made late closes the form that asked for it", async ({ page }) => {
		await page.clock.install();
		await page.goto("/settings/api?slow=createApiKey:40000");
		await page.getByRole("button", { name: "Make a key" }).click();
		const form = page.getByRole("dialog", { name: "Make an API key" });
		await form.getByLabel("Key name").fill("Nightly report");
		await form.getByRole("button", { name: "Make key" }).click();
		await page.clock.runFor(41_000);
		await page.getByRole("dialog", { name: "Nightly report is ready" }).getByRole("button", { name: "Done" }).click();
		await expect(form).toHaveCount(0);
		await expect(page.getByText("Nightly report", { exact: true })).toBeVisible();
	});

	test("a key that is made after Settings was closed is still shown", async ({ page }) => {
		await page.clock.install();
		await page.goto("/settings/api?slow=createApiKey:40000");
		await page.getByRole("button", { name: "Make a key" }).click();
		const form = page.getByRole("dialog", { name: "Make an API key" });
		await form.getByLabel("Key name").fill("Nightly report");
		await form.getByRole("button", { name: "Make key" }).click();
		await page.clock.runFor(31_000);
		await form.getByRole("button", { name: "Cancel" }).click();
		await page.keyboard.press("Escape");
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await page.clock.runFor(10_000);
		const shown = page.getByRole("dialog", { name: "Nightly report is ready" });
		const key = shown.getByLabel("API key", { exact: true });
		await expect(key).toContainText("kcb_");
		await page.keyboard.press("Escape");
		const ask = page.getByRole("dialog", { name: "Close without the key?" });
		await ask.getByRole("button", { name: "Back to the key" }).click();
		await expect(ask).toHaveCount(0);
		await expect(key).toContainText("kcb_");
		await shown.getByRole("button", { name: "Close dialog" }).click();
		await ask.getByRole("button", { name: "Close", exact: true }).click();
		await expect(page.getByRole("dialog")).toHaveCount(0);
	});

	test("a login the server is slow to take can be sent again, and says so", async ({ page }) => {
		await page.clock.install();
		await page.goto("/bots/reviewer?slow=answerSecretRequest:40000");
		const message = page.getByRole("textbox", { name: "Message" });
		await message.fill("Ask me for the login");
		await message.press("Enter");
		await page.clock.runFor(5_000);
		const form = page.locator("form.kb-secret-form");
		await form.getByLabel("Username or email").fill("ada");
		await form.locator("input[type=password]").fill("hunter2");
		await form.getByRole("button", { name: "Sign in", exact: true }).click();
		await expect(form.getByRole("button", { name: "Sending…" })).toBeDisabled();
		await page.clock.runFor(31_000);
		await expect(page.locator("[data-sileo-toast]").first()).toContainText(GAVE_UP);
		await expect(form.getByRole("button", { name: "Sign in", exact: true })).toBeEnabled();
		await expect(form.locator("input[type=password]")).toHaveValue("hunter2");
		await page.clock.runFor(10_000);
		await expect(form).toHaveCount(0);
	});

	test("a handle that is saved late goes on to the app", async ({ page }) => {
		const seed = defaultSeed();
		seed.account.handle = "";
		await page.route("**/__seed/new-account.json", (route) => route.fulfill({ json: seed }));
		await editMain(page, [['import.meta.env.VITE_FAKE === "1" ? ', "false ? "]]);
		await page.clock.install();
		await page.goto("/?seed=new-account&slow=claimHandle:40000&next=%2Fsettings%2Fusage");
		await page.getByLabel("Handle").fill("ada");
		await page.getByRole("button", { name: "Continue" }).click();
		await page.clock.runFor(31_000);
		await expect(page.getByRole("alert")).toHaveText(GAVE_UP);
		await expect(page.getByRole("button", { name: "Continue" })).toBeEnabled();
		await page.clock.runFor(10_000);
		await expect(page).toHaveURL(/\/settings\/usage$/);
		await page.unrouteAll({ behavior: "ignoreErrors" });
	});

	test("another handle than the one already saved is not called taken: the own one is offered", async ({ page }) => {
		const seed = defaultSeed();
		seed.account.handle = "ada";
		await page.route("**/__seed/has-handle.json", (route) => route.fulfill({ json: seed }));
		await editMain(page, [['import.meta.env.VITE_FAKE === "1" ? ', "false ? "], ["!signedIn.handle", "true"]]);
		await page.goto("/?seed=has-handle&next=%2Fsettings%2Fusage");
		await page.getByLabel("Handle").fill("ada2");
		await page.getByRole("button", { name: "Continue" }).click();
		await expect(page.getByRole("alert")).toHaveText("Your handle is already ada. Press Continue to use it.");
		await expect(page.getByLabel("Handle")).toHaveValue("ada");
		await page.getByRole("button", { name: "Continue" }).click();
		await expect(page).toHaveURL(/\/settings\/usage$/);
		await page.unrouteAll({ behavior: "ignoreErrors" });
	});

	test("the keys that change the bot do not lead away from a routine being written", async ({ page }) => {
		await page.goto("/bots/reviewer/routines/new");
		const prompt = page.getByRole("dialog", { name: "New routine" }).getByRole("textbox").last();
		await prompt.fill("Read the news");
		await page.keyboard.press("Alt+ArrowDown");
		await page.waitForTimeout(300);
		await expect(prompt).toHaveValue("Read the news");
		await expect(page).toHaveURL(/\/bots\/reviewer\/routines\/new$/);
	});

	test("an API key that is made late is still shown, the one time it can be", async ({ page }) => {
		await page.clock.install();
		await page.goto("/settings/api?slow=createApiKey:40000");
		await page.getByRole("button", { name: "Make a key" }).click();
		const form = page.getByRole("dialog", { name: "Make an API key" });
		await form.getByLabel("Key name").fill("Nightly report");
		await form.getByRole("button", { name: "Make key" }).click();
		await page.clock.runFor(31_000);
		await form.getByRole("button", { name: "Cancel" }).click();
		await page.clock.runFor(10_000);
		await expect(page.getByRole("dialog", { name: "Nightly report is ready" })).toContainText("Copy the key now");
	});

	test("a new section for a pinned bot, saved again after a late answer, stays one section", async ({ page }) => {
		const sections = async () => {
			await page.locator(".kb-sidebar").getByRole("button", { name: "Reviewer actions", exact: true }).click();
			await page.getByRole("menuitem", { name: "Move to section" }).click();
		};
		await page.clock.install();
		await page.goto("/bots/designer?slow=setSections:40000");
		await sections();
		await page.getByRole("menuitem", { name: "New section…" }).click();
		const form = page.getByRole("dialog", { name: "New section" });
		await form.getByLabel("Section name").fill("Night shift");
		const send = form.getByRole("button", { name: "Move Reviewer there" });
		await send.click();
		await page.clock.runFor(31_000);
		await expect(form.getByText(GAVE_UP)).toBeVisible();
		await page.clock.runFor(12_000);
		await send.click();
		await page.clock.runFor(31_000);
		await expect(form.getByText(GAVE_UP)).toBeVisible();
		await page.clock.runFor(12_000);
		await form.getByRole("button", { name: "Cancel" }).click();
		await sections();
		await expect(page.getByRole("menuitem", { name: "Night shift", exact: true })).toHaveCount(1);
	});

	test("nothing leads away from a new bot while it is made", async ({ page }) => {
		await page.clock.install();
		await page.goto("/new?slow=createBot:20000");
		const form = page.getByRole("dialog", { name: "Create new bot" });
		await form.getByLabel("Bot name").fill("Ledger");
		await form.getByRole("button", { name: "Create bot" }).click();
		await expect(form.getByRole("tab", { name: "Templates" })).toBeDisabled();
		await page.keyboard.press("Alt+ArrowDown");
		await expect(form).toBeVisible();
	});

	test("an upload tried again sends only the skills that were refused", async ({ page }, info) => {
		const folder = skillFolder(info.outputPath("skills"), ["first", "second"]);
		await page.goto("/skills?refuse=createSkill:403:1");
		const form = await upload(page, folder);
		await form.getByRole("button", { name: "Add 2 skills" }).click();
		await expect(form.getByRole("alert")).toContainText("first-skill: Refused for this test.");
		await form.getByRole("button", { name: "Add 1 skill", exact: true }).click();
		await expect(form).toHaveCount(0);
		await expect(page.getByText("first-skill", { exact: true })).toHaveCount(1);
		await expect(page.getByText("second-skill", { exact: true })).toHaveCount(1);
	});

	test("the saved steps are asked for again when the bot starts to work just after they were opened, and once for the next bot", async ({ page }) => {
		await page.addInitScript(() => {
			const answer = Response.json.bind(Response);
			Response.json = (body, init) => {
				if (body && typeof body === "object" && "savedSteps" in body) console.info("steps asked");
				return answer(body, init);
			};
		});
		let asked = 0;
		page.on("console", (message) => message.text() === "steps asked" && asked++);
		const seed = defaultSeed();
		seed.threads["bot:reviewer"]!.entries.push({ kind: "event", id: "event-steps-1", text: "Saved the steps", createdAt: 1 });
		await page.route("**/__seed/steps.json", (route) => route.fulfill({ json: seed }));
		await page.clock.install();
		await page.goto("/bots/reviewer/computer?seed=steps&slow=listSavedSteps:800");
		const message = page.getByRole("textbox", { name: "Message" });
		await message.fill("Hello");
		await page.clock.pauseAt(Date.now() + 10_000);
		await page.getByRole("button", { name: "Saved steps" }).click();
		const dock = page.getByRole("region", { name: "Saved steps" });
		await expect(dock).toBeVisible();
		await message.press("Enter");
		await page.clock.runFor(8_000);
		await page.clock.resume();
		await page.waitForTimeout(1_000);
		expect(asked).toBe(3);
		asked = 0;
		await page.evaluate(() => {
			history.pushState(null, "", "/bots/analyst/computer");
			dispatchEvent(new PopStateEvent("popstate"));
		});
		await expect(dock).toBeVisible();
		await page.waitForTimeout(1_500);
		expect(asked).toBe(1);
	});
});
