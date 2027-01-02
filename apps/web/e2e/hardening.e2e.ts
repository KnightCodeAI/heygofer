import { expect, REAL, test } from "./fixtures.ts";

test("a bot's computer access can be turned off, with the warning about connector blocks", async ({ page }) => {
	await page.goto("/bots/reviewer/settings");
	await page.getByRole("button", { name: /^Computer/ }).click();
	const access = page.getByRole("switch", { name: "Computer access" });
	await expect(access).toBeChecked();
	await expect(page.getByText(/can do in its browser or shell what a connector's Blocked rules stop/)).toBeVisible();
	await access.click();
	await expect(access).not.toBeChecked();
	await page.getByRole("button", { name: "Back to Advanced" }).click();
	await expect(access).toHaveCount(0);
	await expect(page.getByRole("button", { name: /^Computer\s*Off/ })).toBeVisible();
	await page.getByRole("button", { name: /^Computer/ }).click();
	await expect(page.getByRole("switch", { name: "Computer access" })).not.toBeChecked();
});

test("a draft, its reply and its files stay with their conversation", async ({ page }) => {
	await page.goto("/bots/reviewer");
	const box = page.getByRole("textbox", { name: "Message" });
	await box.fill("only for the reviewer");
	await page.getByRole("navigation", { name: "Bots" }).getByRole("link", { name: "Inbox", exact: true }).click();
	await expect(page).toHaveURL(/\/bots\/inbox$/);
	await expect(page.getByRole("textbox", { name: "Message" })).toHaveValue("");
});

test("an archived bot stays findable after the list reloads", async ({ page }) => {
	await page.goto("/bots/inbox");
	const nav = page.getByRole("navigation", { name: "Bots" });
	await nav.getByRole("link", { name: "Social" }).hover();
	await nav.getByRole("button", { name: "Social actions" }).click();
	await page.getByRole("menuitem", { name: "Archive" }).click();
	await expect(nav.getByRole("link", { name: "Social" })).toHaveCount(0);
	await nav.getByRole("link", { name: "Inbox", exact: true }).hover();
	await nav.getByRole("button", { name: "Inbox actions" }).click();
	await page.getByRole("menuitem", { name: "Duplicate" }).click();
	await page.getByRole("button", { name: "More", exact: true }).click();
	await page.getByRole("menuitem", { name: "Archived bots" }).click();
	await expect(nav.getByRole("link", { name: "Social" })).toHaveCount(1);
});

test("discarding a recording mid-way stops it and hands control back", async ({ page }) => {
	test.skip(REAL, "the real backend seeds no running computer and serves no fake screen viewer");
	await page.goto("/bots/reviewer/computer?teach=1");
	await page.getByRole("button", { name: "Start recording" }).click();
	await expect(page.getByText("You're in control")).toBeVisible();
	await page.getByRole("button", { name: "Discard recording" }).click();
	await expect(page.getByText("You're in control")).toHaveCount(0);
	await expect(page.getByText("Watching")).toBeVisible();
	await expect(page.getByText("export-weekly-list")).toHaveCount(0);
});

test("a link to an entry opens the chat at that entry", async ({ page }) => {
	await page.setViewportSize({ width: 1280, height: 420 });
	await page.goto("/bots/reviewer?pane=closed");
	const first = page.locator("[data-entry]").first();
	await expect(first).toBeAttached();
	const id = await first.getAttribute("data-entry");
	await expect(first).not.toBeInViewport();
	await page.goto(`/bots/reviewer?pane=closed&entry=${id}`);
	const target = page.locator(`[data-entry="${id}"]`).first();
	await expect(target).toBeInViewport();
	await expect(target).toHaveAttribute("data-highlighted", "");
});

test("Log out ends the session on the server and leaves the app", async ({ page }) => {
	await page.goto("/bots/reviewer");
	const signOut = page.waitForRequest((request) => request.url().endsWith("/auth/sign-out") && request.method() === "POST");
	await page.getByRole("button", { name: "Open account menu" }).click();
	await page.getByRole("menuitem", { name: "Log out" }).click();
	await signOut;
	await expect(page).toHaveURL(/\/$/);
});
