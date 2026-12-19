import { expect, REAL, test } from "./fixtures.ts";

test.describe("what is written in a chat stays there", () => {
	test.skip(REAL, "the fake backend holds the chats and the routines");

	test("a message, its file and its reply wait in their own chat while another one is open", async ({ page }) => {
		await page.goto("/bots/reviewer?pane=closed");
		const box = page.getByRole("textbox", { name: /Message/ });
		const open = (name: string) => page.getByRole("link", { name: new RegExp(`^${name}`) }).first().click();
		await page.locator(".kb-bubble", { hasText: "I left both as review comments." }).hover();
		await page.getByRole("button", { name: "Reply" }).last().click();
		await box.fill("Half a thought");
		await page.locator("input[type=file]").first().setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("notes") });
		await open("Analyst");
		await expect(page).toHaveURL(/analyst/);
		await expect(box).toHaveValue("");
		await box.fill("Ask @Rev");
		await open("Reviewer");
		await expect(page).toHaveURL(/reviewer/);
		await expect(box).toHaveValue("Half a thought");
		await expect(page.locator(".kb-composer").getByText("notes.txt")).toBeVisible();
		await expect(page.locator(".kb-composer--replying")).toBeVisible();
		await page.keyboard.press("Tab");
		await box.press("Enter");
		await expect(box).toHaveValue("");
		await open("Analyst");
		await expect(box).toHaveValue("Ask @Rev");
		await expect(page.getByRole("listbox", { name: "Mentions" })).toHaveCount(0);
	});

	test("a message that arrived does not come back once the chat is cleared", async ({ page }) => {
		await page.goto("/bots/reviewer?pane=closed");
		const box = page.getByRole("textbox", { name: /Message/ });
		const bubble = (text: string) => page.locator(".kb-bubble", { hasText: text });
		await box.fill("Before the clear");
		await box.press("Enter");
		await expect(bubble("Before the clear")).toBeVisible();
		await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
		await page.getByRole("link", { name: /^Reviewer/ }).first().hover();
		await page.getByRole("button", { name: "Reviewer actions" }).first().click();
		await page.getByRole("menuitem", { name: "Clear chat…" }).click();
		await page.getByRole("button", { name: "Clear chat" }).click();
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await expect(bubble("Before the clear")).toHaveCount(0);
		await box.fill("After the clear");
		await box.press("Enter");
		await expect(bubble("After the clear")).toHaveCount(1);
		await page.waitForTimeout(1_500);
		await expect(bubble("After the clear")).toHaveCount(1);
	});

	test("a message that waits to go out is still shown after another chat was open", async ({ page }) => {
		await page.goto("/bots/reviewer?pane=closed&refuse=issueTicket:401");
		const box = page.getByRole("textbox", { name: /Message/ });
		await box.fill("Please check the last pull request");
		await box.press("Enter");
		const waiting = page.locator(".kb-bubble", { hasText: "Please check the last pull request" });
		await expect(waiting).toBeVisible();
		await page.getByRole("link", { name: /^Analyst/ }).first().click();
		await expect(page).toHaveURL(/analyst/);
		await expect(waiting).toHaveCount(0);
		await page.getByRole("link", { name: /^Reviewer/ }).first().click();
		await expect(waiting).toBeVisible();
	});

	test("says which file is being sent, and puts the message back in its chat if that fails while another one is open", async ({ page }) => {
		await page.goto("/bots/reviewer?pane=closed&slow=uploadFile:1500&refuse=uploadFile");
		const box = page.getByRole("textbox", { name: /Message/ });
		await box.fill("Read this");
		await page.locator("input[type=file]").first().setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("notes") });
		await box.press("Enter");
		await expect(page.locator('[data-ref="chat-notice"]')).toContainText("Sending notes.txt");
		await page.getByRole("link", { name: /^Analyst/ }).first().click();
		await expect(page).toHaveURL(/analyst/);
		await expect(page.locator('[data-ref="chat-notice"]')).toHaveCount(0);
		await expect(page.locator("[data-sileo-toast]")).toContainText("Refused for this test. Your message is back in the box in Reviewer.");
		await expect(box).toHaveValue("");
		await page.getByRole("link", { name: /^Reviewer/ }).first().click();
		await expect(box).toHaveValue("Read this");
		await expect(page.locator(".kb-composer").getByText("notes.txt")).toBeVisible();
		await expect(page.locator('[data-ref="chat-notice"]')).toHaveCount(0);
	});
});
