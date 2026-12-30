import { expect, REAL, test } from "./fixtures.ts";

test.describe("a call the server refuses", () => {
	test.skip(REAL, "the fake backend refuses the call");

	test("is said when the button has no words of its own", async ({ page }) => {
		await page.goto("/settings/channels?refuse=deleteChannelLink");
		await page.getByRole("button", { name: /^Remove/ }).first().click();
		await expect(page.locator("[data-sileo-toast]")).toContainText("That did not work");
		await expect(page.locator("[data-sileo-toast]")).toContainText("Refused for this test.");
		await expect(page.getByText("@raghav on Telegram")).toBeVisible();
	});

	test("is said once, in the button's own words when it has them", async ({ page }) => {
		await page.goto("/settings/channels?refuse=linkSlackDms");
		await page.getByRole("button", { name: "Link DMs" }).click();
		await expect(page.locator("[data-sileo-toast]")).toContainText("Your direct messages were not linked");
		await expect(page.getByText("That did not work")).toHaveCount(0);
	});

	for (const [refused, path] of [
		["getChannels", "/settings/channels"],
		["issueTicket", "/bots/reviewer"],
		["setControl", "/bots/social/computer?full=1"],
	] as const)
		test(`is not said for what the app does by itself: ${refused}`, async ({ page }) => {
			const unhandled: string[] = [];
			const refusals: string[] = [];
			page.on("pageerror", (error) => unhandled.push(error.message));
			page.on("console", (line) => line.text() === `refused ${refused}` && refusals.push(refused));
			await page.goto(`${path}${path.includes("?") ? "&" : "?"}refuse=${refused}`);
			await expect.poll(() => refusals.length).toBeGreaterThan(0);
			await page.waitForTimeout(1_000);
			expect(unhandled).toEqual([]);
			await expect(page.getByText("That did not work")).toHaveCount(0);
		});

	test("says the person is signed out, once, and stops trying", async ({ page }) => {
		const refusals: string[] = [];
		page.on("console", (line) => line.text() === "refused issueTicket" && refusals.push("issueTicket"));
		await page.goto("/bots/reviewer?refuse=issueTicket:401");
		await expect(page.locator("[data-sileo-toast]")).toContainText("You are signed out");
		const tries = refusals.length;
		await page.waitForTimeout(6_000);
		expect(refusals.length).toBe(tries);
		await expect(page.getByText("Couldn't reach the server")).toHaveCount(0);
	});

	test("says a Stop may be lost when the connection's sign-in ended on its way, and lets it be pressed again", async ({ page }) => {
		await page.goto("/bots/reviewer?refuse=stop:4401");
		const toast = page.locator("[data-sileo-toast]:not([data-exiting=true])");
		await page.getByRole("textbox", { name: /Message/ }).fill("Please check the last pull request");
		await page.keyboard.press("Enter");
		await page.getByRole("button", { name: /^Stop/ }).first().click();
		await expect(toast).toContainText("Your Stop may not have gone through");
		await expect(toast).toContainText("press it again");
		await expect(page.getByText("You are signed out")).toHaveCount(0);
	});

	test("shows a notice that comes while the last one is leaving", async ({ page }) => {
		await page.goto("/bots/reviewer?refuse=issueTicket:401");
		await page.getByRole("textbox", { name: /Message/ }).fill("Please check the last pull request");
		await page.locator("[data-sileo-toast][data-exiting=true]").waitFor({ state: "attached", timeout: 20_000 });
		await page.keyboard.press("Enter");
		await page.waitForTimeout(1_500);
		await expect(page.locator("[data-sileo-toast]")).toContainText("Copy it before you sign in");
		await expect(page.getByRole("main").getByText("Please check the last pull request")).toBeVisible();
	});

	for (const [refuse, said] of [
		["uploadFile", "Refused for this test."],
		["uploadFile:401", "Signing in empties your message boxes"],
	] as const)
		test(`puts a message back in the box when its file does not upload: ${refuse}`, async ({ page }) => {
			await page.goto(`/bots/reviewer?refuse=${refuse}`);
			const box = page.getByRole("textbox", { name: /Message/ });
			await box.fill("Read this");
			await page.locator("input[type=file]").first().setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("notes") });
			await expect(page.locator(".kb-composer").getByText("notes.txt")).toBeVisible();
			await page.keyboard.press("Enter");
			await expect(page.locator("[data-sileo-toast]")).toContainText(said);
			await expect(box).toHaveValue("Read this");
			await expect(page.locator(".kb-composer").getByText("notes.txt")).toBeVisible();
		});

	test("puts a message back in the box when the server does not take it", async ({ page }) => {
		await page.goto("/bots/reviewer?refuse=submit");
		const box = page.getByRole("textbox", { name: /Message/ });
		await box.fill("Please check the last pull request");
		await page.keyboard.press("Enter");
		await expect(page.locator("[data-sileo-toast]")).toContainText("Your message was not accepted");
		await expect(box).toHaveValue("Please check the last pull request");
		await expect(page.getByRole("main").locator(".kb-bubble", { hasText: "Please check the last" })).toHaveCount(0);
	});

	test("says a message is too long, and keeps it", async ({ page }) => {
		await page.goto("/bots/reviewer");
		const box = page.getByRole("textbox", { name: /Message/ });
		await box.fill("a".repeat(100_001));
		await page.keyboard.press("Enter");
		await expect(page.locator("[data-sileo-toast]")).toContainText("100,000 characters at most");
		expect((await box.inputValue()).length).toBe(100_001);
	});

	test("says signing in empties the message box while it holds something, and keeps another refusal's reason", async ({ page }) => {
		await page.goto("/bots/reviewer?refuse=react:401,pinMessage:500");
		const box = page.getByRole("textbox", { name: /Message/ });
		const toast = page.locator("[data-sileo-toast]:not([data-exiting=true])");
		const message = page.locator(".kb-bubble", { hasText: "I left both as review comments." });
		const react = async () => {
			await message.hover();
			await page.getByRole("button", { name: "Add reaction" }).last().click();
			await page.getByRole("button", { name: /^React with/ }).first().click();
		};
		await react();
		await expect(toast).toContainText("Sign in again to go on.");
		await box.fill("Read this");
		await react();
		await expect(toast).toContainText("Signing in empties your message boxes");
		await message.hover();
		await page.getByRole("button", { name: "More message actions" }).last().click();
		await page.getByRole("menuitem", { name: "Pin" }).click();
		await expect(toast).toContainText("You are signed out");
		await expect(toast).toContainText("Refused for this test. Signing in empties your message boxes");
		await box.fill("");
		await page.locator("input[type=file]").first().setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("notes") });
		await react();
		await expect(toast).toContainText("Signing in empties your message boxes");
		await page.getByRole("button", { name: /^Remove notes/ }).click();
		await react();
		await expect(toast).toContainText("Sign in again to go on.");
	});

	test("takes someone who is signed out to the page that signs them in", async ({ page }) => {
		await page.goto("/bots/reviewer?refuse=issueTicket:401");
		const loaded = page.waitForEvent("load");
		await page.getByRole("button", { name: "Sign in" }).click();
		await loaded;
	});
});
