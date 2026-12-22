import { expect, REAL, test } from "./fixtures.ts";
import { compareToReference } from "./reference/compare.ts";
test("create from a template, import a recipe, and export it again", async ({ page }) => {
	await page.goto("/new");
	await page.getByRole("tab", { name: "Templates" }).click();
	await expect(page.getByRole("listitem")).toHaveCount(44);
	await page.getByRole("button", { name: "Import an agent" }).click();
	await page.getByRole("textbox", { name: "Paste" }).fill(
		JSON.stringify({
			profile: { name: "X", description: "d" },
			memory: [{ content: "likes tea" }],
			skills: [{ name: "setup", description: "d", content: "c" }],
			routines: [{ name: "daily", slug: "daily", description: "d", content: "p" }],
			plugins: [],
			gettingStarted: { skill: "setup" },
		}),
	);
	await expect(page.getByRole("checkbox", { name: /likes tea/ })).not.toBeChecked();
	await expect(page.getByRole("checkbox", { name: /daily/ })).not.toBeChecked();
	await expect(page.getByRole("checkbox", { name: /Run setup/ })).not.toBeChecked();
	await page.getByRole("button", { name: "Create bot" }).click();
	await expect(page.getByRole("button", { name: "Run setup" })).toBeVisible();
	await expect(page.getByTestId("streaming")).toHaveCount(0);
});
test("an imported recipe keeps its skill's good files and says which it left out", async ({ page }) => {
	test.skip(!REAL, "the fake backend does not check skill files; the real one does");
	await page.goto("/new");
	await page.getByRole("tab", { name: "Templates" }).click();
	await page.getByRole("button", { name: "Import an agent" }).click();
	await page.getByRole("textbox", { name: "Paste" }).fill(
		JSON.stringify({
			profile: { name: "Filer", description: "Fills the weekly form." },
			memory: [],
			skills: [
				{
					name: "Fill forms",
					description: "Fills the weekly form",
					content: "1. Open the form.",
					files: [
						{ path: "references/form.md", content: "The form fields." },
						{ path: "../outside.md", content: "escapes the folder" },
					],
				},
			],
			routines: [],
			plugins: [],
		}),
	);
	await page.getByRole("button", { name: "Create bot" }).click();
	await expect(page.getByText("Some skill files were left out", { exact: true })).toBeVisible();
	await expect(page.getByRole("status").filter({ hasText: "Some skill files were left out" })).toContainText(
		/Fill forms: "\.\.\/outside\.md" is not a path inside the skill's folder/,
	);
});
test("model picker lists models from the API only", async ({ page }) => {
	await page.goto("/bots/reviewer?pane=details");
	await page.getByRole("combobox", { name: "Model" }).click();
	await expect(page.getByRole("option")).not.toHaveCount(0);
});
test("bot settings open from the row menu in the panel's Advanced tab, a page per setting", async ({ page }) => {
	await page.goto("/bots/reviewer");
	await page
		.getByRole("button", { name: /actions$/ })
		.first()
		.click();
	await page.getByRole("menuitem", { name: "Settings" }).click();
	const pane = page.getByRole("complementary", { name: "Conversation details" });
	await expect(pane.getByRole("tab", { name: "Advanced" })).toHaveAttribute("aria-selected", "true");
	await pane.getByRole("combobox", { name: "Notifications" }).click();
	await page.getByRole("option", { name: "Never" }).click();
	await expect(pane.getByRole("combobox", { name: "Notifications" })).toHaveText(/Never/);
	await pane.getByRole("button", { name: /^Instructions/ }).click();
	await pane.getByRole("textbox", { name: "Instructions" }).fill("Review carefully");
	await pane.getByRole("button", { name: "Save instructions" }).click();
	await pane.getByRole("button", { name: "History" }).click();
	await expect(pane.getByRole("list", { name: "Instruction versions" })).toContainText("Review carefully");
});
for (const screen of ["bot-create", "templates", "bot-settings", "memory"])
	test(`${screen} matches the reference`, async ({ page }) => compareToReference(page, screen));

test("adds the other knowledge files when one cannot be read, and names the one it left out", async ({ page }) => {
	test.skip(REAL, "the unreadable file is made here");
	await page.addInitScript(() => {
		const read = Blob.prototype.arrayBuffer;
		Blob.prototype.arrayBuffer = function () {
			return this instanceof File && this.name === "moved.txt" ? Promise.reject(new DOMException("gone", "NotReadableError")) : read.call(this);
		};
	});
	await page.goto("/bots/analyst?pane=details");
	const pane = page.getByRole("complementary", { name: "Conversation details" });
	await pane.getByRole("tab", { name: "Advanced" }).click();
	await pane.getByRole("button", { name: /^Knowledge files/ }).click();
	const files = ["prices.txt", "moved.txt", "terms.txt"].map((name) => ({ name, mimeType: "text/plain", buffer: Buffer.from(name) }));
	await page.locator(".kb-knowledge input[type=file]").setInputFiles(files);
	const listed = page.getByRole("list", { name: "Knowledge files" });
	await expect(listed.getByText("prices.txt")).toBeVisible();
	await expect(listed.getByText("terms.txt")).toBeVisible();
	await expect(listed.getByText("moved.txt")).toHaveCount(0);
	await expect(page.locator("[data-sileo-toast]")).toContainText("moved.txt was not added");
	await expect(page.locator("[data-sileo-toast]")).toContainText("It may have moved since you picked it");
});

test("stops adding knowledge files when the server does not take any, and names every one left out", async ({ page }) => {
	test.skip(REAL, "the refusal is made here");
	await page.goto("/bots/analyst?pane=details&refuse=uploadFile");
	const pane = page.getByRole("complementary", { name: "Conversation details" });
	await pane.getByRole("tab", { name: "Advanced" }).click();
	await pane.getByRole("button", { name: /^Knowledge files/ }).click();
	const files = ["prices.txt", "terms.txt"].map((name) => ({ name, mimeType: "text/plain", buffer: Buffer.from(name) }));
	await page.locator(".kb-knowledge input[type=file]").setInputFiles(files);
	const toast = page.locator("[data-sileo-toast]");
	await expect(toast).toContainText("None of the 2 files were added");
	await expect(toast).toContainText("prices.txt, terms.txt:");
});
