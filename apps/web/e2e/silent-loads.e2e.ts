import type { Page } from "@playwright/test";
import { expect, REAL, test } from "./fixtures.ts";

const refuse = (path: string, route: string, status = 500) =>
	`${path}${path.includes("?") ? "&" : "?"}refuse=${route}:${status}`;

async function ask(page: Page, text: string) {
	const box = page.getByRole("textbox", { name: "Message", exact: true });
	await box.fill(text);
	await box.press("Enter");
}

test.describe("a part of a screen that does not load", () => {
	test.skip(REAL, "the fake backend refuses the read");

	for (const [route, path, said, lie] of [
		["getAccount", "/settings/computer", "Could not load the apps you keep bots out of.", undefined],
		["voiceStatus", "/settings/voice", "Could not load your speech services.", "Add key"],
		["voiceStatus", "/bots/reviewer/library", "Could not load your speech services.", undefined],
		["getTeamLink", "/groups/launch?pane=details", "Could not load whether this group has a link.", "Share a link"],
	] as const)
		test(`says so and offers another try: ${route} at ${path}`, async ({ page }) => {
			await page.goto(refuse(path, route));
			await expect(page.getByText(said).first()).toBeVisible();
			await expect(page.getByRole("button", { name: "Try again" }).first()).toBeVisible();
			if (lie) await expect(page.getByText(lie, { exact: true })).toHaveCount(0);
		});

	test("prepared work that could not load is not called gone", async ({ page }) => {
		await page.goto(refuse("/bots/chief", "getPrepared"));
		await page.getByRole("group", { name: "Prepared work" }).getByRole("button", { name: "Open" }).click();
		const dialog = page.getByRole("dialog");
		await expect(dialog.getByText("Could not load this prepared work.")).toBeVisible();
		await expect(dialog.getByRole("button", { name: "Try again" })).toBeVisible();
		await expect(dialog.getByText("no longer available")).toHaveCount(0);
	});

	test("prepared work that is gone still says so", async ({ page }) => {
		await page.goto(refuse("/bots/chief", "getPrepared", 404));
		await page.getByRole("group", { name: "Prepared work" }).getByRole("button", { name: "Open" }).click();
		await expect(page.getByRole("dialog").getByText("This prepared work is no longer available.")).toBeVisible();
	});
});

test("turning the calendar link off is not shown as an error", async ({ page }) => {
	test.skip(REAL, "the account keeps the link");
	await page.goto("/routines");
	await page.getByRole("button", { name: "Subscribe" }).click();
	await page.getByRole("button", { name: "Make a calendar link" }).click();
	await page.getByRole("button", { name: "Turn off" }).click();
	const toast = page.locator("[data-sileo-toast]").filter({ hasText: "The calendar link is off" });
	await expect(toast).toBeVisible();
	await expect(toast).toHaveAttribute("data-state", "success");
});

test.describe("a slow answer", () => {
	test.skip(REAL, "the fake backend answers late");

	test("a login card sends one answer and says it is sending", async ({ page }) => {
		await page.goto("/bots/reviewer?slow=answerSecretRequest:1200");
		await ask(page, "Ask me for the login");
		const card = page.getByRole("group", { name: "Sign in to example.com" });
		await card.getByRole("textbox", { name: "Password" }).fill("open sesame");
		await card.getByRole("button", { name: "Sign in", exact: true }).click();
		await expect(card.getByRole("button", { name: "Sending…" })).toBeDisabled();
		for (const name of ["Dismiss", "I'll sign in myself", "Work account"])
			await expect(card.getByRole("button", { name })).toBeDisabled();
		await expect(card.getByText("Saved to your vault")).toBeVisible();
	});

	test("Duplicate makes one copy and says it is working", async ({ page }) => {
		await page.goto("/bots/reviewer?slow=duplicateBot:1500");
		const actions = page.locator(".kb-sidebar").getByRole("button", { name: "Reviewer actions", exact: true });
		await actions.press("Enter");
		await page.getByRole("menuitem", { name: "Duplicate" }).click();
		await actions.press("Enter");
		await expect(page.getByRole("menuitem", { name: "Duplicating…" })).toBeDisabled();
		await page.keyboard.press("Escape");
		await expect(page.locator(".kb-sidebar").getByRole("button", { name: /^Reviewer .+ actions$/ })).toHaveCount(1);
	});
});

test("a login card keeps what was typed when the answer is refused", async ({ page }) => {
	test.skip(REAL, "the fake backend refuses the answer");
	await page.goto(refuse("/bots/reviewer", "answerSecretRequest"));
	await ask(page, "Ask me for the login");
	const card = page.getByRole("group", { name: "Sign in to example.com" });
	await card.getByRole("textbox", { name: "Password" }).fill("open sesame");
	await card.getByRole("button", { name: "Sign in", exact: true }).click();
	await expect(page.getByText("Refused for this test.", { exact: true })).toBeVisible();
	await expect(card.getByRole("textbox", { name: "Password" })).toHaveValue("open sesame");
	await expect(card.getByRole("button", { name: "Sign in", exact: true })).toBeEnabled();
});

test("a copy that is refused says so", async ({ page }) => {
	test.skip(REAL, "the fake backend refuses the copy");
	await page.goto(refuse("/bots/reviewer", "duplicateBot"));
	await page.locator(".kb-sidebar").getByRole("button", { name: "Reviewer actions", exact: true }).press("Enter");
	await page.getByRole("menuitem", { name: "Duplicate" }).click();
	await expect(page.getByText("Couldn't duplicate Reviewer", { exact: true })).toBeVisible();
});

test.describe("a view over the chat takes the keyboard and gives it back", () => {
	test.skip(REAL, "the fake backend has the pages and the computer");

	test("the full-screen computer", async ({ page }) => {
		await page.goto("/bots/reviewer/computer");
		const opener = page.getByRole("button", { name: "Open computer" });
		await opener.press("Enter");
		const view = page.getByRole("dialog", { name: "Reviewer's screen" });
		await expect(view).toBeFocused();
		await view.getByRole("button", { name: "Exit fullscreen" }).press("Enter");
		await expect(view).toHaveCount(0);
		await expect(opener).toBeFocused();
	});

	test("a page opened from the pane", async ({ page }) => {
		await page.goto("/bots/reviewer/library");
		const opener = page.locator(".kb-library__item").filter({ hasText: "Roadmap" });
		await opener.press("Enter");
		await expect(page.getByRole("dialog", { name: "Roadmap" })).toBeFocused();
		await page.keyboard.press("Escape");
		await expect(opener).toBeFocused();
	});

	test("a page opened from a card in the chat, which is drawn again", async ({ page }) => {
		await page.goto("/bots/reviewer");
		await ask(page, "Show me the roadmap");
		const opener = page.getByRole("button", { name: "Open Roadmap" });
		await opener.press("Enter");
		await expect(page.getByRole("dialog", { name: "Roadmap" })).toBeFocused();
		await page.keyboard.press("Escape");
		await expect(opener).toBeFocused();
	});
});
