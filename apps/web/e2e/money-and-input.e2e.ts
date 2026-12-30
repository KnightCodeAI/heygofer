import type { Page } from "@playwright/test";
import { expect, REAL, test } from "./fixtures.ts";

const toast = (page: Page) => page.locator("[data-sileo-toast]");

async function go(page: Page, path: string) {
	await page.evaluate((to) => {
		history.pushState({ kbView: to.slice(to.split("?")[0]!.length) }, "", to.split("?")[0]);
		dispatchEvent(new PopStateEvent("popstate"));
	}, path);
}

async function countWindows(page: Page) {
	await page.addInitScript(() => {
		const opened: string[] = [];
		Object.assign(window, { opened, open: (url: string) => void opened.push(url) });
	});
	return () => page.evaluate(() => (window as unknown as { opened: string[] }).opened.length);
}

async function paste(page: Page, text: string) {
	await page.getByRole("textbox", { name: "Message" }).focus();
	await page.evaluate((words) => {
		const data = new DataTransfer();
		data.setData("text/plain", words);
		document.activeElement!.dispatchEvent(
			new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
		);
	}, text);
}

test.describe("money settings", () => {
	test.skip(REAL, "the fake backend has a plan to bill");

	test("keep the automatic top-up amounts when Escape closes Settings, also while it is off", async ({ page }) => {
		await page.goto("/settings/billing");
		const refill = page.getByRole("textbox", { name: "Top up by" });
		await refill.fill("40");
		await page.keyboard.press("Escape");
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await go(page, "/settings/billing");
		await expect(refill).toHaveValue("40");
		const toggle = page.getByRole("switch", { name: "Automatic top-up" });
		await toggle.click();
		await expect(page.getByText("Adds $40.00 when the balance falls below $5.00.")).toBeVisible();
		await toggle.click();
		await go(page, "/bots/reviewer");
		await go(page, "/settings/billing");
		await expect(refill).toHaveValue("40");
	});

	test("say an amount that cannot be used, instead of putting another in its place", async ({ page }) => {
		await page.goto("/settings/billing");
		await page.getByRole("textbox", { name: "Top up by" }).fill("2");
		await page.getByRole("switch", { name: "Automatic top-up" }).click();
		await expect(toast(page).first()).toContainText("The smallest top-up is $5.00.");
		await expect(page.getByRole("switch", { name: "Automatic top-up" })).not.toBeChecked();
	});

	test("keep a custom spending limit when Back takes the field away", async ({ page }) => {
		await page.goto("/settings/billing");
		await page.getByRole("combobox", { name: "Spending limit" }).click();
		await page.getByRole("option", { name: "Custom…" }).click();
		await page.getByRole("textbox", { name: "Custom spending limit, in dollars" }).fill("75");
		await go(page, "/bots/reviewer");
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await go(page, "/settings/billing");
		await expect(page.getByRole("combobox", { name: "Spending limit" })).toContainText("$75");
	});

	test("let Escape leave the custom limit and stay in Settings", async ({ page }) => {
		await page.goto("/settings/billing");
		const limit = page.getByRole("combobox", { name: "Spending limit" });
		await limit.click();
		await page.getByRole("option", { name: "Custom…" }).click();
		const field = page.getByRole("textbox", { name: "Custom spending limit, in dollars" });
		await field.fill("75");
		await page.keyboard.press("Escape");
		await expect(field).toHaveCount(0);
		await expect(page.getByRole("dialog")).toBeVisible();
		await expect(limit).toContainText("$20");
	});

	test("say it when the server refuses a spending limit", async ({ page }) => {
		await page.goto("/settings/billing?refuse=setSpendingLimit:500");
		await page.getByRole("combobox", { name: "Spending limit" }).click();
		await page.getByRole("option", { name: "$50" }).click();
		await expect(toast(page).first()).toContainText("Your spending limit did not change");
		await expect(page.getByRole("combobox", { name: "Spending limit" })).toContainText("$20");
	});

	test("open one checkout for two presses of Add credits", async ({ page }) => {
		const opened = await countWindows(page);
		await page.goto("/settings/billing?slow=topUp:700");
		await page.getByRole("button", { name: "Add credits" }).dblclick();
		await expect(page.getByRole("button", { name: "Opening…" })).toBeDisabled();
		await expect(page.getByRole("button", { name: "Add credits" })).toBeEnabled();
		expect(await opened()).toBe(1);
	});
});

