import { defaultSeed } from "@heygofer/protocol";
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";

const LONG = "Compare every supplier's prices with last week and write down what changed for the whole team";

async function open(page: Page, path: string) {
	const now = new Date();
	const day = new Date(now.getFullYear(), now.getMonth() + 1, 10, 9).getTime();
	const seed = defaultSeed();
	const base = seed.routines.find((routine) => routine.id === "rt-ci")!;
	seed.routines = Array.from({ length: 26 }, (_, index) => ({
		...base,
		id: `rt-many-${index}`,
		name: index === 0 ? LONG : `Price watch ${index}`,
		nextRunAt: day + index * 60_000,
	}));
	const name = `many-${Array.from({ length: 8 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("")}`;
	await page.route(`**/__seed/${name}.json`, (route) => route.fulfill({ json: seed }));
	await page.goto(`${path}?seed=${name}`);
}

test("a day with many routines keeps its number inside its own cell on a phone", async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await open(page, "/routines");
	await page.getByRole("button", { name: "Next month" }).click();
	const more = page.locator(".kb-calendar__more").first();
	await expect(more).toBeVisible();
	const cell = page.locator(".kb-calendar__cell").filter({ has: more });
	const outer = (await cell.boundingBox())!;
	for (const part of [more, cell.locator(".kb-calendar__num")]) {
		const inner = (await part.boundingBox())!;
		expect(inner.x).toBeGreaterThanOrEqual(outer.x);
		expect(inner.x + inner.width).toBeLessThanOrEqual(outer.x + outer.width);
		expect(inner.y).toBeGreaterThanOrEqual(outer.y);
		expect(inner.y + inner.height).toBeLessThanOrEqual(outer.y + outer.height);
	}
	const dots = await cell.locator(".kb-calendar__dots > *").count();
	await expect(more).toHaveText(`+${26 - (dots - 1)}`);
});

test("a long routine name in a day's list ends in an ellipsis", async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await open(page, "/routines");
	await page.getByRole("button", { name: "Next month" }).click();
	await page.locator(".kb-calendar__cell").filter({ has: page.locator(".kb-calendar__more") }).first().click();
	const name = page.locator(".kb-calendar__run .kb-calendar__name", { hasText: LONG });
	await expect(name).toBeVisible();
	const shown = await name.evaluate((element) => ({
		cut: element.scrollWidth > element.clientWidth,
		display: getComputedStyle(element).display,
		end: getComputedStyle(element).textOverflow,
	}));
	expect(shown).toEqual({ cut: true, display: "block", end: "ellipsis" });
});

test("Search finds a routine by its name and opens it", async ({ page }) => {
	await open(page, "/bots/inbox");
	await expect(page.getByRole("textbox", { name: /message/i }).first()).toBeVisible();
	await page.keyboard.press("ControlOrMeta+k");
	await page.getByRole("combobox", { name: "Search" }).fill("price watch 17");
	const found = page.getByRole("option", { name: /Price watch 17/ });
	await expect(found).toContainText("Reviewer");
	await found.click();
	await expect(page).toHaveURL(/\/bots\/reviewer\/routines\/rt-many-17/);
	await expect(page.getByRole("dialog").getByRole("textbox", { name: "Name" })).toHaveValue("Price watch 17");
});

test("Search takes the owner to the routines, like to the other lists", async ({ page }) => {
	await open(page, "/bots/inbox");
	await expect(page.getByRole("textbox", { name: /message/i }).first()).toBeVisible();
	await page.keyboard.press("ControlOrMeta+k");
	await page.getByRole("combobox", { name: "Search" }).fill("routines");
	await page.getByRole("option", { name: "Routines Go to" }).click();
	await expect(page).toHaveURL(/\/routines$/);
});
