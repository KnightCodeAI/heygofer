import { defaultSeed } from "@heygofer/protocol";
import { expect, REAL, test } from "./fixtures.ts";

test.describe("the first page", () => {
	test.skip(REAL, "the seed is made here");

	test("asks for the first steps once when it opens, and once more on the way back to them", async ({ page }) => {
		await page.addInitScript(() => {
			const answer = Response.json.bind(Response);
			Response.json = (body, init) => {
				const items = (body as { items?: unknown } | null)?.items;
				if (Array.isArray(items) && items.some((item: { id?: string }) => item.id === "providers")) console.info("first steps asked");
				return answer(body, init);
			};
		});
		let asked = 0;
		page.on("console", (message) => message.text() === "first steps asked" && asked++);
		const seed = defaultSeed();
		const onboarding = { items: seed.onboarding.items.map((item) => ({ ...item, done: false })) };
		await page.route("**/__seed/new.json", (route) => route.fulfill({ json: { ...seed, onboarding } }));
		await page.goto("/?seed=new");
		const steps = page.getByRole("heading", { name: "Get started" });
		await expect(steps).toBeVisible();
		await page.waitForTimeout(500);
		expect(asked).toBe(1);
		await page.evaluate(() => {
			history.pushState(null, "", "/inbox");
			dispatchEvent(new PopStateEvent("popstate"));
		});
		await expect(steps).toHaveCount(0);
		await page.goBack();
		await expect(steps).toBeVisible();
		await page.waitForTimeout(500);
		expect(asked).toBe(2);
	});

	test("says that it is loading, and later that it is slow, while the account has not come", async ({ page }) => {
		await page.clock.install();
		let answer = () => {};
		const waited = new Promise<void>((resolve) => (answer = resolve));
		await page.route("**/__seed/late.json", async (route) => {
			await waited;
			await route.fulfill({ json: defaultSeed() });
		});
		const asked = page.waitForRequest("**/__seed/late.json");
		await page.goto("/?seed=late");
		await asked;
		await expect(page.locator("#root")).toBeEmpty();
		await page.clock.runFor(1_100);
		await expect(page.getByRole("status")).toHaveText("Loading…");
		await page.clock.runFor(14_000);
		await expect(page.getByRole("status")).toContainText("slow to answer");
		await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
		answer();
		await expect(page.getByRole("navigation", { name: "Bots" })).toBeVisible();
		await expect(page.getByText("slow to answer")).toHaveCount(0);
	});

	for (const bots of [false, true])
		test(`closing what a first step opened goes back to that step, ${bots ? "with" : "without"} bots`, async ({ page }) => {
			const seed = defaultSeed();
			const onboarding = { items: seed.onboarding.items.map((item) => ({ ...item, done: false })) };
			await page.route("**/__seed/new.json", (route) => route.fulfill({ json: { ...seed, ...(bots ? {} : { bots: [], groups: [] }), onboarding } }));
			await page.goto("/?seed=new");
			for (const name of [/^Create your first bot/, /^Connect an app/, /^Connect your AI/]) {
				const step = page.getByRole("button", { name });
				await step.focus();
				await page.keyboard.press("Enter");
				await expect(page.getByRole("dialog")).toBeVisible();
				await page.keyboard.press("Escape");
				await expect(page.getByRole("dialog")).toHaveCount(0);
				await expect(step).toBeFocused();
			}
			await expect(page).toHaveURL(/\/$/);
		});

	for (const [from, path] of [
		["the Inbox", "/inbox"],
		["Pages", "/pages"],
		["a page", "/pages/weekly"],
	] as const)
		test(`closing Settings goes back to ${from}`, async ({ page }) => {
			await page.goto(path);
			const main = page.locator(".kb-chat");
			const heading = await main.getByRole("heading").first().textContent();
			await page.getByRole("button", { name: "Open account menu" }).click();
			await page.getByRole("menuitem", { name: "Settings" }).click();
			await expect(page.getByRole("dialog")).toBeVisible();
			await expect(main.locator("h1, h2, h3").first()).toHaveText(heading!);
			await page.keyboard.press("Escape");
			await expect(page).toHaveURL(new RegExp(`${path}$`));
			await expect(main.getByRole("heading").first()).toHaveText(heading!);
		});
});
