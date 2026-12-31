import { defaultSeed } from "@heygofer/protocol";
import type { Page } from "@playwright/test";
import { expect, REAL, test } from "./fixtures.ts";

const LOST = { status: 503, error: "lost", message: "The server did not answer. Try again in a moment." };

const loseNextAnswer = (page: Page, holds: string, instead = LOST) =>
	page.evaluate(({ key, status, ...said }) => {
		const answer = Response.json.bind(Response);
		Response.json = (body, init) => {
			if (typeof body !== "object" || body === null || !(key in body)) return answer(body, init);
			Response.json = answer;
			return answer(said, { status });
		};
	}, { key: holds, ...instead });

test.describe("a new account's first minutes", () => {
	test.skip(REAL, "the seed and the server's answers are made here");

	test.describe("the code from the email", () => {
		test.beforeEach(async ({ page }) => {
			await page.route("**/auth/options", (route) => route.fulfill({ json: { github: true, google: true, mail: true } }));
			await page.route("**/auth/email", (route) => route.fulfill({ json: { ok: true } }));
			await page.goto("/signin?next=%2Fsettings%2Fusage");
			await page.getByLabel("Email").fill("ada@example.com");
			await page.getByRole("button", { name: "Email me a code" }).click();
		});

		test("can be typed at once, and with a space in it", async ({ page }) => {
			const sent: unknown[] = [];
			await page.route("**/auth/email/verify", (route) => {
				sent.push(route.request().postDataJSON());
				return route.fulfill({ json: { ok: true, next: "/settings/usage" } });
			});
			await expect(page.getByRole("textbox", { name: "The code we sent to ada@example.com" })).toBeFocused();
			await page.keyboard.type("758 234");
			await page.keyboard.press("Enter");
			await expect(page).toHaveURL(/\/settings\/usage$/);
			expect(sent).toMatchObject([{ email: "ada@example.com", code: "758234" }]);
		});

		test("after too many wrong ones says when to ask for another", async ({ page }) => {
			const refused = { status: 429, json: { error: "too_many_tries", retryAt: new Date(2027, 0, 5, 17, 41, 20).getTime() } };
			for (const path of ["**/auth/email/verify", "**/auth/email"]) await page.route(path, (route) => route.fulfill(refused));
			const code = page.getByRole("textbox", { name: "The code we sent to ada@example.com" });
			await code.fill("111111");
			for (const name of ["Sign in", "Send a new code"]) {
				await page.getByRole("button", { name, exact: true }).press("Enter");
				await expect(page.getByRole("alert")).toHaveText("Too many wrong codes. Ask for a new code after 5:42 PM, or sign in another way.");
				await expect(code).toBeFocused();
			}
		});

		test("is asked for again with a word about it, and going back returns to the email", async ({ page }) => {
			const code = page.getByRole("textbox", { name: "The code we sent to ada@example.com" });
			await code.fill("111111");
			await page.getByRole("button", { name: "Send a new code" }).press("Enter");
			await expect(page.getByRole("status")).toContainText("We sent a new code.");
			await expect(code).toHaveValue("");
			await expect(code).toBeFocused();
			await page.getByRole("button", { name: "Use a different email" }).click();
			await expect(page.getByLabel("Email")).toBeFocused();
			await expect(page.getByLabel("Email")).toHaveValue("ada@example.com");
		});
	});

	for (const [what, connected, said, link, opens] of [
		["no provider", false, "none is connected yet", "Connect a provider", "AI providers"],
		["a provider but no chosen model", true, "New bots need a model to run on", "Choose a model", "General"],
	] as const)
		test(`a first bot with ${what} leads to where that is set up`, async ({ page }) => {
			const seed = defaultSeed();
			await page.route("**/__seed/new.json", (route) => route.fulfill({ json: { ...seed, bots: [], groups: [], models: connected ? seed.models : [] } }));
			await page.goto("/new?seed=new&refuse=createBot:400:1");
			await loseNextAnswer(page, "error", { status: 400, error: "model_required", message: "choose a model for this bot" });
			await page.getByRole("textbox", { name: "Bot name" }).fill("Scout");
			await page.getByRole("button", { name: "Create bot", exact: true }).click();
			await expect(page.getByRole("alert")).toContainText(said);
			await page.getByRole("button", { name: link }).click();
			await expect(page.getByRole("dialog", { name: "Settings" }).getByRole("heading", { name: opens, exact: true })).toBeVisible();
			await page.keyboard.press("Escape");
			await page.getByRole("button", { name: /^Create your first bot/ }).click();
			await expect(page.getByRole("textbox", { name: "Bot name" })).toHaveValue("Scout");
			await page.getByRole("button", { name: "Cancel" }).click();
			await page.getByRole("button", { name: /^Create your first bot/ }).click();
			await expect(page.getByRole("textbox", { name: "Bot name" })).toHaveValue("");
		});

	test("the first steps stay behind what they open, and are read again after it", async ({ page }) => {
		const seed = defaultSeed();
		seed.providers = [{ provider: "groq", name: "Groq", kind: "api_key", status: "available" }];
		const onboarding = { items: seed.onboarding.items.map((item) => ({ ...item, done: false })) };
		await page.route("**/__seed/new.json", (route) => route.fulfill({ json: { ...seed, bots: [], groups: [], models: [], onboarding } }));
		await page.goto("/?seed=new&slow=getOnboarding:300");
		const steps = page.locator("main").getByRole("listitem");
		await expect(steps).toHaveCount(5);
		await page.getByRole("button", { name: /^Connect your AI providers/ }).click();
		await page.getByRole("button", { name: "Add key" }).click();
		await page.getByLabel("Groq API key").fill("gsk-test");
		await page.keyboard.press("Enter");
		await expect(page.getByRole("button", { name: "Disconnect" })).toBeVisible();
		const behind = page.locator("main");
		await expect(behind).toContainText("Get started");
		await page.keyboard.press("Escape");
		await expect(steps).toHaveCount(4);
		await page.goto("/new?seed=new&slow=getOnboarding:600");
		await expect(page.getByRole("dialog")).toBeVisible();
		await expect(behind).not.toContainText("You have no bots");
		await expect(behind).toContainText("Get started");
	});

	test("a key says that it is being checked, and is sent once", async ({ page }) => {
		const seed = defaultSeed();
		seed.providers = [{ provider: "groq", name: "Groq", kind: "api_key", status: "available" }];
		await page.route("**/__seed/new.json", (route) => route.fulfill({ json: seed }));
		await page.goto("/settings/providers?seed=new&slow=connectProvider:1500");
		await page.getByRole("button", { name: "Add key" }).click();
		await page.getByLabel("Groq API key").fill("gsk-test");
		await page.keyboard.press("Enter");
		await expect(page.getByRole("button", { name: "Checking the key…" })).toBeDisabled();
		await expect(page.getByRole("button", { name: "Disconnect" })).toBeVisible();
	});

	test("a bot whose answer was lost is made once", async ({ page }) => {
		await page.goto("/new");
		await loseNextAnswer(page, "avatar");
		await page.getByRole("textbox", { name: "Bot name" }).fill("Scout");
		const create = page.getByRole("button", { name: "Create bot", exact: true });
		await create.click();
		await expect(page.getByRole("alert")).toContainText("did not answer");
		await page.getByRole("textbox", { name: "Bot name" }).fill("Scouty");
		await create.click();
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await expect(page.getByRole("heading", { name: "Scouty" })).toBeVisible();
		await expect(page.getByRole("navigation", { name: "Bots" }).getByRole("link", { name: /^Scout/ })).toHaveCount(1);
	});

	test("a bot from a template chosen after a lost answer is the template's", async ({ page }) => {
		await page.goto("/new");
		await loseNextAnswer(page, "avatar");
		await page.getByRole("textbox", { name: "Bot name" }).fill("Scout");
		await page.getByRole("button", { name: "Create bot", exact: true }).click();
		await expect(page.getByRole("alert")).toContainText("did not answer");
		await page.getByRole("tab", { name: "Templates" }).click();
		await page.getByRole("button", { name: /^Issue Triager/ }).click();
		await page.getByRole("button", { name: "Create bot", exact: true }).click();
		await expect(page).toHaveURL(/\/bots\//);
		await page.getByRole("button", { name: "Issue Triager actions" }).click();
		await page.getByRole("menuitem", { name: "Settings" }).click();
		await page.getByRole("button", { name: /^Instructions/ }).click();
		await expect(page.getByLabel("Instructions", { exact: true })).toHaveValue(/^Look at new issues/);
	});

	test("a group whose answer was lost is made once, with the bots chosen since", async ({ page }) => {
		await page.goto("/groups/new");
		await loseNextAnswer(page, "leadId");
		const choose = (name: string) => page.getByRole("option", { name, exact: true }).click();
		await choose("Social");
		await choose("Reviewer");
		const to = page.getByRole("combobox", { name: "Start a chat with", exact: true });
		await to.press("Enter");
		await expect(page.getByRole("alert")).toContainText("did not answer");
		await choose("Inbox");
		await to.press("Enter");
		await expect(page.getByRole("button", { name: "View group details" })).toContainText("Social, Reviewer, and Inbox");
		await expect(page.getByRole("link", { name: /^Social.*Reviewer.*group of/ })).toHaveCount(1);
	});

	test("a routine whose answer was lost is saved once, with what was changed since", async ({ page }) => {
		await page.goto("/bots/designer/routines/new");
		const sheet = page.locator('[data-ref="routine-sheet"]');
		await sheet.getByRole("textbox", { name: "What to do" }).fill("Tell me the weather.");
		await loseNextAnswer(page, "triggers");
		const save = sheet.getByRole("button", { name: "Save routine" });
		await save.click();
		await expect(page.getByText("did not answer").first()).toBeVisible();
		await sheet.getByRole("textbox", { name: "Name" }).fill("Morning weather");
		await save.click();
		await expect(sheet).toHaveCount(0);
		const pane = page.getByRole("complementary", { name: "Conversation details" });
		await expect(pane.getByText("Morning weather", { exact: true })).toHaveCount(1);
		await expect(pane.getByRole("switch")).toHaveCount(1);
	});

	test("a routine goes back to the bot's model when its own is turned off", async ({ page }) => {
		const seed = defaultSeed();
		const [routine] = seed.routines;
		routine!.model = { provider: seed.models[0]!.provider, modelId: seed.models[0]!.modelId };
		await page.route("**/__seed/new.json", (route) => route.fulfill({ json: seed }));
		await page.goto(`/bots/${routine!.botId}/routines/${routine!.id}?seed=new`);
		const sheet = page.locator('[data-ref="routine-sheet"]');
		const own = sheet.getByRole("switch", { name: "Use its own model" });
		await expect(own).toBeChecked();
		await own.click();
		await sheet.getByRole("button", { name: "Save routine" }).click();
		await expect(sheet).toHaveCount(0);
		await page.goBack();
		await expect(own).not.toBeChecked();
	});

	test("an app that was never signed in to is not counted as connected and asks for a sign-in, one that was for a new one", async ({ page }) => {
		const seed = defaultSeed();
		const asks: { status: "reconnect"; connectedAt: number; pending?: boolean } = { status: "reconnect", connectedAt: 0 };
		const connections = new Map<string, typeof asks>([["gmail", { ...asks, pending: true }], ["linear", asks]]);
		seed.catalog = seed.catalog.map(({ connection: _, ...entry }) => ({ ...entry, ...(connections.has(entry.id) ? { connection: connections.get(entry.id)! } : {}) }));
		await page.route("**/__seed/new.json", (route) => route.fulfill({ json: seed }));
		await page.goto("/connectors/gmail?seed=new");
		await expect(page.getByRole("button", { name: "Your apps" })).toContainText("0 connected · 2 need attention");
		await expect(page.getByText("Sign in to Gmail before bots can use it.")).toBeVisible();
		await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
		await page.getByRole("button", { name: "All apps" }).click();
		await expect(page.getByRole("button", { name: "Sign in to Gmail" })).toHaveText("Sign in");
		await expect(page.getByRole("button", { name: "Reconnect Linear" })).toHaveText("Reconnect");
	});
});
