import { expect, REAL, test } from "./fixtures.ts";

test.skip(REAL, "the fake backend holds the pinned bot");

for (const [how, button, buttons, key] of [
	["the right button", "right", 2, undefined],
	["Ctrl and the main button, with Ctrl let go first", "left", 1, "Control"],
] as const)
	test(`a menu that opens on the press does not choose the item under the pointer on the release: ${how}`, async ({ page }) => {
		await page.goto("/bots/analyst?pane=closed");
		const tile = page.locator(".kb-pin-tile", { hasText: "Reviewer" });
		await tile.hover();
		const at = (await tile.boundingBox())!;
		await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
		if (key) await page.keyboard.down(key);
		await page.mouse.down({ button });
		await tile.dispatchEvent("contextmenu", { button: button === "right" ? 2 : 0, buttons });
		const menu = page.getByRole("menu");
		await expect(menu).toBeVisible();
		const unpin = (await page.getByRole("menuitem", { name: "Unpin" }).boundingBox())!;
		await page.mouse.move(unpin.x + unpin.width / 2, unpin.y + unpin.height / 2);
		if (key) await page.keyboard.up(key);
		await page.mouse.up({ button });
		await page.waitForTimeout(400);
		await expect(menu).toBeVisible();
		await expect(tile).toHaveCount(1);
		await page.getByRole("menuitem", { name: "Unpin" }).click();
		await expect(menu).toHaveCount(0);
		await expect(tile).toHaveCount(0);
	});

test("a release the page never saw does not cost the next menu its choice", async ({ page }) => {
	await page.goto("/bots/analyst?pane=closed");
	const tile = page.locator(".kb-pin-tile", { hasText: "Reviewer" });
	await tile.dispatchEvent("contextmenu", { button: 2, buttons: 2 });
	await page.evaluate(() => window.dispatchEvent(new Event("blur")));
	const ignored = await page.evaluate(() => !document.body.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true })));
	expect(ignored).toBe(false);
});
