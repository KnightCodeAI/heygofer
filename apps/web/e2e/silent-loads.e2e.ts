import type { Page } from "@playwright/test";
import { defaultSeed } from "@heygofer/protocol";
import { expect, REAL, test } from "./fixtures.ts";

const refuse = (path: string, route: string, status = 500) =>
	`${path}${path.includes("?") ? "&" : "?"}refuse=${route}:${status}`;

async function ask(page: Page, text: string) {
	const box = page.getByRole("textbox", { name: "Message", exact: true });
	await box.fill(text);
	await box.press("Enter");
}

test.describe("a part of a screen that does not load", () => {
	test.skip(REAL, "the fake backend refuses the read");

	for (const [route, path, said, lie] of [
		["getAccount", "/settings/computer", "Could not load the apps you keep bots out of.", undefined],
		["voiceStatus", "/settings/voice", "Could not load your speech services.", "Add key"],
		["voiceStatus", "/bots/reviewer/library", "Could not load your speech services.", undefined],
		["getTeamLink", "/groups/launch?pane=details", "Could not load whether this group has a link.", "Share a link"],
	] as const)
		test(`says so and offers another try: ${route} at ${path}`, async ({ page }) => {
			await page.goto(refuse(path, route));
			await expect(page.getByText(said).first()).toBeVisible();
			await expect(page.getByRole("button", { name: "Try again" }).first()).toBeVisible();
			if (lie) await expect(page.getByText(lie, { exact: true })).toHaveCount(0);
		});

	test("prepared work that could not load is not called gone", async ({ page }) => {
		await page.goto(refuse("/bots/chief", "getPrepared"));
		await page.getByRole("group", { name: "Prepared work" }).getByRole("button", { name: "Open" }).click();
		const dialog = page.getByRole("dialog");
		await expect(dialog.getByText("Could not load this prepared work.")).toBeVisible();
		await expect(dialog.getByRole("button", { name: "Try again" })).toBeVisible();
		await expect(dialog.getByText("no longer available")).toHaveCount(0);
	});

	test("prepared work that is gone still says so", async ({ page }) => {
		await page.goto(refuse("/bots/chief", "getPrepared", 404));
		await page.getByRole("group", { name: "Prepared work" }).getByRole("button", { name: "Open" }).click();
		await expect(page.getByRole("dialog").getByText("This prepared work is no longer available.")).toBeVisible();
	});
});

test("turning the calendar link off is not shown as an error", async ({ page }) => {
	test.skip(REAL, "the account keeps the link");
	await page.goto("/routines");
	await page.getByRole("button", { name: "Subscribe" }).click();
	await page.getByRole("button", { name: "Make a calendar link" }).click();
	await page.getByRole("button", { name: "Turn off" }).click();
	const toast = page.locator("[data-sileo-toast]").filter({ hasText: "The calendar link is off" });
	await expect(toast).toBeVisible();
	await expect(toast).toHaveAttribute("data-state", "success");
});

test.describe("a slow answer", () => {
	test.skip(REAL, "the fake backend answers late");

	test("a login card sends one answer and says it is sending", async ({ page }) => {
		await page.goto("/bots/reviewer?slow=answerSecretRequest:1200");
		await ask(page, "Ask me for the login");
		const card = page.getByRole("group", { name: "Sign in to example.com" });
		await card.getByRole("textbox", { name: "Password" }).fill("open sesame");
		await card.getByRole("button", { name: "Sign in", exact: true }).click();
		await expect(card.getByRole("button", { name: "Sending…" })).toBeDisabled();
		for (const name of ["Dismiss", "I'll sign in myself", "Work account"])
			await expect(card.getByRole("button", { name })).toBeDisabled();
		await expect(card.getByText("Saved to your vault")).toBeVisible();
	});

	test("Duplicate makes one copy and says it is working", async ({ page }) => {
		await page.goto("/bots/reviewer?slow=duplicateBot:1500");
		const actions = page.locator(".kb-sidebar").getByRole("button", { name: "Reviewer actions", exact: true });
		await actions.press("Enter");
		await page.getByRole("menuitem", { name: "Duplicate" }).click();
		await actions.press("Enter");
		await expect(page.getByRole("menuitem", { name: "Duplicating…" })).toBeDisabled();
		await page.keyboard.press("Escape");
		await expect(page.locator(".kb-sidebar").getByRole("button", { name: /^Reviewer .+ actions$/ })).toHaveCount(1);
	});
});

test("a login card keeps what was typed when the answer is refused", async ({ page }) => {
	test.skip(REAL, "the fake backend refuses the answer");
	await page.goto(refuse("/bots/reviewer", "answerSecretRequest"));
	await ask(page, "Ask me for the login");
	const card = page.getByRole("group", { name: "Sign in to example.com" });
	await card.getByRole("textbox", { name: "Password" }).fill("open sesame");
	await card.getByRole("button", { name: "Sign in", exact: true }).click();
	await expect(page.getByText("Refused for this test.", { exact: true })).toBeVisible();
	await expect(card.getByRole("textbox", { name: "Password" })).toHaveValue("open sesame");
	await expect(card.getByRole("button", { name: "Sign in", exact: true })).toBeEnabled();
});

