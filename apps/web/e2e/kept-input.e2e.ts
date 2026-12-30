import type { Page } from "@playwright/test";
import { expect, REAL, test } from "./fixtures.ts";

const go = (page: Page, path: string) =>
	page.evaluate((to) => {
		history.pushState({ kbView: "" }, "", to);
		dispatchEvent(new PopStateEvent("popstate"));
	}, path);

test.describe("two quick changes to one list", () => {
	test.skip(REAL, "the fake backend answers slowly");

	const add = async (page: Page, rule: string) => {
		await page.getByRole("button", { name: "Add rule to Block" }).click();
		await page.getByLabel("New Block rule").fill(rule);
		await page.keyboard.press("Enter");
		await expect(page.getByRole("button", { name: `Remove ${rule}` })).toBeVisible();
	};

	test("remove both approval rules", async ({ page }) => {
		await page.goto("/settings/approvals?slow=updateApprovalSettings:500");
		await add(page, "aaa.one");
		await add(page, "bbb.two");
		await page.getByRole("button", { name: "Remove aaa.one" }).click();
		await page.getByRole("button", { name: "Remove bbb.two" }).click();
		await page.waitForTimeout(3_000);
		await expect(page.getByRole("button", { name: /^Remove (aaa|bbb)/ })).toHaveCount(0);
		await page.getByRole("button", { name: "General", exact: true }).click();
		await page.getByRole("button", { name: "Approvals", exact: true }).click();
		await expect(page.getByRole("button", { name: /^Remove (aaa|bbb)/ })).toHaveCount(0);
	});

	test("move a switch at once, and tick both bots a bot manages", async ({ page }) => {
		await page.goto("/bots/analyst/settings?slow=setManagedBots:500");
		await page.getByRole("button", { name: /^Bots it manages/ }).click();
		const team = page.getByRole("group", { name: "Manages" });
		await team.getByRole("checkbox", { name: "Designer" }).click();
		await team.getByRole("checkbox", { name: "Researcher" }).click();
		await expect(team.getByRole("checkbox", { name: "Designer" })).toBeChecked();
		await page.waitForTimeout(2_000);
		await expect(team.getByRole("checkbox", { name: "Designer" })).toBeChecked();
		await expect(team.getByRole("checkbox", { name: "Researcher" })).toBeChecked();
	});
});

