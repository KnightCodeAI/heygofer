import { defaultSeed } from "@heygofer/protocol";
import type { Page } from "@playwright/test";
import { expect, REAL, test } from "./fixtures.ts";

const row = (page: Page, name: string) => page.getByRole("navigation").getByRole("link", { name, exact: true }).first();
const say = async (page: Page, text: string) => {
	const box = page.getByRole("textbox", { name: "Message" });
	await box.fill(text);
	await box.press("Enter");
	await expect(box).toHaveText("");
};
const hide = (page: Page, hidden: boolean) =>
	page.evaluate((value) => {
		Object.defineProperty(document, "hidden", { configurable: true, get: () => value });
		document.dispatchEvent(new Event("visibilitychange"));
	}, hidden);

test("opening a chat takes its mark off, and only an answer in another chat puts one on", async ({ page }) => {
	await page.goto("/bots/designer");
	await expect(row(page, "Reviewer")).toHaveAccessibleDescription("2 unread");
	await row(page, "Reviewer").click();
	await expect(row(page, "Reviewer")).toHaveAccessibleDescription("");
	await row(page, "Designer").click();
	await expect(row(page, "Reviewer")).toHaveAccessibleDescription("");
	await say(page, "Plan the week");
	await row(page, "Reviewer").click();
	await expect(row(page, "Designer")).toHaveAccessibleDescription("1 unread", { timeout: 20_000 });
	await expect(row(page, "Reviewer")).toHaveAccessibleDescription("");
});

test("a chat left open in a hidden tab keeps its mark until the tab is looked at again", async ({ page }) => {
	await page.goto("/bots/designer");
	await say(page, "Plan the week");
	await hide(page, true);
	await expect(row(page, "Designer")).toHaveAccessibleDescription("1 unread", { timeout: 20_000 });
	await hide(page, false);
	await expect(row(page, "Designer")).toHaveAccessibleDescription("");
	await row(page, "Reviewer").click();
	await expect(row(page, "Designer")).toHaveAccessibleDescription("");
});

test("a chat marked unread by hand while open stays marked until the owner comes back to it", async ({ page }) => {
	await page.goto("/bots/designer");
	await row(page, "Designer").click({ button: "right" });
	await page.getByRole("menuitem", { name: "Mark unread" }).click();
	await expect(row(page, "Designer")).toHaveAccessibleDescription("1 unread");
	await row(page, "Reviewer").click();
	await expect(row(page, "Designer")).toHaveAccessibleDescription("1 unread");
	await row(page, "Designer").click();
	await expect(row(page, "Designer")).toHaveAccessibleDescription("");
});

test("on a phone, a pane over the chat keeps its mark until the chat shows again", async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto("/bots/reviewer?pane=details");
	const mark = page.locator('a[href="/bots/reviewer"][aria-current]').first();
	await expect(page.getByRole("complementary")).toBeVisible();
	await expect(mark).toHaveAttribute("aria-description", "2 unread");
	await page.getByRole("button", { name: /Close|Back/ }).first().click();
	await expect(mark).not.toHaveAttribute("aria-description");
});

test("a chat opened before its connection is up loses its mark all the same", async ({ page }) => {
	await page.goto("/bots/reviewer?pane=closed&refuse=auth:8000");
	await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
	await page.waitForTimeout(500);
	await row(page, "Designer").click();
	await expect(row(page, "Designer")).toHaveAttribute("aria-current", "page");
	await expect(row(page, "Reviewer")).toHaveAccessibleDescription("");
});

test("opening a group takes its mark off", async ({ page }) => {
	test.skip(REAL, "the seed is changed on its way to the page");
	const seed = defaultSeed();
	seed.groups.find((group) => group.id === "launch")!.unread = 3;
	await page.route("**/__seed/marked.json", (route) => route.fulfill({ json: seed }));
	await page.goto("/bots/designer?seed=marked");
	await expect(row(page, "Launch, group of 3 bots")).toHaveAccessibleDescription("3 unread");
	await row(page, "Launch, group of 3 bots").click();
	await expect(row(page, "Launch, group of 3 bots")).toHaveAccessibleDescription("");
	await row(page, "Designer").click();
	await expect(row(page, "Launch, group of 3 bots")).toHaveAccessibleDescription("");
});
