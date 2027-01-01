import { expect, REAL, test } from "./fixtures.ts";

test.describe("billing", () => {
	test.skip(REAL, "the fake backend holds the plan");

	test("cancelling a trial asks first, and says what ends and when", async ({ page }) => {
		await page.goto("/settings/billing");
		const cancel = page.getByRole("button", { name: "Cancel plan" });
		await cancel.click();
		const ask = page.getByRole("dialog", { name: "Cancel your trial?" });
		await expect(ask).toContainText(/You keep it until \w{3}, \w{3} \d+/);
		await expect(ask).toContainText("routines and your bots' computer stop");
		await expect(ask.getByRole("button", { name: "Keep trial" })).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(ask).toHaveCount(0);
		await cancel.click();
		await ask.getByRole("button", { name: "Cancel trial" }).click();
		await expect(page.getByText(/^Cancelled\. It ends on/)).toBeVisible();
		await expect(cancel).toHaveCount(0);
	});

	test("the payment page opens within the press, and is pointed at its address later", async ({ page }) => {
		await page.goto("/settings/billing?slow=topUp:1500");
		const add = page.getByRole("button", { name: "Add credits" });
		await expect(add).toBeEnabled();
		const opened = page.waitForEvent("popup", { timeout: 1000 });
		await add.click();
		const payment = await opened;
		await expect(page.getByRole("button", { name: "Opening…" })).toBeDisabled();
		await expect.poll(() => payment.url()).toContain("/__fake/checkout?amount=15");
		expect(await payment.evaluate(() => window.opener)).toBeNull();
		await expect(add).toBeEnabled();
	});

	test("the empty payment page closes when there is no address, and the reason is said", async ({ page }) => {
		await page.goto("/settings/billing?refuse=topUp:503&slow=topUp:300");
		const opened = page.waitForEvent("popup");
		await page.getByRole("button", { name: "Add credits" }).click();
		const payment = await opened;
		if (!payment.isClosed()) await payment.waitForEvent("close");
		await expect(page.locator(".kb-toast-layer")).not.toBeEmpty();
		await expect(page.getByRole("button", { name: "Add credits" })).toBeEnabled();
	});
});

test.describe("the full-screen computer", () => {
	test.skip(REAL, "the real backend seeds no running computer");

	test("closes on Escape, but not while the bot's screen has the keyboard", async ({ page }) => {
		await page.goto("/bots/reviewer/computer");
		await page.getByRole("button", { name: "Open computer" }).click();
		const view = page.getByRole("dialog");
		await expect(view).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(view).toHaveCount(0);
		await page.getByRole("button", { name: "Open computer" }).click();
		await page.getByRole("button", { name: "Take control" }).click();
		await expect(page.getByText("You're in control")).toBeVisible();
		await page.locator("[data-ref=screen-layer] iframe").focus();
		await page.keyboard.press("Escape");
		await page.waitForTimeout(300);
		await expect(view).toBeVisible();
		await page.getByRole("button", { name: "Return to Reviewer" }).focus();
		await page.keyboard.press("Escape");
		await expect(view).toHaveCount(0);
	});
});

test("a vault item's dialog that is open when the page loads can be read by a screen reader", async ({ page }) => {
	await page.goto("/settings/vault?new=api");
	const editor = page.getByRole("dialog", { name: "New vault item" });
	await expect(editor).toBeVisible();
	await editor.getByRole("textbox", { name: "Name" }).fill("Mine");
	await page.keyboard.press("Escape");
	await page.getByRole("button", { name: "Discard" }).click();
	await expect(editor).toHaveCount(0);
	await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
	await page.keyboard.press("Control+k");
	await expect(page.getByRole("dialog", { name: "Search" })).toBeVisible();
	await expect(page.getByRole("dialog", { name: "Settings" })).toHaveCount(0);
});
