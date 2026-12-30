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

	test("shows no tooltip over the button when a press beside the dialog closed it", async ({ page }) => {
		await page.goto("/bots/reviewer");
		const opener = page.getByRole("button", { name: "New bot", exact: true });
		await opener.press("Enter");
		await expect(page.getByRole("textbox", { name: "Bot name" })).toBeFocused();
		await page.mouse.click(5, 5);
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await expect(opener).toBeFocused();
		await page.waitForTimeout(600);
		await expect(page.getByRole("tooltip")).toHaveCount(0);
	});

	test("gives the keyboard back to the button also after a second dialog took over", async ({ page }) => {
		await page.goto("/settings/api");
		const opener = page.getByRole("button", { name: "Make a key" });
		await opener.press("Enter");
		const first = page.getByRole("dialog", { name: "Make an API key" });
		await first.getByRole("textbox", { name: "Key name" }).fill("Nightly");
		await first.getByRole("button", { name: "Make key" }).press("Enter");
		const second = page.getByRole("dialog", { name: "Nightly is ready" });
		await second.getByRole("button", { name: "Done" }).press("Enter");
		await expect(second).toHaveCount(0);
		await expect(opener).toBeFocused();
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

test.describe("the folded sidebar", () => {
	const row = (page: Page) => page.locator(".kb-rail-item[aria-label='Reviewer']");

	test.beforeEach(async ({ page }) => {
		await page.goto("/bots/reviewer");
		await expect(sidebar(page, "Reviewer actions")).toHaveCount(1);
		await page.keyboard.press("Control+\\");
		await expect(row(page)).toBeVisible();
	});

	test("gives the keyboard back to the bot whose menu opened a dialog", async ({ page }) => {
		await row(page).focus();
		await row(page).dispatchEvent("contextmenu");
		await page.getByRole("menuitem", { name: "Rename" }).press("Enter");
		await expect(page.getByRole("dialog")).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await expect(row(page)).toBeFocused();
	});

	test("shows no card over a bot when the mouse closed search", async ({ page }) => {
		await row(page).click();
		await page.keyboard.press("Control+k");
		await expect(page.getByRole("combobox", { name: "Search" })).toBeFocused();
		await page.waitForTimeout(100);
		await page.mouse.click(1400, 880);
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await expect(row(page)).toBeFocused();
		await page.waitForTimeout(600);
		await expect(page.locator(".kb-rail-card")).toHaveCount(0);
	});
});

test.describe("a button that gets the keyboard back while its tooltip still fades", () => {
	for (const [what, path, tip] of [
		["a button", "New bot", ".kb-tooltip"],
		["a bot in the folded sidebar", "Analyst", ".kb-rail-card"],
	] as const)
		test(`shows it again: ${what}`, async ({ page }) => {
			await page.goto("/bots/reviewer");
			await page.getByRole("textbox", { name: "Message" }).waitFor();
			if (tip === ".kb-rail-card") await page.keyboard.press("Control+\\");
			const button = page.locator(".kb-sidebar").locator(`[aria-label="${path}"]`).first();
			await page.keyboard.press("Tab");
			await button.focus();
			const shown = page.locator(tip).filter({ hasText: path });
			await expect(shown).toBeVisible();
			await button.evaluate((element: HTMLElement) => {
				element.blur();
				return new Promise<void>((done) =>
					requestAnimationFrame(() => {
						element.focus();
						done();
					}),
				);
			});
			await page.waitForTimeout(400);
			await expect(shown).toBeVisible();
		});
});

test.describe("search", () => {
	test("gives the keyboard back to the message box when it was opened again while closing", async ({ page }) => {
		await page.goto("/bots/reviewer");
		const box = page.getByRole("textbox", { name: "Message" });
		await box.focus();
		await page.keyboard.press("Control+k");
		await expect(page.getByRole("combobox", { name: "Search" })).toBeFocused();
		await page.evaluate(() => {
			const press = (key: string, ctrlKey = false) =>
				document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, ctrlKey, bubbles: true, cancelable: true }));
			press("Escape");
			return new Promise<void>((done) => setTimeout(() => (press("k", true), done()), 60));
		});
		await page.waitForTimeout(400);
		await expect(page.getByRole("combobox", { name: "Search" })).toBeFocused();
		await page.keyboard.press("Escape");
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await expect(box).toBeFocused();
	});

	test("keeps the highlight when the list scrolls under a pointer that rests", async ({ page }) => {
		await page.goto("/bots/reviewer");
		await page.keyboard.press("Control+k");
		const list = page.getByRole("listbox", { name: "Results" });
		const at = (await list.boundingBox())!;
		const [x, y] = [at.x + 80, at.y + at.height / 2];
		await page.mouse.move(x, y);
		await page.mouse.move(x + 1, y);
		for (let i = 0; i < 15; i++) await page.keyboard.press("ArrowDown");
		const chosen = page.getByRole("option", { selected: true });
		await expect(chosen).toBeInViewport({ ratio: 1 });
		const id = (await chosen.getAttribute("id"))!;
		await page.waitForTimeout(300);
		await page.evaluate(
			([clientX, clientY]) => document.elementFromPoint(clientX!, clientY!)!.dispatchEvent(new MouseEvent("mousemove", { clientX, clientY, bubbles: true })),
			[x + 1, y],
		);
		await expect(chosen).toHaveAttribute("id", id);
		await page.mouse.move(x + 1, y + 6);
		await expect(chosen).not.toHaveAttribute("id", id);
	});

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

	test("leaves the keyboard in the new bot's message box, so a late second press opens nothing", async ({ page }) => {
		await page.goto("/bots/reviewer");
		await page.getByRole("button", { name: "New bot", exact: true }).press("Enter");
		const name = page.getByRole("textbox", { name: "Bot name" });
		await name.fill("Late");
		await name.press("Enter");
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await expect(page.getByRole("textbox", { name: "Message" })).toBeFocused();
		await page.keyboard.press("Enter");
		await page.waitForTimeout(300);
		await expect(page.getByRole("dialog")).toHaveCount(0);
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