test("a copy that is refused says so", async ({ page }) => {
	test.skip(REAL, "the fake backend refuses the copy");
	await page.goto(refuse("/bots/reviewer", "duplicateBot"));
	await page.locator(".kb-sidebar").getByRole("button", { name: "Reviewer actions", exact: true }).press("Enter");
	await page.getByRole("menuitem", { name: "Duplicate" }).click();
	await expect(page.getByText("Couldn't duplicate Reviewer", { exact: true })).toBeVisible();
});

test.describe("a view over the chat takes the keyboard and gives it back", () => {
	test.skip(REAL, "the fake backend has the pages and the computer");

	test("the full-screen computer", async ({ page }) => {
		await page.goto("/bots/reviewer/computer");
		const opener = page.getByRole("button", { name: "Open computer" });
		await opener.press("Enter");
		const view = page.getByRole("dialog", { name: "Reviewer's screen" });
		await expect(view).toBeFocused();
		await view.getByRole("button", { name: "Exit fullscreen" }).press("Enter");
		await expect(view).toHaveCount(0);
		await expect(opener).toBeFocused();
	});

	test("a page opened from the pane", async ({ page }) => {
		await page.goto("/bots/reviewer/library");
		const opener = page.locator(".kb-library__item").filter({ hasText: "Roadmap" });
		await opener.press("Enter");
		await expect(page.getByRole("dialog", { name: "Roadmap" })).toBeFocused();
		await page.keyboard.press("Escape");
		await expect(opener).toBeFocused();
	});

	test("a page opened from a card in the chat, which is drawn again", async ({ page }) => {
		await page.goto("/bots/reviewer");
		await ask(page, "Show me the roadmap");
		const opener = page.getByRole("button", { name: "Open Roadmap" });
		await opener.press("Enter");
		await expect(page.getByRole("dialog", { name: "Roadmap" })).toBeFocused();
		await page.keyboard.press("Escape");
		await expect(opener).toBeFocused();
	});

	test("a page opened from one of two cards of it goes back to that card", async ({ page }) => {
		await page.goto("/bots/reviewer");
		const openers = page.getByRole("button", { name: "Open Roadmap" });
		for (const count of [1, 2]) {
			await ask(page, "Show me the roadmap");
			await expect(openers).toHaveCount(count);
		}
		for (const which of [1, 0]) {
			await openers.nth(which).press("Enter");
			await expect(page.getByRole("dialog", { name: "Roadmap" })).toBeFocused();
			await page.keyboard.press("Escape");
			await expect(openers.nth(which)).toBeFocused();
		}
	});
});

async function comeBackToTheTab(page: Page) {
	await page.evaluate(() => {
		const show = (state: string) => {
			Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
			document.dispatchEvent(new Event("visibilitychange"));
		};
		show("hidden");
		const now = Date.now;
		Date.now = () => now() + 6_000;
		show("visible");
	});
}

const archive = async (page: Page, menu: ReturnType<Page["locator"]>) => {
	await menu.press("Enter");
	await page.getByRole("menuitem", { name: "Archive", exact: true }).click();
};

test.describe("home", () => {
	test.skip(REAL, "the fake backend holds the catch-up and refuses the reads");
	const skipSetup = (page: Page) => page.addInitScript(() => localStorage.setItem("kb.onboardingSkipped", "1"));

	test("keeps what happened while you were away when you look at another tab, until you continue", async ({ page }) => {
		await skipSetup(page);
		await page.goto("/?away=5h&slow=listBots:300");
		const title = page.getByRole("heading", { name: "While you were away" });
		await expect(title).toBeVisible();
		await comeBackToTheTab(page);
		await page.waitForTimeout(800);
		await expect(title).toBeVisible();
		await page.getByRole("region", { name: "Waiting on you" }).getByRole("button").first().click();
		await expect(title).toHaveCount(0);
		await page.goBack();
		await expect(title).toBeVisible();
		await page.getByRole("button", { name: "Continue" }).click();
		await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
		await page.goBack();
		await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
		await expect(title).toHaveCount(0);
	});

	test("does not go blank again after it gave up on the first steps", async ({ page }) => {
		await page.goto(refuse("/bots/reviewer", "getOnboarding"));
		const menus = page.locator(".kb-sidebar").getByRole("button", { name: / actions$/ });
		await expect(menus).toHaveCount(7);
		for (let left = 7; left > 0; left--) {
			await archive(page, menus.first());
			await expect(menus).toHaveCount(left - 1);
		}
		const none = page.getByRole("heading", { name: "You have no bots" });
		await expect(none).toBeVisible({ timeout: 15_000 });
		await comeBackToTheTab(page);
		await page.waitForTimeout(300);
		await expect(none).toBeVisible();
	});

	test("tries the first steps again on a later visit", async ({ page }) => {
		await page.addInitScript(() => {
			const answer = Response.json.bind(Response);
			Response.json = (body, init) =>
				typeof body === "object" && body !== null && "items" in body && !("tasks" in body)
					? answer({ error: "down" }, { status: 503 })
					: answer(body, init);
			(window as unknown as { heal: () => void }).heal = () => (Response.json = answer);
		});
		await page.goto("/");
		await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible({ timeout: 15_000 });
		await page.evaluate(() => (window as unknown as { heal: () => void }).heal());
		await archive(page, page.locator(".kb-sidebar").getByRole("button", { name: "Reviewer actions", exact: true }));
		await expect(page.getByRole("button", { name: "Skip for now" })).toBeVisible();
	});

	test("does not send you back to the bot you just archived", async ({ page }) => {
		await skipSetup(page);
		await page.goto("/bots/reviewer?slow=listBots:1500");
		await archive(page, page.locator(".kb-sidebar").getByRole("button", { name: "Reviewer actions", exact: true }));
		await expect(page.getByRole("button", { name: "Reviewer archived" })).toBeVisible();
		await expect(page).not.toHaveURL(/reviewer/);
		await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
	});
});

