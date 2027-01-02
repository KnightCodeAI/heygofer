import { expect, REAL, test } from "./fixtures.ts";
import { apiOf, script, until } from "./stop-helpers.ts";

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

	for (const action of ["Quote", "Reply"] as const) {
		test(`a message sent with a ${action.toLowerCase()} shows it while the server has not answered`, async ({ page }) => {
			await page.goto("/bots/reviewer?pane=closed&refuse=submit:4500");
			const message = page.locator('[data-entry="r2"]');
			await message.hover();
			if (action === "Reply") await message.getByRole("button", { name: "Reply to Reviewer message" }).click();
			else {
				await message.getByRole("button", { name: "More message actions" }).click();
				await page.getByRole("menuitem", { name: "Quote", exact: true }).click();
			}
			const words = ((await message.locator(".kb-prose").first().textContent()) ?? "").trim().slice(0, 30);
			const field = page.getByRole("textbox", { name: "Message" });
			await field.fill("What does this mean?");
			await field.press("Enter");
			const sent = page.locator('[data-entry^="pending:"]');
			await expect(sent).toContainText("What does this mean?");
			await expect(sent.locator(action === "Reply" ? '[data-ref="reply-quote"]' : "blockquote")).toContainText(words);
		});
	}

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

test("a message that waits for a busy bot stays shown, also after the chat was cleared on another device", async ({ context, page }) => {
	test.skip(!REAL, "only the real backend keeps a message waiting until the bot takes it");
	const api = apiOf(context.request);
	const idle = () => until(async () => !(await api.getHistory({ botId: "reviewer", limit: 500 })).running, "the bot to finish");
	const work = (text: string, delay: number) => ({ text, delay });
	await page.addInitScript(() => localStorage.setItem("kb.prefs", JSON.stringify({ waitWhileBusy: true })));
	await page.goto("/bots/reviewer?pane=closed");
	const box = page.getByRole("textbox", { name: /Message/ });
	const bubble = (text: string) => page.locator(".kb-bubble", { hasText: text });
	const open = (name: string) => page.getByRole("link", { name: new RegExp(`^${name}`) }).first().click();
	const send = async (text: string) => {
		await box.fill(text);
		await box.press("Enter");
		await expect(bubble(text)).toHaveCount(1);
	};
	const staysShown = async (texts: string[]) => {
		await page.waitForTimeout(2_000);
		for (const text of texts) await expect(bubble(text)).toHaveCount(1, { timeout: 1 });
	};

	await script(context.request, { Reviewer: [work("First round done.", 12_000), work("Second round done.", 1_000)] });
	await send("Start the review");
	await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
	await send("Then read the tests");
	await open("Analyst");
	await expect(page).toHaveURL(/analyst/);
	await open("Reviewer");
	await send("And the docs");
	await staysShown(["Start the review", "Then read the tests", "And the docs"]);
	await open("Analyst");
	await expect(page).toHaveURL(/analyst/);
	await expect.poll(async () => (await api.getHistory({ botId: "reviewer", limit: 500 })).entries.some((entry) => entry.kind === "message" && entry.text === "And the docs"), { timeout: 60_000 }).toBe(true);
	await idle();
	const botCloses = 15_000;
	await page.waitForTimeout(botCloses);

	await api.clearConversation({ botId: "reviewer" });
	const otherDevice = await context.newPage();
	await otherDevice.goto("/bots/reviewer?pane=closed");
	await expect(otherDevice.getByRole("textbox", { name: /Message/ })).toBeVisible();
	await otherDevice.waitForTimeout(3_000);
	await expect(otherDevice.locator(".kb-bubble", { hasText: "And the docs" })).toHaveCount(0);
	await script(context.request, { Reviewer: [work("Third round done.", 14_000), work("Fourth round done.", 1_000)] });
	await otherDevice.getByRole("textbox", { name: /Message/ }).fill("Asked on the other device");
	await otherDevice.getByRole("textbox", { name: /Message/ }).press("Enter");
	await expect(otherDevice.getByRole("button", { name: "Stop", exact: true })).toBeVisible();

	await open("Reviewer");
	await staysShown(["Asked on the other device"]);
	for (const answered of ["Then read the tests", "And the docs"]) await expect(bubble(answered)).toHaveCount(0, { timeout: 1 });
	await send("Then the last part");
	await staysShown(["Asked on the other device", "Then the last part"]);
	await expect(bubble("Fourth round done.")).toBeVisible({ timeout: 60_000 });
	await staysShown(["Asked on the other device", "Then the last part"]);
});

test("Stop puts the messages that still waited back in the box, and the bot never answers them", async ({ context, page }) => {
	test.skip(!REAL, "only the real backend keeps a message waiting until the bot takes it");
	await page.addInitScript(() => localStorage.setItem("kb.prefs", JSON.stringify({ waitWhileBusy: true })));
	await page.goto("/bots/reviewer?pane=closed");
	const box = page.getByRole("textbox", { name: /Message/ });
	const bubble = (text: string) => page.locator(".kb-bubble", { hasText: text });
	const stop = page.getByRole("button", { name: "Stop", exact: true });
	await script(context.request, { Reviewer: [{ text: "First round done.", delay: 20_000 }] });
	for (const text of ["Start the review", "Then read the tests", "And the docs"]) {
		await box.fill(text);
		await box.press("Enter");
		await expect(bubble(text)).toHaveCount(1);
		await expect(stop.first()).toBeVisible();
	}
	await page.waitForTimeout(1_000);
	await stop.first().click();
	await expect(box).toHaveValue("Then read the tests\nAnd the docs");
	await expect(page.getByText("Stopped before reading “Then read the tests” and “And the docs”.")).toBeVisible();
	await expect(stop).toHaveCount(0);
	await page.waitForTimeout(5_000);
	for (const gone of ["Then read the tests", "And the docs"]) await expect(bubble(gone)).toHaveCount(0, { timeout: 1 });
	await expect(bubble("Start the review")).toHaveCount(1);
});
