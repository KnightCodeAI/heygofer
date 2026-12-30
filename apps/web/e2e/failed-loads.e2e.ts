import { expect, REAL, test } from "./fixtures.ts";

const PAGE = "This page could not load";

test.describe("a screen whose list does not load", () => {
	test.skip(REAL, "the fake backend refuses the read");

	for (const [refused, path, said, lie] of [
		["listBots", "/bots/reviewer", PAGE, "Nothing here"],
		["listInbox", "/inbox", PAGE, "Nothing is waiting on you."],
		["listBots", "/inbox", PAGE, "Nothing is waiting on you."],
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
		["listApiKeys", "/settings/api", "Could not load your keys.", "No keys yet"],
		["getAccount", "/settings/account", PAGE, undefined],
		["listDevices", "/settings/account", "Could not load your signed-in devices.", undefined],
		["listProviders", "/settings/providers", PAGE, "No providers match."],
		["listUsage", "/settings/usage", "Could not load what your bots used.", undefined],
	] as const)
		test(`says so and offers another try: ${refused} at ${path}`, async ({ page }) => {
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
		await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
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
		await page.locator("main").getByRole("button", { name: "New bot" }).click();
		await expect(page.getByRole("dialog", { name: "Create new bot" })).toBeVisible();
	});
});
