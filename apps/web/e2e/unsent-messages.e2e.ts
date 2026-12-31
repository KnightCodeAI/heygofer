import { expect, test } from "./fixtures.ts";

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
