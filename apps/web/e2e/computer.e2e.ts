import { defaultSeed, TOUR_MS } from "@heygofer/protocol";
import type { Locator } from "@playwright/test";
import { expect, REAL, shownView, test } from "./fixtures.ts";
import { compareToReference } from "./reference/compare.ts";

const PAST_THE_TOUR_MS = TOUR_MS + 1_000;

test("take control, release, maintenance and teach", async ({ page }) => {
	test.skip(REAL, "the real backend seeds no running computer and serves no fake screen viewer");
	await page.goto("/bots/reviewer/computer");
	await page.getByRole("button", { name: "Open computer" }).click();
	await expect(page.getByRole("dialog").getByRole("button", { name: "More computer actions" })).toHaveCount(0);
	const screen = page.locator("[data-ref=screen-layer] iframe");
	const src = await screen.getAttribute("src");
	await page.getByRole("button", { name: "Take control" }).click();
	await expect(page.getByText("You're in control")).toBeVisible();
	await expect(screen).toHaveCSS("pointer-events", "auto");
	await expect(screen.contentFrame().getByText("reviewer · you have control")).toBeVisible();
	await page.getByRole("button", { name: "Return to Reviewer" }).click();
	await expect(page.getByText("Watching")).toBeVisible();
	await expect(screen.contentFrame().getByText("reviewer · view only")).toBeVisible();
	expect(await screen.getAttribute("src")).toBe(src);
	await expect(page.locator("[data-ref=screen-layer] [data-ref=screen-viewer]")).toHaveAttribute("aria-busy", "false");
	const frame = await screen.elementHandle();
	await page.getByRole("button", { name: "Exit fullscreen" }).click();
	await expect(page.locator("[data-ref=screen-layer]")).toHaveAttribute("data-slot", "pane");
	await page.getByRole("button", { name: "Open computer" }).click();
	await expect(page.locator("[data-ref=screen-layer]")).toHaveAttribute("data-slot", "full");
	expect(await frame!.evaluate((element) => element.isConnected)).toBe(true);
	expect(await screen.getAttribute("src")).toBe(src);
	await page.getByRole("button", { name: "Exit fullscreen" }).click();
	await page.getByRole("button", { name: "More computer actions" }).click();
	for (const name of ["Stop computer", "Update computer", "Recover computer", "Reset computer"])
		await expect(page.getByRole("menuitem", { name })).toBeVisible();
	await page.keyboard.press("Escape");
});
function coveredPoints(screen: Locator) {
	return screen.evaluate((frame) => {
		const box = frame.getBoundingClientRect();
		const over = new Set<string>();
		for (let across = 1; across < 40; across++)
			for (let down = 1; down < 40; down++) {
				const top = document.elementFromPoint(box.x + (box.width * across) / 40, box.y + (box.height * down) / 40);
				if (top !== frame) over.add(top?.className.toString() ?? "nothing");
			}
		return [...over];
	});
}
test("in control, the mouse and the keys reach every part of the screen", async ({ page }) => {
	test.skip(REAL, "the real backend seeds no running computer and serves no fake screen viewer");
	await page.goto("/bots/reviewer/computer?control=1");
	await expect(page.getByText("You're in control")).toBeVisible();
	const screen = page.locator("[data-ref=screen-layer] iframe");
	await expect(screen.contentFrame().getByText("reviewer · you have control")).toBeVisible();
	expect(await coveredPoints(screen)).toEqual([]);
	const box = (await screen.boundingBox())!;
	await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
	await page.keyboard.type("hello");
	await expect(screen.contentFrame().getByText("Pressed by mouse.hello")).toBeVisible();
	await page.getByRole("button", { name: "Return to Reviewer" }).click();
	await expect(page.getByText("Watching")).toBeVisible();
	await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
	await expect(page.locator(".kb-computer-full__hint[data-shown]")).toHaveCount(1);
	await expect(screen.contentFrame().locator("#content")).toHaveText("A page the bot is working on. Pressed by mouse.hello");
});
test.describe("on a phone", () => {
	test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
	test("in control, a tap and the keys reach every part of the screen", async ({ page }) => {
		test.skip(REAL, "the real backend seeds no running computer and serves no fake screen viewer");
		await page.goto("/bots/reviewer/computer?control=1");
		await expect(page.getByText("You're in control")).toBeVisible();
		const screen = page.locator("[data-ref=screen-layer] iframe");
		await expect(screen.contentFrame().getByText("reviewer · you have control")).toBeVisible();
		expect(await coveredPoints(screen)).toEqual([]);
		const box = (await screen.boundingBox())!;
		await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
		await page.keyboard.type("hello");
		await expect(screen.contentFrame().getByText("Pressed by touch.hello")).toBeVisible();
	});
});
test("pressing the screen while watching pulses Take control and says how to click", async ({ page }) => {
	await page.goto("/bots/reviewer/computer?full=1");
	await expect(page.getByText("Watching")).toBeVisible();
	await page.locator("[data-ref=screen-layer]").click();
	await expect(page.locator(".kb-computer-full__hint[data-shown]")).toHaveCount(1);
	await expect(page.getByText("Take control to click and type")).toBeAttached();
	await expect(page.locator(".kb-computer-full__hint[data-shown]")).toHaveCount(0, { timeout: 4000 });
});
test("a takeover opens in control, and Done answers the card and hands the screen back in view", async ({ page }) => {
	test.skip(REAL, "the real backend seeds no running computer and serves no fake screen viewer");
	await page.goto("/bots/reviewer/computer?control=1&handoff=card-1");
	await expect(page.getByText("You're in control")).toBeVisible();
	await page.getByRole("button", { name: "Done, return to Reviewer" }).click();
	await expect.poll(() => shownView(page)).toMatch(/\/bots\/reviewer\/computer\?full=1$/);
	await expect(page.getByRole("dialog")).toBeVisible();
});
test("while the bot works its screen it is in control: its pointer says what it does, Take over and Return", async ({
	page,
}) => {
	test.skip(REAL, "the fake backend works its screen when asked to browse");
	await page.goto("/bots/reviewer/computer");
	await page.getByRole("textbox", { name: "Message" }).fill("Use the browser to check example.com");
	await page.keyboard.press("Enter");
	const pane = page.locator(".kb-pane-control");
	await expect(pane).toContainText("Reviewer is in control");
	await expect(page.locator(".kb-computer__cursor-box .kb-agent")).toHaveAttribute("data-mode", "agent");
	await page.getByRole("button", { name: "Open computer" }).click();
	const bar = page.locator(".kb-computer-full__control");
	await expect(bar).toContainText("Reviewer is in control");
	await expect(page.locator(".kb-bot-cursor__label[data-visible]")).toHaveText(/Opening example.com|Reading the page|Clicking|Scrolling|Typing/);
	await bar.getByRole("button", { name: "Take over" }).click();
	await expect(bar).toContainText("You're in control");
	await expect(page.locator(".kb-agent[data-mode=user]")).toHaveCount(1);
	await expect(page.locator("[data-slot=full] .kb-bot-cursor")).toHaveCount(0);
	await bar.getByRole("button", { name: "Return to Reviewer" }).click();
	await expect(bar).toContainText("Reviewer is in control");
	await bar.getByRole("button", { name: "Stop Reviewer" }).click();
	await expect(bar).toContainText("Watching");
});
test("the bot asking for the owner hands them its screen in the open full view, and Done gives it back", async ({
	page,
}) => {
	test.skip(REAL, "the fake backend asks to sign in when told to");
	await page.clock.install();
	await page.goto("/bots/reviewer/computer");
	await page.getByRole("textbox", { name: "Message" }).fill("Sign in to example.com in the browser");
	await page.keyboard.press("Enter");
	await page.getByRole("button", { name: "Open computer" }).click();
	const bar = page.locator(".kb-computer-full__control");
	await expect(bar).toContainText("Reviewer is in control");
	await page.clock.fastForward(PAST_THE_TOUR_MS);
	await expect(bar).toContainText("You're in control", { timeout: 15_000 });
	await expect(bar).toContainText("Sign in to example.com");
	await expect.poll(() => shownView(page)).toMatch(/handoff=/);
	await bar.getByRole("button", { name: "Done, return to Reviewer" }).click();
	await expect(bar).toContainText("Watching");
	await expect.poll(() => shownView(page)).toMatch(/\?full=1$/);
});
test("the pane's frame offers Take over when the bot asks for the owner", async ({ page }) => {
	test.skip(REAL, "the fake backend asks to sign in when told to");
	await page.clock.install();
	await page.goto("/bots/reviewer/computer");
	await page.getByRole("textbox", { name: "Message" }).fill("Sign in to example.com in the browser");
	await page.keyboard.press("Enter");
	const pane = page.locator(".kb-pane-control");
	await expect(pane).toContainText("Reviewer is in control");
	await page.clock.fastForward(PAST_THE_TOUR_MS);
	await expect(pane).toContainText("Reviewer needs you", { timeout: 15_000 });
	await expect(page.locator(".kb-computer__cursor-box .kb-agent")).toHaveAttribute("data-mode", "asking");
	await pane.getByRole("button", { name: "Take over" }).click();
	await expect(page.locator(".kb-computer-full__control")).toContainText("You're in control");
	await expect.poll(() => shownView(page)).toMatch(/control=1&handoff=/);
});
test("teaching: the banner records, the pane shows the recording, Stop & save drafts the skill into the chat", async ({ page }) => {
	test.skip(REAL, "the real backend seeds no running computer and serves no fake screen viewer; the real path is the stop-condition teaching test");
	await page.goto("/bots/reviewer/computer?teach=1");
	await page.getByRole("button", { name: "Start recording" }).click();
	await expect(page.getByText("Reviewer is watching and learning")).toBeVisible();
	await expect(page.getByText("You're in control")).toBeVisible();
	await page.getByRole("button", { name: "Exit fullscreen" }).click();
	const preview = page.getByRole("region", { name: "Computer preview" });
	const screen = page.locator("[data-ref=screen-layer]");
	await expect(screen.getByText(/REC \d:\d\d/)).toBeVisible();
	await expect(preview.getByText("Reviewer is learning your steps…")).toBeVisible();
	await screen.getByRole("button", { name: "Stop and save recording" }).click();
	await expect(preview.getByText("Reviewer's screen")).toBeVisible();
	await expect(page.getByText("export-weekly-list").first()).toBeVisible();
});
test("the bot's pointer is drawn over its screen while it works", async ({ page }) => {
	test.skip(REAL, "the fake backend points while it runs");
	await page.goto("/bots/reviewer/computer");
	await expect(page.getByRole("button", { name: "Open computer" })).toBeVisible();
	await page.getByRole("textbox", { name: "Message" }).fill("Check the page in the browser");
	await page.keyboard.press("Enter");
	const pointer = page.locator(".kb-bot-cursor__pointer[data-visible]");
	await expect(pointer).toHaveCount(1);
	await expect(page.locator(".kb-bot-cursor__glyph[data-pressed]")).toHaveCount(1);
});
test("an asleep computer waits for a press, then requests its viewer instead of waiting forever", async ({ page }) => {
	const seed = defaultSeed();
	seed.computer.status = "sleeping";
	await page.route("**/__seed/sandbox.json", (route) => route.fulfill({ json: seed }));
	await page.goto("/bots/reviewer/computer?seed=sandbox");
	const preview = page.locator("[data-ref=screen-layer]");
	await expect(preview.getByText("Computer is asleep")).toBeVisible();
	await expect(preview.locator("iframe")).toHaveCount(0);
	await preview.getByRole("button", { name: "Wake computer" }).click();
	const frame = preview.locator("iframe");
	await expect(frame).toHaveAttribute("src", /screen/);
	await expect(page.getByText("Going to sleep…", { exact: true })).toHaveCount(0);
});

