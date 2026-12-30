import type { Page } from "@playwright/test";
import { expect, REAL, test } from "./fixtures.ts";

const sidebar = (page: Page, name: string) => page.locator(".kb-sidebar").getByRole("button", { name, exact: true });

async function choose(page: Page, name: string) {
	await expect(page.getByRole("menuitem").first()).toBeFocused();
	await page.getByRole("menuitem", { name }).press("Enter");
}

test.describe("closing a dialog", () => {
	test("gives the keyboard back to the button that opened it", async ({ page }) => {
		await page.goto("/bots/reviewer");
		const opener = page.getByRole("button", { name: "New bot", exact: true });
		await opener.press("Enter");
		await expect(page.getByRole("textbox", { name: "Bot name" })).toBeFocused();
		await page.keyboard.press("Escape");
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await expect(opener).toBeFocused();
		await expect(page.getByRole("tooltip")).toHaveText("New bot");
	});

	test("shows no tooltip over the button again when the mouse closed it", async ({ page }) => {
		await page.goto("/bots/reviewer");
		const opener = page.getByRole("button", { name: "New bot", exact: true });
		await opener.click();
		await page.getByRole("button", { name: "Close dialog" }).click();
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await expect(opener).toBeFocused();
		await page.waitForTimeout(600);
		await expect(page.getByRole("tooltip")).toHaveCount(0);
	});

	for (const [menu, item] of [
		["More", "Skills"],
		["Open account menu", "Settings"],
		["Reviewer actions", "Rename"],
	] as const)
		test(`gives the keyboard back to the menu it came from: ${menu}, ${item}`, async ({ page }) => {
			await page.goto("/bots/reviewer");
			await sidebar(page, menu).press("Enter");
			await choose(page, item);
			await expect(page.getByRole("dialog")).toBeVisible();
			await page.keyboard.press("Escape");
			await expect(page.getByRole("dialog")).toHaveCount(0);
			await expect(sidebar(page, menu)).toBeFocused();
		});

	test("gives the keyboard back to the dialog under it", async ({ page }) => {
		await page.goto("/settings/vault");
		const opener = page.getByRole("button", { name: "New item" });
		await opener.press("Enter");
		await choose(page, "API key");
		await expect(page.getByRole("dialog", { name: "New vault item" })).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(page.getByRole("dialog", { name: "New vault item" })).toHaveCount(0);
		await expect(opener).toBeFocused();
	});
});

test.describe("search", () => {
	test("gives the keyboard back to the message box, also after what it opened", async ({ page }) => {
		await page.goto("/bots/reviewer");
		const box = page.getByRole("textbox", { name: "Message" });
		await box.focus();
		await page.keyboard.press("Control+k");
		await expect(page.getByRole("combobox", { name: "Search" })).toBeFocused();
		await page.keyboard.press("Escape");
		await expect(box).toBeFocused();
		await page.keyboard.press("Control+k");
		await page.getByRole("combobox", { name: "Search" }).fill("Keyboard shortcuts");
		await page.keyboard.press("Enter");
		await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(box).toBeFocused();
	});

	test("keeps the highlighted result in view", async ({ page }) => {
		await page.goto("/bots/reviewer");
		await page.keyboard.press("Control+k");
		await expect(page.getByRole("combobox", { name: "Search" })).toBeFocused();
		for (let i = 0; i < 15; i++) await page.keyboard.press("ArrowDown");
		const chosen = page.getByRole("option", { selected: true });
		await expect(chosen).toHaveAttribute("id", "kb-hit-15");
		await expect(chosen).toBeInViewport({ ratio: 1 });
		for (let i = 0; i < 15; i++) await page.keyboard.press("ArrowUp");
		await expect(page.locator("#kb-hit-0")).toBeInViewport({ ratio: 1 });
	});
});

test.describe("pressing twice", () => {
	test.skip(REAL, "the fake backend answers late");

	test("makes one bot", async ({ page }) => {
		await page.goto("/new?slow=createBot:800");
		const name = page.getByRole("textbox", { name: "Bot name" });
		await name.fill("Twice");
		await name.press("Enter");
		await name.press("Enter");
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await page.waitForTimeout(1_000);
		await expect(sidebar(page, "Twice actions")).toHaveCount(1);
	});

	test("saves one vault item", async ({ page }) => {
		await page.goto("/settings/vault?slow=putVault:800");
		await page.getByRole("button", { name: "New item" }).click();
		await page.getByRole("menuitem", { name: "API key" }).click();
		const editor = page.getByRole("dialog", { name: "New vault item" });
		await editor.getByRole("textbox", { name: "Name" }).fill("Twice");
		await editor.getByRole("textbox", { name: "Origin" }).fill("https://api.example.com");
		await editor.getByLabel("Value").fill("abc");
		await editor.getByRole("button", { name: "Save" }).click();
		await expect(editor.getByRole("button", { name: "Saving…" })).toBeDisabled();
		await expect(editor).toHaveCount(0);
		await expect(page.getByText("Twice", { exact: true })).toHaveCount(1);
	});
});
