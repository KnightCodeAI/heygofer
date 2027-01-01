import { expect, REAL, test } from "./fixtures.ts";

const PAGE = "This page could not load";

test.describe("a screen whose list does not load", () => {
	test.skip(REAL, "the fake backend refuses the read");

	for (const [refused, path, said, lie] of [
		["listBots", "/bots/reviewer", PAGE, "Nothing here"],
		["listInbox", "/inbox", PAGE, "Nothing is waiting on you."],
		["listBots", "/inbox", PAGE, "Nothing is waiting on you."],
		["listBots", "/inbox", PAGE, "Confirm the launch date with design · You"],
		["getPage", "/pages/weekly", PAGE, "it was deleted"],
		["getPage", "/bots/reviewer?page=weekly", PAGE, "it was deleted"],
		["listCatalog", "/connectors", PAGE, undefined],
		["getCatalogEntry", "/connectors/sentry", PAGE, "it was removed"],
		["listSkills", "/skills", PAGE, "Nothing here yet."],
		["listTemplates", "/new?tab=templates", "Could not load the templates.", undefined],
		["getRoutine", "/bots/reviewer/routines/any", PAGE, "it was deleted"],
		["listRoutines", "/bots/reviewer?pane=details", "Could not load the routines.", "Routines are recurring tasks"],
		["listRuns", "/routines", "Could not load everything in this month.", "No routines run this month"],
		["listNotes", "/bots/reviewer/memory", "Could not load what Reviewer remembers.", "Nothing remembered yet."],
		["listFiles", "/bots/reviewer/library", "Could not load the files.", undefined],
		["listVault", "/settings/vault", PAGE, "Nothing saved yet."],
		["listApiKeys", "/settings/api", "Could not load your keys.", /No keys yet|Another key/],
		["getLocalModels", "/settings/providers", "Could not load your local models.", "No local model servers"],
		["getComputerModel", "/settings/providers", "Could not load the model for using the computer.", "Each bot's own model"],
		["getAccount", "/settings/channels", "Could not load the model that picks the bot.", /^Model that picks/],
		["getAccount", "/settings/usage", "Could not load your caps.", undefined],
		["usageCaps", "/settings/usage", "Could not load how much of each cap is used.", undefined],
		["listSignInMethods", "/settings/account", "Could not load your sign-in methods.", undefined],
		["getAccount", "/settings/account", PAGE, undefined],
		["listDevices", "/settings/account", "Could not load your signed-in devices.", undefined],
		["listProviders", "/settings/providers", PAGE, "No providers match."],
		["listUsage", "/settings/usage", "Could not load what your bots used.", undefined],
	] as const)
		test(`says so and offers another try: ${refused} at ${path}${lie ? `, not ${lie}` : ""}`, async ({ page }) => {
			await page.goto(`${path}${path.includes("?") ? "&" : "?"}refuse=${refused}:500`);
			await expect(page.getByText(said).first()).toBeVisible();
			await expect(page.getByRole("button", { name: "Try again" }).first()).toBeVisible();
			if (lie) await expect(page.getByText(lie)).toHaveCount(0);
		});

	test("loads when it is tried again", async ({ page }) => {
		await page.goto("/bots/reviewer");
		await page.evaluate(() => {
			const answer = Response.json.bind(Response);
			(window as unknown as { heal: () => void }).heal = () => (Response.json = answer);
			Response.json = (body, init) =>
				typeof body === "object" && body !== null && "items" in body ? answer({ error: "down" }, { status: 503 }) : answer(body, init);
		});
		await page.getByRole("button", { name: "Open account menu" }).click();
		await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
		await page.getByRole("button", { name: "Vault", exact: true }).click();
		await expect(page.getByText(PAGE)).toBeVisible();
		await page.evaluate(() => (window as unknown as { heal: () => void }).heal());
		await page.getByRole("button", { name: "Try again" }).click();
		await expect(page.getByText(PAGE)).toHaveCount(0);
		await expect(page.getByRole("tab", { name: /^All \d/ })).toBeVisible();
	});

	test("opens a chat when the first steps do not load", async ({ page }) => {
		await page.goto("/?onboarding=1&refuse=getOnboarding:500");
		await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible({ timeout: 20_000 });
	});

	test("shows what happened while you were away when a second try loads it", async ({ page }) => {
		await page.addInitScript(() => localStorage.setItem("kb.onboardingSkipped", "1"));
		await page.goto("/?away=5h&refuse=getCatchUp:503:1");
		await expect(page.getByRole("heading", { name: "While you were away" })).toBeVisible();
	});

	test("shows the first steps when a later try loads them", async ({ page }) => {
		await page.goto("/?onboarding=1&refuse=getOnboarding:503:3");
		await expect(page.getByRole("button", { name: "Skip for now" })).toBeVisible();
	});

	test("keeps the caps within reach when what was used does not load", async ({ page }) => {
		await page.goto("/settings/usage?refuse=listUsage:500");
		await expect(page.getByText("Could not load what your bots used.")).toBeVisible();
		await expect(page.getByRole("combobox", { name: "When a cap is reached" })).toBeEnabled();
		await expect(page.getByText("No model use in the last 30 days")).toHaveCount(0);
		await page.getByRole("button", { name: /cap for All bots$|^All bots' caps/ }).click();
		await page.getByRole("textbox", { name: "All bots: dollars per day" }).fill("12");
		await page.getByRole("button", { name: "Save caps" }).click();
		await expect(page.getByRole("button", { name: /^All bots' caps: \$12 a day/ })).toBeVisible();
	});

	test("does not show defaults as your settings when the account does not load", async ({ page }) => {
		await page.goto("/settings/account?refuse=getAccount:500");
		await expect(page.getByText(PAGE)).toBeVisible();
		for (const name of ["Time zone", "Talking style"]) {
			await expect(page.getByRole("combobox", { name })).toBeDisabled();
			await expect(page.getByRole("combobox", { name })).toHaveText("");
		}
		await expect(page.getByRole("switch", { name: "Quick updates while working" })).not.toBeChecked();
	});

	test("does not offer a new calendar link when it cannot tell whether one is on", async ({ page }) => {
		await page.goto("/routines?refuse=routineFeed:500");
		await page.getByRole("button", { name: "Subscribe" }).click();
		await expect(page.getByText("Could not load whether a link is on.")).toBeVisible();
		await expect(page.getByRole("button", { name: /calendar link|new link/ })).toHaveCount(0);
	});

	test("does not offer stars when your favorites did not load", async ({ page }) => {
		await page.goto("/bots/reviewer?pane=details&refuse=getAccount:500");
		await page.getByRole("combobox", { name: "Model", exact: true }).click();
		await expect(page.getByRole("option").first()).toBeVisible();
		await expect(page.getByRole("button", { name: /^Star / })).toHaveCount(0);
		await page.getByRole("tab", { name: "Favorites" }).click();
		await expect(page.getByText("Could not load your favorites.")).toBeVisible();
		await expect(page.getByText("No favorites yet.")).toHaveCount(0);
	});

	test("does not copy a page's link when it cannot tell who can open it", async ({ page }) => {
		await page.goto("/bots/reviewer?page=weekly&refuse=getPageShare:500");
		await page.getByRole("button", { name: "Share", exact: true }).click();
		await expect(page.getByRole("button", { name: "Copy link" })).toBeDisabled();
		await expect(page.getByRole("button", { name: "Open in browser" })).toBeDisabled();
	});

	test("does not mark a page private in the library when that did not load", async ({ page }) => {
		await page.goto("/bots/chief/library?refuse=getPageShare:500");
		await page.locator(".kb-group__list li").filter({ hasText: /weekly/i }).getByRole("button").first().hover();
		await expect(page.locator(".kb-library-card__kind")).toHaveText("Page");
		await expect(page.locator(".kb-library-card__privacy")).toHaveCount(0);
	});

	test("says it is trying again while it does", async ({ page }) => {
		await page.goto("/settings/vault?refuse=listVault:400&slow=listVault:1500");
		await page.getByRole("button", { name: "Try again" }).click();
		await expect(page.getByRole("button", { name: "Trying again…" })).toBeFocused();
		await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
	});

	test("does not offer the bots it manages as if there were none", async ({ page }) => {
		await page.goto("/bots/chief/settings?refuse=listManagedBots:500");
		await page.getByRole("button", { name: /^Bots it manages/ }).click();
		await expect(page.getByText("Could not load the bots it manages.")).toBeVisible();
		await expect(page.getByRole("group", { name: "Manages" }).getByRole("checkbox")).toHaveCount(0);
	});

	test("does not offer backup models as if there were none", async ({ page }) => {
		await page.goto("/settings/providers?refuse=getBackupModels:500");
		await expect(page.getByText("Could not load your backup models.")).toBeVisible();
		await expect(page.getByRole("combobox", { name: /backup/i })).toHaveCount(0);
	});

	test("does not say a page is private when that did not load", async ({ page }) => {
		await page.goto("/bots/reviewer?page=weekly&refuse=getPageShare:500");
		await page.getByRole("button", { name: "Share", exact: true }).click();
		await expect(page.getByText("Could not load who can open this page.")).toBeVisible();
		await expect(page.getByRole("radio", { name: /Only you/ })).not.toBeChecked();
	});

	test("says the search failed instead of that nothing matches", async ({ page }) => {
		await page.goto("/bots/reviewer?refuse=search:500");
		await page.getByRole("button", { name: "Search", exact: true }).click();
		await page.getByRole("combobox", { name: "Search" }).fill("zzzz");
		await expect(page.getByText("Could not search your messages, pages and skills")).toBeVisible();
		await expect(page.getByText("Nothing matches")).toHaveCount(0);
		await page.getByRole("dialog", { name: "Search" }).getByRole("button", { name: "Try again" }).click();
		await expect(page.getByRole("combobox", { name: "Search" })).toBeFocused();
		await expect(page.getByText("Searching…")).toBeVisible();
		await expect(page.getByText("Could not search your messages, pages and skills")).toBeVisible();
	});
});

test.describe("a place with nothing in it", () => {
	test("says so for an address that cannot be read", async ({ page }) => {
		await page.goto("/bots/reviewer");
		await page.getByRole("textbox", { name: "Message" }).waitFor();
		await page.evaluate(() => {
			history.pushState(null, "", "/bots/%");
			dispatchEvent(new PopStateEvent("popstate"));
		});
		await expect(page.getByRole("heading", { name: "Nothing here" })).toBeVisible();
	});

	test("says where archived bots will be", async ({ page }) => {
		await page.goto("/bots/reviewer");
		await page.getByRole("button", { name: "More", exact: true }).click();
		await page.getByRole("menuitem", { name: "Archived bots" }).click();
		await expect(page.getByText("Bots you archive show up here.")).toBeVisible();
	});

	test("offers a new bot when there is none and setup was skipped", async ({ page }) => {
		await page.goto("/bots/reviewer");
		const menus = page.locator(".kb-sidebar").getByRole("button", { name: / actions$/ });
		await expect(menus).toHaveCount(7);
		for (let left = 7; left > 0; left--) {
			await menus.first().press("Enter");
			await page.getByRole("menuitem", { name: "Archive" }).click();
			await expect(menus).toHaveCount(left - 1);
		}
		await page.getByRole("button", { name: "Skip for now" }).click();
		await expect(page.getByRole("heading", { name: "You have no bots" })).toBeVisible();
		await expect(page.getByText("Create one to start, or restore one you archived.")).toBeVisible();
		await page.keyboard.press("Control+\\");
		await expect(page.getByRole("button", { name: "More", exact: true })).toHaveCount(0);
		await page.locator("main").getByRole("button", { name: "Archived bots" }).click();
		await expect(page.locator(".kb-sidebar .kb-rail-item, .kb-sidebar [data-rail-item]").first()).toBeVisible();
		await page.locator("main").getByRole("button", { name: "New bot" }).click();
		await expect(page.getByRole("dialog", { name: "Create new bot" })).toBeVisible();
	});
});
