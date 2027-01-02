import { defaultSeed } from "@heygofer/protocol";
import { expect, test } from "./fixtures.ts";

test("an app whose sign-in ended waits in the Inbox and one press opens the app", async ({ page }) => {
	const seed = defaultSeed();
	const gmail = seed.catalog.find((entry) => entry.id === "gmail")!;
	gmail.connection = { status: "reconnect", connectedAt: Date.now() };
	seed.inbox = [
		{
			id: "in-app",
			kind: "review",
			botId: "account",
			title: "Reconnect Gmail",
			detail: "Its sign-in ended.",
			entryId: "app:gmail",
			createdAt: Date.now(),
			pinned: false,
			done: false,
			read: false,
		},
	];
	await page.route("**/__seed/ended.json", (route) => route.fulfill({ json: seed }));
	await page.goto("/inbox?seed=ended");
	await expect(page.getByRole("button", { name: "Connect apps", exact: true })).toHaveAccessibleDescription(/needs? attention/);
	const account = page.getByRole("region", { name: "Your account" });
	await expect(account).toContainText("Reconnect Gmail");
	await account.getByRole("button", { name: "Reconnect", exact: true }).click();
	await expect(page).toHaveURL(/\/connectors\/gmail/);
	await expect(page.getByRole("status").filter({ hasText: "Sign in to Gmail before bots can use it" })).toBeVisible();
	await page.getByRole("button", { name: "Reconnect", exact: true }).click();
	await expect(page.getByRole("checkbox", { name: /Add Gmail's skills/ })).not.toBeChecked();
});

test("Connect apps has no red dot for an app that no message in the Inbox speaks of", async ({ page }) => {
	const seed = defaultSeed();
	seed.catalog.find((entry) => entry.id === "gmail")!.connection = { status: "reconnect", connectedAt: Date.now(), pending: true };
	seed.inbox = [];
	await page.route("**/__seed/unfinished.json", (route) => route.fulfill({ json: seed }));
	const inbox = page.waitForResponse("**/__seed/unfinished.json");
	await page.goto("/inbox?seed=unfinished");
	await inbox;
	const apps = page.getByRole("button", { name: "Connect apps", exact: true });
	await expect(apps).toBeVisible();
	await expect(page.locator(".kb-row").first()).toBeVisible();
	await page.waitForTimeout(500);
	await expect(apps).not.toHaveAccessibleDescription(/needs? attention/);
});
