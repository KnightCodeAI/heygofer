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
	await expect(page.getByRole("status").filter({ hasText: "Gmail needs you to sign in again" })).toBeVisible();
	await page.getByRole("button", { name: "Reconnect", exact: true }).click();
	await expect(page.getByRole("checkbox", { name: /Add Gmail's skills/ })).not.toBeChecked();
});
