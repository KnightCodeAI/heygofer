import type { Page } from "@playwright/test";
import { defaultSeed, type FileRef } from "@heygofer/protocol";
import { expect, test } from "./fixtures.ts";

const file = (index: number): FileRef => ({
	id: `f-${index}`,
	name: `export-${index}.csv`,
	size: 20,
	mime: "text/csv",
	kind: "bot-output",
	botId: "reviewer",
	createdAt: Date.now() - index * 1_000,
});

async function openLibrary(page: Page, files: FileRef[]): Promise<void> {
	const seed = defaultSeed();
	await page.route("**/__seed/files.json", (route) => route.fulfill({ json: { ...seed, files, pages: [] } }));
	await page.goto("/bots/reviewer?seed=files");
	await page.getByRole("button", { name: "View conversation details" }).first().click();
	await page.getByRole("tab", { name: "Advanced" }).click();
}

test("a file says it is loading, says when it could not load, and loads on the next try", async ({ page }) => {
	const answer = Promise.withResolvers<void>();
	let tries = 0;
	await page.route("**/__fake/files/**", async (route) => {
		tries++;
		if (tries > 1) return route.fulfill({ contentType: "text/csv", body: "berth,price\nA,12\n" });
		await answer.promise;
		return route.fulfill({ status: 503, body: "" });
	});
	await openLibrary(page, [file(1)]);
	await page.getByRole("button", { name: "export-1.csv", exact: true }).click();
	const preview = page.getByRole("dialog", { name: "export-1.csv" });
	await expect(preview.getByRole("status")).toHaveText("Loading…");
	await expect(preview).not.toContainText("No preview");
	answer.resolve();
	await expect(preview.getByRole("alert")).toContainText("Could not load this file.");
	await expect(preview.getByRole("button", { name: "Download" })).toBeVisible();
	await preview.getByRole("button", { name: "Try again" }).click();
	await expect(preview).toContainText("berth,price");
});

test("a huge file shows its start and says so, and one Escape closes it", async ({ page }) => {
	const body = "2026-12-01,berth A,12.50,paid,harbour master\n".repeat(100_000);
	await page.route("**/__fake/files/**", (route) => route.fulfill({ contentType: "text/csv", body }));
	await openLibrary(page, [file(1)]);
	const row = page.getByRole("button", { name: "export-1.csv", exact: true });
	await row.hover();
	await expect(page.locator(".kb-library-card")).toBeVisible();
	await row.click();
	const preview = page.getByRole("dialog", { name: "export-1.csv" });
	await expect(preview.getByText("Only the start is shown. Download the file to see the rest.")).toBeVisible();
	expect((await preview.locator("pre").textContent())!.length).toBeLessThan(250_000);
	await expect(page.locator(".kb-library-card")).toHaveCount(0);
	await page.keyboard.press("Escape");
	await expect(preview).toHaveCount(0);
});

test("the last of many files is one press away, and the keyboard stays in the list", async ({ page }) => {
	await openLibrary(
		page,
		Array.from({ length: 28 }, (_, index) => file(index + 1)),
	);
	const more = page.getByRole("button", { name: "Show more" });
	await more.focus();
	await page.keyboard.press("Enter");
	await expect(page.getByRole("button", { name: "export-28.csv", exact: true })).toBeVisible();
	await expect(more).toHaveCount(0);
	await expect(page.getByRole("button", { name: "export-6.csv", exact: true })).toBeFocused();
});

test("a page can be saved and shared from its own screen, on a phone too", async ({ page, context }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto("/pages/roadmap");
	await expect(page.getByText(/PDF/)).toHaveCount(0);
	const saved = page.waitForEvent("download");
	await page.getByRole("button", { name: "Export as Markdown" }).click();
	expect((await saved).url()).toContain("/__fake/files/");
	expect(context.pages()).toHaveLength(1);
	await page.getByRole("button", { name: "Share", exact: true }).click();
	const box = (await page.locator(".kb-share").boundingBox())!;
	expect(box.x).toBeGreaterThanOrEqual(0);
	expect(box.x + box.width).toBeLessThanOrEqual(390);
	await page.screenshot({ path: "test-results/share-page-phone.png" });
});
