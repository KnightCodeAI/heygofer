import { defaultSeed } from "@heygofer/protocol";
import type { Page } from "@playwright/test";
import { expect, REAL, test } from "./fixtures.ts";

const row = (page: Page, name: string) => page.getByRole("navigation").getByRole("link", { name, exact: true }).first();
const say = async (page: Page, text: string) => {
	const box = page.getByRole("textbox", { name: "Message" });
	await box.fill(text);
	await box.press("Enter");
	await expect(box).toHaveText("");
};
const look = (page: Page) => page.waitForTimeout(1_300);
const markUnread = async (page: Page, name: string) => {
	await row(page, name).click({ button: "right" });
	await page.getByRole("menuitem", { name: "Mark unread" }).click();
	await expect(row(page, name)).toHaveAccessibleDescription("1 unread");
};
const markedGroup = () => {
	const seed = defaultSeed();
	seed.groups.find((group) => group.id === "launch")!.unread = 3;
	return seed;
};
const hide = (page: Page, hidden: boolean) =>
	page.evaluate((value) => {
		Object.defineProperty(document, "hidden", { configurable: true, get: () => value });
		Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (value ? "hidden" : "visible") });
		document.dispatchEvent(new Event("visibilitychange"));
	}, hidden);

test("opening a chat takes its mark off, and only an answer in another chat puts one on", async ({ page }) => {
	await page.goto("/bots/designer");
	await expect(row(page, "Reviewer")).toHaveAccessibleDescription("2 unread");
	await row(page, "Reviewer").click();
	await expect(row(page, "Reviewer")).toHaveAccessibleDescription("");
	await look(page);
	await row(page, "Designer").click();
	await expect(row(page, "Reviewer")).toHaveAccessibleDescription("");
	await say(page, "Plan the week");
	await row(page, "Reviewer").click();
	await expect(row(page, "Designer")).toHaveAccessibleDescription("1 unread", { timeout: 20_000 });
	await expect(row(page, "Reviewer")).toHaveAccessibleDescription("");
});

test("a chat left open in a hidden tab keeps its mark until the tab is looked at again", async ({ page }) => {
	await page.goto("/bots/designer");
	await say(page, "Plan the week");
	await hide(page, true);
	await expect(row(page, "Designer")).toHaveAccessibleDescription("1 unread", { timeout: 20_000 });
	await hide(page, false);
	await expect(row(page, "Designer")).toHaveAccessibleDescription("");
	await look(page);
	await row(page, "Reviewer").click();
	await expect(row(page, "Designer")).toHaveAccessibleDescription("");
});

test("a chat marked unread by hand while open stays marked until the owner comes back to it", async ({ page }) => {
	await page.goto("/bots/designer");
	await markUnread(page, "Designer");
	await page.getByRole("button", { name: /Connect apps/ }).click();
	await expect(page.getByRole("dialog")).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(page.getByRole("dialog")).toHaveCount(0);
	await look(page);
	await expect(row(page, "Designer")).toHaveAccessibleDescription("1 unread");
	await row(page, "Reviewer").click();
	await expect(row(page, "Designer")).toHaveAccessibleDescription("1 unread");
	await row(page, "Designer").click();
	await expect(row(page, "Designer")).toHaveAccessibleDescription("");
});

test("a mark set by hand stays when the screen's own clear was still on its way", async ({ page }) => {
	test.skip(REAL, "only the fake backend can hold back one request");
	await page.goto("/bots/reviewer?slow=markUnread:3000:1");
	await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
	await look(page);
	await row(page, "Reviewer").click({ button: "right" });
	await page.getByRole("menuitem", { name: "Mark unread" }).click();
	await page.waitForTimeout(4_000);
	await expect(row(page, "Reviewer")).toHaveAccessibleDescription("1 unread");
});