test.describe("the caps", () => {
	test.skip(REAL, "the fake backend refuses the reads and answers late");

	test("stay within reach when the plan does not load", async ({ page }) => {
		await page.goto(refuse("/settings/usage", "getBilling"));
		await expect(page.getByText("Could not load your plan.")).toBeVisible();
		await expect(page.getByRole("combobox", { name: "When a cap is reached" })).toBeEnabled();
	});

	test("stay within reach when the archived bots do not load", async ({ page }) => {
		await page.addInitScript(() => {
			const answer = Response.json.bind(Response);
			Response.json = (body, init) =>
				typeof body === "object" && body !== null && "bots" in body && Array.isArray(body.bots) && !body.bots.length
					? answer({ error: "down" }, { status: 400 })
					: answer(body, init);
		});
		await page.goto("/settings/usage");
		await expect(page.getByRole("combobox", { name: "When a cap is reached" })).toBeEnabled();
	});

	test("keep two quick changes", async ({ page }) => {
		await page.goto("/settings/usage?slow=updateAccount:900");
		const stops = page.getByRole("combobox", { name: "When a cap is reached" });
		await page.getByRole("button", { name: /cap for All bots$|^All bots' caps/ }).click();
		await page.getByRole("textbox", { name: "All bots: dollars per day" }).fill("12");
		await stops.click();
		await page.getByRole("option", { name: "Stop everything" }).click();
		await page.getByRole("button", { name: "Save caps" }).click();
		await expect(page.getByRole("textbox", { name: "All bots: dollars per day" })).toHaveCount(0);
		await page.waitForTimeout(500);
		await expect(page.getByRole("button", { name: /^All bots' caps: \$12 a day/ })).toBeVisible();
		await expect(stops).toHaveText("Stop everything");
	});
});

test.describe("closing a dialog goes back to where it was opened", () => {
	test("the Calendar, from the bot's details", async ({ page }) => {
		await page.goto("/bots/reviewer?pane=details");
		const opener = page.getByRole("button", { name: "Calendar", exact: true });
		await opener.press("Enter");
		await expect(page.getByRole("dialog", { name: "Routines" })).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(page).toHaveURL(/\/bots\/reviewer$/);
		await expect(page.getByRole("complementary", { name: "Conversation details" })).toBeVisible();
		await expect(opener).toBeFocused();
	});

	test("Settings, from a group", async ({ page }) => {
		test.skip(REAL, "the seed has the group");
		await page.goto("/groups/launch");
		await page.getByRole("button", { name: "Open account menu" }).click();
		await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
		await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(page).toHaveURL(/\/groups\/launch$/);
	});
});

for (const { where, path, holder } of [
	{ where: "preview", path: "/bots/reviewer/computer", holder: { name: "More computer actions" } },
	{ where: "full screen", path: "/bots/reviewer/computer?full=1", holder: undefined },
])
	test(`the keyboard is on a control after "Reset computer" in the ${where}`, async ({ page }) => {
		test.skip(REAL, "the fake backend's seed loading");
		const seed = defaultSeed();
		seed.computer.status = "sleeping";
		seed.computer.saveUnreadable = true;
		await page.route("**/__seed/unreadable-save.json", (route) => route.fulfill({ json: seed }));
		await page.goto(`${path}${path.includes("?") ? "&" : "?"}seed=unreadable-save`);
		const reset = page.getByRole("button", { name: "Reset computer" });
		await reset.click();
		const ask = page.getByRole("dialog", { name: "Reset computer?" });
		await ask.getByRole("button", { name: "Cancel" }).click();
		await expect(reset).toBeFocused();
		await reset.click();
		await ask.getByRole("button", { name: "Reset", exact: true }).click();
		await expect(ask).toHaveCount(0);
		await expect(reset).toHaveCount(0);
		await expect(holder ? page.getByRole("button", holder) : page.getByRole("dialog")).toBeFocused();
	});
