import { expect, REAL, test } from "./fixtures.ts";

test.skip(REAL, "the fake backend holds the pinned bot");

test("a right-click that opens the menu on the press does not choose the item under the pointer on the release", async ({ page }) => {
	await page.goto("/bots/analyst?pane=closed");
	const tile = page.locator(".kb-pin-tile", { hasText: "Reviewer" });
	await tile.hover();
	const at = (await tile.boundingBox())!;
	await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
	await page.mouse.down({ button: "right" });
	await tile.dispatchEvent("contextmenu", { button: 2 });
	const menu = page.getByRole("menu");
	await expect(menu).toBeVisible();
	const unpin = (await page.getByRole("menuitem", { name: "Unpin" }).boundingBox())!;
	await page.mouse.move(unpin.x + unpin.width / 2, unpin.y + unpin.height / 2);
	await page.mouse.up({ button: "right" });
	await page.waitForTimeout(400);
	await expect(menu).toBeVisible();
	await expect(tile).toHaveCount(1);
	await page.getByRole("menuitem", { name: "Unpin" }).click();
	await expect(menu).toHaveCount(0);
	await expect(tile).toHaveCount(0);
});
