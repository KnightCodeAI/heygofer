import { expect, REAL, test } from "./fixtures.ts";

test("a message sent without a connection goes out from the next page when the tab was closed", async ({ context, page }) => {
	await page.goto("/bots/reviewer?pane=closed&refuse=submit:4000");
	await page.getByRole("textbox", { name: "Message" }).fill("Sent in a tunnel");
	await page.keyboard.press("Enter");
	const said = (from: typeof page) => from.locator(".kb-entry--user").filter({ hasText: "Sent in a tunnel" });
	await expect(said(page)).toBeVisible();
	await page.close();

	const next = await context.newPage();
	await next.goto("/bots/reviewer?pane=closed");
	await expect(said(next)).toHaveCount(1);
	await expect.poll(() => next.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith("kb.unsent")))).toEqual([]);
	await expect(said(next)).toHaveCount(1);
	const other = await context.newPage();
	await other.goto("/bots/inbox?pane=closed");
	await expect(other.getByRole("textbox", { name: "Message" })).toBeVisible();
	await expect(said(other)).toHaveCount(0);
});

test("a message sent before the page ever connected goes out from the next page, before what is written there", async ({ context, page }) => {
	const write = async (on: typeof page, text: string) => {
		await on.getByRole("textbox", { name: "Message" }).fill(text);
		await on.keyboard.press("Enter");
		await expect(on.locator(".kb-entry--user").filter({ hasText: text })).toBeVisible();
	};
	await page.goto("/bots/reviewer?pane=closed&refuse=auth:4000");
	await write(page, "Book the 9:00 train");
	await page.close();

	const next = await context.newPage();
	await next.goto("/bots/reviewer?pane=closed&slow=issueTicket:3000");
	await write(next, "No, book the 11:00");
	const trains = next.locator(".kb-entry--user").filter({ hasText: /train|11:00/ });
	await expect.poll(() => next.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith("kb.unsent")))).toEqual([]);
	await expect(trains).toHaveText([/Book the 9:00 train/, /No, book the 11:00/]);
});

test("a phone shows the whole notice that a message waits for the server", async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto("/bots/reviewer?pane=closed&refuse=auth:4000");
	const notice = page.getByRole("alert").filter({ hasText: "What you send goes once it's back." }).locator(".kb-page-activity__text");
	await expect(notice).toBeVisible({ timeout: 15_000 });
	expect(await notice.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
});

test("a notification opens its chat in the open app and keeps what was being written", async ({ context, page }) => {
	await page.goto("/bots/reviewer?pane=closed");
	const box = page.getByRole("textbox", { name: "Message" });
	await box.fill("half a thought");
	const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
	await page.evaluate(async () => {
		await navigator.serviceWorker.ready;
		if (!navigator.serviceWorker.controller) await new Promise((resolve) => navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true }));
	});
	await worker.evaluate(() => {
		const notification = { close: () => undefined, data: { url: `${self.location.origin}/bots/inbox` } };
		self.dispatchEvent(Object.assign(new Event("notificationclick"), { notification, waitUntil: () => undefined }));
	});
	await expect(page).toHaveURL(/\/bots\/inbox$/);
	await expect(page.getByRole("button", { name: /Inbox/ }).first()).toBeVisible();
	await page.goBack();
	await expect(box).toHaveValue("half a thought");
});

test("a message put back into the box names the file that must be added again", async ({ context, page }) => {
	const file = { name: "report.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF") };
	await page.goto("/bots/reviewer?pane=closed&refuse=submit:20000");
	await page.locator('input[type="file"]').first().setInputFiles(file);
	await page.getByRole("textbox", { name: "Message" }).fill("Read this one");
	await page.keyboard.press("Enter");
	const age = () =>
		page.evaluate(() => {
			const key = Object.keys(localStorage).find((one) => one.startsWith("kb.unsent:"));
			if (!key) return 0;
			const kept = JSON.parse(localStorage.getItem(key)!) as { at: number }[];
			localStorage.setItem(key, JSON.stringify(kept.map((one) => ({ ...one, at: one.at - 25 * 3_600_000 }))));
			return kept.length;
		});
	await expect.poll(age).toBe(1);
	await page.close();

	const next = await context.newPage();
	await next.goto("/bots/reviewer?pane=closed&refuse=submit");
	const box = next.getByRole("textbox", { name: "Message" });
	await expect(box).toHaveValue("Read this one");
	const missing = next.getByTestId("missing-attachment");
	await expect(missing).toContainText("Add again: report.pdf");
	await box.press("Enter");
	await expect(next.locator("[data-sileo-toast]").filter({ hasText: "Your message was not accepted" })).toBeVisible();
	await expect(box).toHaveValue("Read this one");
	await expect(missing).toContainText("Add again: report.pdf");
	await next.locator('input[type="file"]').first().setInputFiles(file);
	await expect(missing).toHaveCount(0);
	await expect(box).toHaveValue("Read this one");
});

test("a message from days ago stays in the box when a new one is sent before the page connects", async ({ context, page }) => {
	await page.goto("/bots/reviewer?pane=closed&refuse=submit:20000");
	await page.getByRole("textbox", { name: "Message" }).fill("Book the 9:00 train");
	await page.keyboard.press("Enter");
	const age = () =>
		page.evaluate(() => {
			const key = Object.keys(localStorage).find((one) => one.startsWith("kb.unsent:"));
			if (!key) return 0;
			const kept = JSON.parse(localStorage.getItem(key)!) as { at: number }[];
			localStorage.setItem(key, JSON.stringify(kept.map((one) => ({ ...one, at: one.at - 25 * 3_600_000 }))));
			return kept.length;
		});
	await expect.poll(age).toBe(1);
	await page.close();

	const next = await context.newPage();
	await next.goto("/bots/reviewer?pane=closed&slow=issueTicket:3000");
	const box = next.getByRole("textbox", { name: "Message" });
	await box.fill("hello");
	await next.keyboard.press("Enter");
	const said = next.locator(".kb-entry--user").filter({ hasText: /hello|9:00/ });
	await expect(said).toHaveText([/hello/]);
	await expect(box).toHaveValue("Book the 9:00 train");
	await expect(next.getByRole("status").filter({ hasText: "A message may not have been sent" })).toContainText("back in the message box of its chat");
	await expect.poll(() => next.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith("kb.unsent")))).toEqual([]);
	await expect(said).toHaveText([/hello/]);
	await expect(box).toHaveValue("Book the 9:00 train");
});

test("the sign-in page and a deleted account forget the messages kept on the device", async ({ page }) => {
	test.skip(REAL, "it deletes the account");
	const keep = () => page.evaluate(() => localStorage.setItem("kb.unsent:someone", "[]"));
	const kept = () => page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith("kb.unsent")));
	await page.route("**/auth/options", (route) => route.fulfill({ json: { github: false, google: false, mail: true } }));
	await page.goto("/settings");
	await keep();
	await page.goto("/signin");
	await expect(page.getByRole("button", { name: "Sign in with a passkey" })).toBeVisible();
	expect(await kept()).toEqual([]);
	await page.goto("/settings");
	await expect(page.getByRole("button", { name: "Export", exact: true })).toBeVisible();
	await keep();
	await page.getByRole("button", { name: "Delete", exact: true }).click();
	const dialog = page.getByRole("dialog");
	await dialog.getByRole("textbox", { name: "Confirm handle" }).fill((await dialog.locator(".kb-dialog__text").innerText()).match(/handle, ([^,]+),/)![1]!);
	await dialog.getByRole("button", { name: "Delete everything" }).click();
	await expect(dialog).toHaveCount(0);
	expect(await kept()).toEqual([]);
});