test.describe("what was typed", () => {
	test("comes back when the server refuses an approval rule", async ({ page }) => {
		test.skip(REAL, "the fake backend refuses the call");
		await page.goto("/settings/approvals?refuse=updateApprovalSettings:500");
		await page.getByRole("button", { name: "Add rule to Block" }).click();
		await page.getByLabel("New Block rule").fill("mail.send.everything");
		await page.keyboard.press("Enter");
		await expect(page.locator("[data-sileo-toast]")).toContainText("Refused for this test.");
		await expect(page.getByLabel("New Block rule")).toHaveValue("mail.send.everything");
		await expect(page.getByRole("button", { name: "Remove mail.send.everything" })).toHaveCount(0);
	});

	test("in a skill is asked about before it is thrown away", async ({ page }) => {
		await page.goto("/skills");
		await page.getByRole("button", { name: "New skill" }).click();
		await page.getByLabel("Steps").fill("1. Read the changelog");
		await page.keyboard.press("Escape");
		await expect(page.getByRole("dialog", { name: "Discard your changes?" })).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(page.getByLabel("Steps")).toHaveValue("1. Read the changelog");
		await page.getByRole("button", { name: "Cancel" }).click();
		await page.getByRole("button", { name: "Discard" }).click();
		await expect(page.getByLabel("Steps")).toHaveCount(0);
		await page.getByRole("button", { name: "New skill" }).click();
		await page.keyboard.press("Escape");
		await expect(page.getByLabel("Steps")).toHaveCount(0);
	});

	for (const [leave, how] of [
		["Escape", (page: Page) => page.keyboard.press("Escape")],
		["Back", (page: Page) => page.goBack()],
	] as const)
		test(`in an app's usage note is saved by ${leave}`, async ({ page }) => {
			await page.goto("/connectors");
			await go(page, "/connectors/github");
			await page.getByLabel("Usage note").fill("Always draft");
			await how(page);
			await expect(page.getByLabel("Usage note")).toHaveCount(0);
			await go(page, "/connectors/github");
			await expect(page.getByLabel("Usage note")).toHaveValue("Always draft");
		});

	test("in a bot's purpose is saved by Back", async ({ page }) => {
		await page.goto("/bots/reviewer");
		await go(page, "/bots/reviewer/settings");
		await page.getByRole("button", { name: /^Name and role/ }).click();
		await page.getByLabel("What I'm for").fill("Reads every pull request");
		await page.goBack();
		await expect(page.getByLabel("What I'm for")).toHaveCount(0);
		await go(page, "/bots/reviewer/settings");
		await page.getByRole("button", { name: /^Name and role/ }).click();
		await expect(page.getByLabel("What I'm for")).toHaveValue("Reads every pull request");
	});

	test("in a bot's instructions waits, and is said to be unsaved", async ({ page }) => {
		await page.goto("/bots/reviewer/settings");
		const row = page.getByRole("button", { name: /^Instructions/ });
		await row.click();
		await page.getByLabel("Instructions", { exact: true }).fill("Be brief.");
		await page.getByRole("button", { name: "Back to Advanced" }).click();
		await expect(row).toContainText("Not saved");
		await row.click();
		await expect(page.getByLabel("Instructions", { exact: true })).toHaveValue("Be brief.");
		await page.getByRole("button", { name: "Save instructions" }).click();
		await expect(page.getByRole("button", { name: "Save instructions" })).toBeDisabled();
		await page.getByRole("button", { name: "Back to Advanced" }).click();
		await expect(row).toContainText("Set");
	});

	test("in your approval rules waits while you look at another page of Settings", async ({ page }) => {
		await page.goto("/settings/approvals");
		await page.getByLabel("Your rules", { exact: true }).fill("Never email my family.");
		await page.getByRole("button", { name: "General", exact: true }).click();
		await page.getByRole("button", { name: "Approvals", exact: true }).click();
		await expect(page.getByLabel("Your rules", { exact: true })).toHaveValue("Never email my family.");
		await page.getByRole("button", { name: "Save rules" }).click();
		await expect(page.getByRole("button", { name: "Save rules" })).toBeDisabled();
	});
});

test.describe("a copy the browser blocks", () => {
	test.beforeEach(({ page }) =>
		page.addInitScript(() =>
			Object.defineProperty(navigator, "clipboard", { value: { writeText: () => Promise.reject(new Error("blocked")) } }),
		),
	);
	const toast = (page: Page) => page.locator("[data-sileo-toast]");

	test("of the calendar link is not called copied", async ({ page }) => {
		await page.goto("/routines");
		await page.getByRole("button", { name: "Subscribe" }).click();
		await page.getByRole("button", { name: "Make a calendar link" }).click();
		await page.getByRole("button", { name: "Copy calendar link" }).click();
		await expect(toast(page)).toContainText("Copying was blocked");
	});

	test("of a page's link is said, with the link", async ({ page }) => {
		await page.goto("/bots/reviewer?page=weekly");
		await page.getByRole("button", { name: "Share", exact: true }).click();
		await page.getByRole("button", { name: "Copy link" }).click();
		await expect(toast(page)).toContainText("/pages/weekly");
	});

	test("of the import prompt shows the prompt", async ({ page }) => {
		await page.goto("/new?tab=import");
		await page.getByRole("button", { name: "Copy prompt" }).click();
		await expect(page.getByLabel("Prompt")).toHaveValue(/I'm moving you to HeyGofer/);
	});
});