test("the details beside the open chat do not react to each answer there", async ({ page }) => {
	await page.goto("/bots/designer?pane=details");
	const face = page.getByRole("button", { name: "Edit avatar" }).locator("[data-avatar]");
	await expect(face).toBeVisible();
	await page.evaluate(() => {
		const seen: string[] = ((window as unknown as { seen: string[] }).seen = []);
		new MutationObserver((changes) => {
			for (const { target } of changes) seen.push((target as HTMLElement).dataset.reaction ?? "");
		}).observe(document.querySelector(".kb-pane__avatar")!, { subtree: true, attributes: true, attributeFilter: ["data-reaction"] });
	});
	await say(page, "Plan the week");
	await expect(page.getByText("report back here with what I find.")).toBeVisible({ timeout: 20_000 });
	await look(page);
	expect(await page.evaluate(() => (window as unknown as { seen: string[] }).seen)).not.toContain("notifying");
});

test("a mark set by hand ends when the owner writes in that chat, and the answers put none on", async ({ page }) => {
	await page.goto("/bots/designer");
	await markUnread(page, "Designer");
	await look(page);
	await expect(row(page, "Designer")).toHaveAccessibleDescription("1 unread");
	await say(page, "Plan the week");
	await expect(row(page, "Designer")).toHaveAccessibleDescription("");
	await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0, { timeout: 20_000 });
	await look(page);
	await row(page, "Reviewer").click();
	await expect(row(page, "Designer")).toHaveAccessibleDescription("");
});

test("on a phone, a pane over the chat keeps its mark until the chat shows again", async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto("/bots/reviewer?pane=details");
	const mark = page.locator('a[href="/bots/reviewer"][aria-current]').first();
	await expect(page.getByRole("complementary")).toBeVisible();
	await expect(mark).toHaveAttribute("aria-description", "2 unread");
	await page.getByRole("button", { name: /Close|Back/ }).first().click();
	await expect(mark).not.toHaveAttribute("aria-description");
});

test("on a phone, the list drawn over the chat keeps its mark until the list closes", async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await page.addInitScript(() => Object.defineProperty(document, "hidden", { configurable: true, get: () => true }));
	await page.goto("/bots/reviewer?pane=closed");
	await page.getByRole("button", { name: "Menu" }).click();
	await hide(page, false);
	await look(page);
	const mark = page.locator('a[href="/bots/reviewer"][aria-current]').first();
	await expect(mark).toHaveAttribute("aria-description", "2 unread");
	await page.getByRole("button", { name: "Close menu" }).click({ position: { x: 380, y: 400 } });
	await expect(mark).not.toHaveAttribute("aria-description");
});

test("a chat keeps its mark while the live connection is away, as its new answer is not on the screen", async ({ page, context }) => {
	test.skip(REAL, "only the fake backend answers the list without a network");
	await page.goto("/bots/designer");
	await say(page, "Plan the week");
	await context.setOffline(true);
	await hide(page, true);
	await page.evaluate(() => {
		const now = Date.now.bind(Date);
		Date.now = () => now() + (document.hidden ? 0 : 60_000);
	});
	await page.waitForTimeout(8_000);
	await hide(page, false);
	await expect(row(page, "Designer")).toHaveAccessibleDescription("1 unread");
	await look(page);
	await expect(page.getByText("report back here with what I find.")).toHaveCount(0);
	await row(page, "Reviewer").click();
	await context.setOffline(false);
	await expect(page.getByText("Couldn't reach the server")).toHaveCount(0, { timeout: 10_000 });
	await look(page);
	await expect(row(page, "Designer")).toHaveAccessibleDescription("1 unread");
	await row(page, "Designer").click();
	await expect(page.getByText("report back here with what I find.")).toBeVisible();
	await expect(row(page, "Designer")).toHaveAccessibleDescription("");
});

test("a chat whose messages have not loaded keeps its mark", async ({ page }) => {
	test.skip(REAL, "only the fake backend can refuse the connection");
	await page.goto("/bots/reviewer?pane=closed&refuse=auth:8000");
	await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
	await look(page);
	await expect(row(page, "Reviewer")).toHaveAccessibleDescription("2 unread");
	await row(page, "Designer").click();
	await expect(row(page, "Designer")).toHaveAttribute("aria-current", "page");
	await look(page);
	await expect(row(page, "Reviewer")).toHaveAccessibleDescription("2 unread");
});