test.describe("what was typed", () => {
	test("a long paste goes with the message as a file, and comes back with it when it is refused", async ({ page }) => {
		await page.goto("/bots/reviewer?refuse=uploadFile");
		await paste(page, "line of text\n".repeat(800));
		await expect(page.getByRole("group", { name: "Long paste" })).toBeVisible();
		await page.getByRole("textbox", { name: "Message" }).fill("Summarise this");
		await page.keyboard.press("Enter");
		await expect(page.getByRole("group", { name: "Long paste" })).toHaveCount(0);
		await expect(page.getByTestId("attachment")).toContainText("pasted-1.txt");
		await expect(page.getByRole("textbox", { name: "Message" })).toHaveValue("Summarise this");
	});

	test("a long paste is sent with Enter when nothing else is typed", async ({ page }) => {
		await page.goto("/bots/reviewer?refuse=uploadFile");
		await paste(page, "line of text\n".repeat(800));
		await expect(page.getByRole("button", { name: "Send" })).toBeEnabled();
		await page.keyboard.press("Enter");
		await expect(page.getByRole("group", { name: "Long paste" })).toHaveCount(0);
		await expect(page.getByTestId("attachment")).toContainText("pasted-1.txt");
	});

	test("a second long paste keeps the first one", async ({ page }) => {
		await page.goto("/bots/reviewer");
		await paste(page, "first line\n".repeat(800));
		await paste(page, "second line\n".repeat(900));
		await expect(page.getByTestId("attachment")).toContainText("pasted-1.txt");
		await expect(page.getByText("Pasted 10,800 characters")).toBeVisible();
		await page.getByRole("button", { name: "Remove Pasted 10,800 characters" }).click();
		await expect(page.getByRole("group", { name: "Long paste" })).toHaveCount(0);
	});

	test("a page's new title is kept when Back closes the page", async ({ page }) => {
		await page.goto("/bots/reviewer?page=weekly");
		await page.getByRole("button", { name: /, rename$/ }).click();
		await page.getByRole("textbox", { name: "Page title" }).fill("Report of the week");
		await go(page, "/bots/reviewer");
		await expect(page.getByRole("textbox", { name: "Page title" })).toHaveCount(0);
		await go(page, "/bots/reviewer?page=weekly");
		await expect(page.getByRole("button", { name: "Report of the week, rename" })).toBeVisible();
	});

	for (const [form, path, field] of [
		["a new vault item", "/settings/vault", "Name"],
		["a new server", "/connectors", "Server address"],
	] as const)
		test(`Escape asks before it throws away ${form}`, async ({ page }) => {
			await page.goto(path);
			if (field === "Name") {
				await page.getByRole("button", { name: "New item" }).click();
				await page.getByRole("menuitem", { name: "API key" }).click();
			} else await page.getByRole("button", { name: "Add your own", exact: true }).click();
			const box = page.getByRole("textbox", { name: field });
			await box.fill("https://example.com");
			await page.keyboard.press("Escape");
			await expect(page.getByRole("dialog", { name: "Discard your changes?" })).toBeVisible();
			await page.keyboard.press("Escape");
			await expect(page.getByRole("dialog", { name: "Discard your changes?" })).toHaveCount(0);
			await expect(box).toHaveValue("https://example.com");
			await page.keyboard.press("Escape");
			await page.getByRole("button", { name: "Discard", exact: true }).click();
			await expect(box).toHaveCount(0);
		});

	test("a test run saves the edits first, and says so", async ({ page }) => {
		await page.goto("/bots/reviewer/routines/rt-ci");
		const sheet = page.getByRole("dialog", { name: "Nightly CI digest" });
		await expect(sheet.getByRole("button", { name: "Test run", exact: true })).toBeVisible();
		await sheet.getByRole("textbox", { name: "What to do" }).fill("Only list the failures.");
		await sheet.getByRole("button", { name: "Save and test run" }).click();
		await expect(toast(page).first()).toContainText("Saved, and test run started");
		await expect(sheet.getByRole("button", { name: "Test run", exact: true })).toBeEnabled();
		await page.keyboard.press("Escape");
		await expect(sheet).toHaveCount(0);
	});
});
