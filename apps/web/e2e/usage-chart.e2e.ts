import { expect, test } from "./fixtures.ts";

test("Usage shows the last 14 days of model spend above the detail", async ({ page }) => {
	await page.goto("/settings/usage");
	const chart = page.locator('[data-ref="usage-chart"]');
	await expect(chart).toBeVisible();
	await expect(chart.getByRole("img", { name: /Model spend per day/ })).toBeVisible();
	await expect(page.getByText(/on models across \d+ runs?/)).toBeVisible();
	await page.screenshot({ path: "test-results/usage-chart.png" });
});

test("no bar of the chart covers its prices", async ({ page }) => {
	await page.goto("/settings/usage");
	const chart = page.locator('[data-ref="usage-chart"]');
	const price = (await chart.locator(".kb-usage-chart__guide text").last().boundingBox())!;
	const rects = chart.locator("svg rect");
	expect(await rects.count()).toBeGreaterThan(0);
	const ends = await rects.evaluateAll((all) => all.map((rect) => rect.getBoundingClientRect().right));
	expect(Math.max(...ends)).toBeLessThanOrEqual(price.x);
});
