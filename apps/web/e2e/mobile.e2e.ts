import { devices } from "@playwright/test";
import { expect, test } from "./fixtures.ts";
// The iPhone 15 profile in Chromium: Playwright's WebKit on Windows folds the display's scaling into the phone window
// (innerWidth 355 against a 393 px layout viewport, even on a blank page), so every page would "scroll" there.
test.use({ ...devices["iPhone 15"], defaultBrowserType: "chromium" });
test("phone layout has no horizontal scroll and is installable", async ({ page }) => {
	await page.goto("/");
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
	await expect(page.locator('link[rel="manifest"]')).toHaveCount(1);
	await page.goto("/bots/reviewer");
	await expect(page.getByRole("textbox", { name: "Message" })).toBeInViewport();
	await expect(page.getByRole("log").getByText("I left both as review comments.")).toBeVisible();
	await expect(page).toHaveScreenshot("phone-chat.png");
});

test("phone opens the sidebar as a drawer and details as a sheet", async ({ page }) => {
	await page.goto("/bots/reviewer");
	const sidebar = page.getByRole("navigation", { name: "Bots" });
	await expect(sidebar).toBeHidden();
	await page.getByRole("button", { name: "Menu" }).click();
	await sidebar.getByRole("link", { name: "Inbox", exact: true }).click();
	await expect(page).toHaveURL(/\/bots\/inbox$/);
	await expect(sidebar).toBeHidden();
	const details = page.getByRole("complementary", { name: "Conversation details" });
	await expect(details).toBeHidden();
	await page.getByRole("button", { name: "View conversation details" }).click();
	await expect(details).toBeVisible();
	await details.getByRole("button", { name: "Close" }).click();
	await expect(details).toBeHidden();
	await expect(page.getByRole("textbox", { name: "Message" })).toBeInViewport();
});

test("notifications can be turned on for this device", async ({ page }) => {
	await page.goto("/settings/account");
	await expect(page.getByRole("switch", { name: "Notifications on this device" })).toBeVisible();
});

test("the keyboard keeps the newest message, an open menu and the message box in view", async ({ page }) => {
	const phone = page.viewportSize()!;
	await page.goto("/bots/reviewer");
	const log = page.getByRole("log");
	await expect(log.getByText("I left both as review comments.")).toBeInViewport();
	const below = () => log.evaluate((el) => Math.round(el.scrollHeight - el.scrollTop - el.clientHeight));
	await expect.poll(below).toBe(0);
	const field = page.getByRole("textbox", { name: "Message" });
	await field.fill(Array.from({ length: 12 }, (_, line) => `line ${line}`).join("\n"));
	await page.setViewportSize({ ...phone, height: 420 });
	await expect.poll(below).toBe(0);
	const boxTop = async () => (await page.locator(".kb-composer__frame").boundingBox())!.y;
	const end = async (of: string) => { const box = (await page.locator(of).first().boundingBox())!; return box.y + box.height; };
	const newest = log.locator(".kb-entry").last();
	await expect.poll(async () => { const box = (await newest.boundingBox())!; return box.y + box.height <= (await boxTop()); }).toBe(true);

	await page.setViewportSize({ width: 852, height: 200 });
	await expect.poll(async () => (await boxTop()) - (await end(".kb-toolbar"))).toBeGreaterThan(0);
	await page.locator('.kb-composer input[type="file"]').setInputFiles([{ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("notes") }]);
	await expect(page.getByText("notes.txt")).toHaveCount(1);
	await expect.poll(async () => (await boxTop()) - (await end(".kb-toolbar"))).toBeGreaterThan(0);

	await page.setViewportSize(phone);
	await page.goto("/bots/reviewer");
	await expect.poll(below).toBe(0);
	await log.evaluate((el) => {
		const field = document.createElement("input");
		field.setAttribute("aria-label", "Code in the chat");
		const later = document.createElement("div");
		later.style.height = "330px";
		el.firstElementChild!.append(field, later);
		el.scrollTop = el.scrollHeight;
	});
	const code = page.getByRole("textbox", { name: "Code in the chat" });
	await code.focus();
	await page.setViewportSize({ ...phone, height: 420 });
	await expect.poll(async () => (await code.boundingBox())!.y - (await end(".kb-toolbar"))).toBeGreaterThanOrEqual(0);
	await expect(code).toBeInViewport();

	await page.setViewportSize(phone);
	await page.goto("/bots/reviewer?pane=details");
	await page.getByRole("combobox", { name: "Approvals", exact: true }).click();
	await expect(page.getByRole("listbox")).toBeVisible();
	await page.setViewportSize({ ...phone, height: phone.height - 100 });
	await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
	await expect(page.getByRole("listbox")).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(page.getByRole("listbox")).toBeHidden();
});

test("a field in a popover has text large enough that an iPhone does not zoom into it", async ({ page }) => {
	await page.goto("/bots/reviewer?pane=details");
	await page.getByRole("combobox", { name: "Model", exact: true }).click();
	const search = page.locator(".kb-floating input").first();
	await expect(search).toHaveCSS("font-size", "16px");
});
