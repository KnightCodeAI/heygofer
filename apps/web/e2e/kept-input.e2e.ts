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

	test("keep all three tools off, although the server speaks of the first in between", async ({ page }) => {
		await page.goto("/bots/reviewer/settings?slow=updateBot:700");
		await page.getByRole("button", { name: /^Tools/ }).click();
		const tools = page.getByRole("switch", { name: /^Use / });
		const [first, second, third] = [tools.nth(0), tools.nth(1), tools.nth(2)];
		await first.click();
		await second.click();
		await page.waitForTimeout(900);
		await expect(second).not.toBeChecked({ timeout: 1 });
		await third.click();
		await page.waitForTimeout(2_500);
		for (const tool of [first, second, third]) await expect(tool).not.toBeChecked();
	});

	test("cannot start before the list of managed bots has loaded", async ({ page }) => {
		await page.goto("/bots/analyst/settings?slow=listManagedBots:2000");
		await page.getByRole("button", { name: /^Bots it manages/ }).click();
		const manages = page.getByRole("group", { name: "Manages" });
		const boxes = manages.getByRole("checkbox");
		await expect(manages).toBeVisible();
		await page.waitForTimeout(500);
		expect(await boxes.count()).toBe(0);
		await expect(boxes.first()).toBeVisible();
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

	test("does not take the keyboard back when an approval rule is refused later", async ({ page }) => {
		test.skip(REAL, "the fake backend refuses the call");
		await page.goto("/settings/approvals?refuse=updateApprovalSettings:500&slow=updateApprovalSettings:900");
		await page.getByRole("button", { name: "Add rule to Block" }).click();
		await page.getByLabel("New Block rule").fill("mail.send.everything");
		await page.keyboard.press("Enter");
		await page.getByLabel("Tool or site").fill("git");
		await expect(page.getByLabel("New Block rule")).toHaveValue("mail.send.everything");
		await expect(page.getByLabel("Tool or site")).toBeFocused();
	});

	test("while your approval rules were being saved stays when they are refused", async ({ page }) => {
		test.skip(REAL, "the fake backend refuses the call");
		await page.goto("/settings/approvals?refuse=updateApprovalSettings:500&slow=updateApprovalSettings:900");
		const box = page.getByLabel("Your rules", { exact: true });
		await box.fill("Never email my family.");
		await page.getByRole("button", { name: "Save rules" }).click();
		await box.press("End");
		await box.pressSequentially(" Or friends.");
		await expect(page.locator("[data-sileo-toast]")).toContainText("Refused for this test.");
		await expect(box).toHaveValue("Never email my family. Or friends.");
		await expect(page.getByRole("button", { name: "Save rules" })).toBeEnabled();
	});

	test("back to the last saved rules while a save is on its way stays", async ({ page }) => {
		test.skip(REAL, "the fake backend answers late");
		await page.goto("/settings/approvals?slow=updateApprovalSettings:900");
		const box = page.getByLabel("Your rules", { exact: true });
		const before = await box.inputValue();
		await box.fill("Never email my family.");
		await page.getByRole("button", { name: "Save rules" }).click();
		await box.fill(before);
		await expect(box).toHaveValue(before);
		await page.waitForTimeout(1_200);
		await expect(box).toHaveValue(before);
		await page.getByRole("button", { name: "Save rules" }).click();
		await expect(page.getByRole("button", { name: "Save rules" })).toBeDisabled();
		await page.waitForTimeout(1_200);
		await expect(box).toHaveValue(before);
	});

	test("in a bot's instructions does not come back over an older version you restored", async ({ page }) => {
		await page.goto("/bots/reviewer/settings");
		await page.getByRole("button", { name: /^Instructions/ }).click();
		const box = page.getByLabel("Instructions", { exact: true });
		const before = await box.inputValue();
		await box.fill("Be brief.");
		await page.getByRole("button", { name: "Save instructions" }).click();
		await expect(page.getByRole("button", { name: "Save instructions" })).toBeDisabled();
		await page.getByRole("button", { name: "History" }).click();
		await page
			.getByRole("list", { name: "Instruction versions" })
			.getByRole("listitem")
			.filter({ hasText: before })
			.first()
			.getByRole("button", { name: "Restore" })
			.click();
		await expect(box).toHaveValue(before);
		await expect(page.getByRole("button", { name: "Save instructions" })).toBeDisabled();
	});

	for (const [what, path, fill, text] of [
		["a group's name", "/groups/launch?pane=details", (page: Page) => page.getByLabel("Group name", { exact: true }).fill("Another name"), "Name not changed"],
		[
			"a bot's caps",
			"/bots/reviewer/settings?",
			async (page: Page) => {
				await page.getByRole("button", { name: /^Usage caps/ }).click();
				await page.getByLabel(/caps: per day/).fill("5");
			},
			"Caps not saved",
		],
	] as const)
		test(`in ${what} is said to be lost when leaving saves it and the server refuses`, async ({ page }) => {
			test.skip(REAL, "the fake backend refuses the call");
			await page.goto(`${path}&refuse=updateGroup:500,updateBot:500`);
			await fill(page);
			await go(page, "/inbox");
			await expect(page.locator("[data-sileo-toast]")).toContainText(text);
		});

	test("in an app's usage note is not sent once the app is disconnected", async ({ page }) => {
		test.skip(REAL, "the fake backend refuses the call");
		await page.goto("/connectors/github?refuse=updateConnection:404");
		await page.getByLabel("Usage note").fill("Always draft");
		await page.getByRole("button", { name: "Disconnect" }).evaluate((button: HTMLElement) => button.click());
		await expect(page.getByLabel("Usage note")).toHaveCount(0);
		await page.waitForTimeout(300);
		await expect(page.getByText("Refused for this test.")).toHaveCount(0);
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