test("a view-only screen failure can be retried without giving the iframe pointer input", async ({ page }) => {
	test.skip(REAL, "uses an iframe response at the fake viewer boundary");
	let opens = 0;
	await page.route("**/__fake/screen?*", (route) => {
		opens++;
		return route.fulfill({
			contentType: "text/html",
			body: opens === 1
				? '<script>parent.postMessage({kind:"computer-screen-error",message:"The computer could not start.",reason:"unavailable"}, "*")</script>'
				: '<!doctype html><title>Connected screen</title><p>Connected</p><script>parent.postMessage({kind:"computer-screen-ready"}, "*")</script>',
		});
	});
	await page.goto("/bots/reviewer/computer");
	const preview = page.locator("[data-ref=screen-layer]");
	await expect(preview.getByRole("alert")).toHaveText("Can't reach the screen");
	await preview.getByRole("button", { name: "Try again", exact: true }).click();
	await expect(preview.getByRole("alert")).toHaveCount(0);
	await expect(preview.locator("iframe")).toHaveCSS("pointer-events", "none");
	await expect(preview.locator("[data-ref=screen-viewer]")).toHaveAttribute("aria-busy", "false");
	expect(opens).toBe(2);
});

for (const screen of ["computer", "computer-full"])
	test(`${screen} matches the reference`, async ({ page }) => compareToReference(page, screen));