test("stepping past a chat with the keyboard leaves its mark", async ({ page }) => {
	await page.goto("/bots/designer");
	await expect(row(page, "Reviewer")).toHaveAccessibleDescription("2 unread");
	const at = () => new URL(page.url()).pathname;
	for (let step = 0; step < 12 && at() !== "/bots/reviewer"; step++) await page.keyboard.press("Alt+ArrowDown");
	expect(at()).toBe("/bots/reviewer");
	await page.keyboard.press("Alt+ArrowDown");
	await look(page);
	await expect(row(page, "Reviewer")).toHaveAccessibleDescription("2 unread");
});

test("a routine's page over the chat keeps the mark until the chat shows", async ({ page }) => {
	test.skip(REAL, "the real backend gives the routine another id");
	await page.goto("/bots/reviewer?pane=closed&routine=rt-pr");
	await expect(page.getByRole("heading", { name: "Review new pull requests" }).first()).toBeVisible();
	await look(page);
	await expect(row(page, "Reviewer")).toHaveAccessibleDescription("2 unread");
	await row(page, "Reviewer").click();
	await expect(row(page, "Reviewer")).toHaveAccessibleDescription("");
});

test("a chat behind its bot's memory, a routine's editor or Clear chat keeps its mark until that closes", async ({ page }) => {
	test.skip(REAL, "the real backend gives the routine another id");
	await page.addInitScript(() => Object.defineProperty(document, "hidden", { configurable: true, get: () => true }));
	for (const place of ["/memory", "/routines/new", "/routines/rt-pr", "?clear=1"]) {
		await page.goto(`/bots/reviewer${place}`);
		await expect(page.getByRole("dialog").or(page.getByRole("alertdialog"))).toBeVisible();
		await hide(page, false);
		await look(page);
		const mark = page.locator('nav a[href="/bots/reviewer"]').first();
		await expect(mark, place).toHaveAttribute("aria-description", "2 unread");
		await page.keyboard.press("Escape");
		await expect(mark, place).not.toHaveAttribute("aria-description");
	}
});

test("a chat or group behind Connect apps keeps its mark until that closes", async ({ page }) => {
	test.skip(REAL, "the seed is changed on its way to the page");
	await page.route("**/__seed/marked.json", (route) => route.fulfill({ json: markedGroup() }));
	await page.addInitScript(() => Object.defineProperty(document, "hidden", { configurable: true, get: () => true }));
	for (const [chat, unread] of [["/bots/reviewer", "2 unread"], ["/groups/launch", "3 unread"]] as const) {
		await page.goto(`${chat}?seed=marked`);
		await page.getByRole("button", { name: /Connect apps/ }).click();
		await expect(page.getByRole("dialog")).toBeVisible();
		await hide(page, false);
		await look(page);
		const mark = page.locator(`nav a[href="${chat}"]`).first();
		await expect(mark).toHaveAttribute("aria-description", unread);
		await page.keyboard.press("Escape");
		await expect(mark).not.toHaveAttribute("aria-description");
	}
});

test("opening a group takes its mark off", async ({ page }) => {
	test.skip(REAL, "the seed is changed on its way to the page");
	await page.route("**/__seed/marked.json", (route) => route.fulfill({ json: markedGroup() }));
	await page.goto("/bots/designer?seed=marked");
	await expect(row(page, "Launch, group of 3 bots")).toHaveAccessibleDescription("3 unread");
	await row(page, "Launch, group of 3 bots").click();
	await expect(row(page, "Launch, group of 3 bots")).toHaveAccessibleDescription("");
	await look(page);
	await row(page, "Designer").click();
	await expect(row(page, "Launch, group of 3 bots")).toHaveAccessibleDescription("");
});
