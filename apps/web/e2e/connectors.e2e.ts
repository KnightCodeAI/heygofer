import { expect, test } from "./fixtures.ts";
import { compareToReference } from "./reference/compare.ts";
test("catalog shows apps without source labels and connects with skills", async ({ page }) => {
	await page.goto("/connectors");
	await expect(page.getByRole("main")).not.toContainText(/Claude|xAI|Anthropic|Composio|marketplace/i);
	await page.getByRole("link", { name: "Gmail" }).click();
	await page.getByRole("button", { name: "Connect" }).click();
	await expect(page.getByRole("checkbox", { name: /Add Gmail's skills/ })).toBeChecked();
	await page.getByRole("textbox", { name: "Usage note" }).fill("x".repeat(501));
	await expect(page.getByText("500 characters")).toBeVisible();
});
test("a server that registers no apps asks for the client ID it issued, then connects", async ({ page }) => {
	await page.goto("/connectors");
	await page.getByRole("button", { name: "Add your own" }).click();
	const form = page.getByRole("dialog", { name: "Add your own server" });
	await form.getByLabel("Server address").fill("https://no-registration.example/mcp");
	await form.getByLabel("Server name").fill("Team hub");
	await form.getByLabel("Sign-in").click();
	await page.getByRole("option", { name: "OAuth" }).click();
	await form.getByRole("button", { name: "Add server" }).click();
	await expect(page.getByRole("heading", { name: "Team hub" })).toBeVisible();
	await expect(page.getByLabel("Client ID")).toBeHidden();
	await page.getByRole("button", { name: "Connect Team hub" }).click();
	await expect(page.getByRole("alert")).toContainText("Add a client ID from its developer settings");
	await expect(page.getByRole("alert")).toBeInViewport();
	await expect(page.getByText("https://app.example/api/mcp/callback")).toBeVisible();
	await page.getByLabel("Client ID").fill("mistyped");
	await page.getByLabel("Client ID").fill("");
	await page.getByLabel("Client ID").pressSequentially("issued-9");
	await expect(page.getByLabel("Client ID")).toHaveValue("issued-9");
	await page.getByRole("button", { name: "Connect Team hub" }).click();
	await expect(page.getByRole("button", { name: "Disconnect" })).toBeVisible();
	await expect(page.locator("[data-ref=server-health]")).toContainText("Working · ");
	await page.getByRole("button", { name: "Disconnect" }).click();
	await expect(
		page.getByRole("status").filter({ hasText: "remove its access in Team hub's settings" }),
	).toBeAttached();
	await page.getByText("Got it", { exact: true }).click();
	await expect(page.getByText("Got it", { exact: true })).toBeHidden();
	await expect(page.getByRole("button", { name: "Connect Team hub" }).or(page.getByRole("button", { name: "Connect", exact: true }))).toBeVisible();
});
for (const screen of ["catalog", "connector", "skills"])
	test(`${screen} matches the reference`, async ({ page }) => compareToReference(page, screen));
