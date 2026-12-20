import { defaultSeed } from "@heygofer/protocol";
import { expect, REAL, shownView, test } from "./fixtures.ts";
import { compareToReference } from "./reference/compare.ts";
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
	await page.goto("/bots/reviewer/computer");
	await page.getByRole("textbox", { name: "Message" }).fill("Sign in to example.com in the browser");
	await page.keyboard.press("Enter");
	await page.getByRole("button", { name: "Open computer" }).click();
	const bar = page.locator(".kb-computer-full__control");
	await expect(bar).toContainText("Reviewer is in control");
	await expect(bar).toContainText("You're in control", { timeout: 25_000 });
	await expect(bar).toContainText("Sign in to example.com");
	await expect.poll(() => shownView(page)).toMatch(/handoff=/);
	await bar.getByRole("button", { name: "Done, return to Reviewer" }).click();
	await expect(bar).toContainText("Watching");
	await expect.poll(() => shownView(page)).toMatch(/\?full=1$/);
});
test("the pane's frame offers Take over when the bot asks for the owner", async ({ page }) => {
	test.skip(REAL, "the fake backend asks to sign in when told to");
	await page.goto("/bots/reviewer/computer");
	await page.getByRole("textbox", { name: "Message" }).fill("Sign in to example.com in the browser");
	await page.keyboard.press("Enter");
	const pane = page.locator(".kb-pane-control");
	await expect(pane).toContainText("Reviewer needs you", { timeout: 25_000 });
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

const FAILED_JOBS = [
	{
		name: "a Stop that could not save",
		status: "awake",
		failed: { action: "stop", emptied: false },
		title: "Stopping the computer did not finish",
		says: "The computer is still running with its files. You can try again.",
	},
	{
		name: "an Update that changed nothing on a sleeping computer",
		status: "sleeping",
		failed: { action: "update", emptied: false },
		title: "The update did not finish",
		says: "Nothing on the computer was changed. Its files are still there, and you can try again.",
	},
	{
		name: "a Reset of a computer that was never saved",
		status: "sleeping",
		failed: { action: "reset", emptied: true },
		title: "The reset did not finish",
		says: "The computer had no save yet, so it starts empty next time.",
	},
	{
		name: "a save before sleep that fails",
		status: "awake",
		failed: { action: "sleep", emptied: false },
		title: "The computer could not be saved",
		says: "It stays awake and tries again for an hour.",
	},
	{
		name: "a sleep without its save",
		status: "sleeping",
		failed: { action: "sleep", emptied: true },
		title: "The computer could not be saved",
		says: "It went to sleep without ever being saved, so its files are lost.",
	},
] as const;

for (const { name, status, failed, title, says } of FAILED_JOBS)
	test(`says what is true of the files after ${name}`, async ({ page }) => {
		test.skip(REAL, "the failed job is seeded");
		const seed = defaultSeed();
		seed.computer.status = status;
		delete seed.computer.lastSavedAt;
		seed.computer.failed = { ...failed, at: Date.now() };
		await page.route("**/__seed/sandbox.json", (route) => route.fulfill({ json: seed }));
		await page.goto("/bots/reviewer/computer?seed=sandbox");
		await expect(page.getByRole("alert").filter({ hasText: title })).toContainText(says);
	});

test("a job that failed says what it left behind, until the computer starts again", async ({ page }) => {
	test.skip(REAL, "the failed job is seeded");
	const seed = defaultSeed();
	seed.computer.status = "sleeping";
	seed.computer.lastSavedAt = new Date(2026, 0, 5, 9, 30).getTime();
	seed.computer.failed = { action: "update", at: Date.now(), emptied: true };
	await page.route("**/__seed/sandbox.json", (route) => route.fulfill({ json: seed }));
	await page.goto("/bots/reviewer/computer?seed=sandbox");
	const notice = page.getByRole("alert").filter({ hasText: "The update did not finish" });
	await expect(notice).toContainText("as they were at the last save (Mon, Jan 5 9:30 AM)");
	await page.getByRole("button", { name: "Wake computer" }).click();
	await expect(notice).toHaveCount(0);
});

test("the setup script dialog says how the script last failed, and saves a private computer's own script", async ({ page }) => {
	test.skip(REAL, "the failed script is seeded");
	const seed = defaultSeed();
	seed.bots.find((bot) => bot.id === "reviewer")!.privateComputer = true;
	seed.setupFailed = { at: new Date(2026, 0, 5, 9, 30).getTime(), output: "E: Unable to locate package ripgrap" };
	await page.route("**/__seed/sandbox.json", (route) => route.fulfill({ json: seed }));
	await page.goto("/bots/reviewer/computer?seed=sandbox");
	const open = async () => {
		await page.getByRole("button", { name: "More computer actions" }).click();
		await page.getByRole("menuitem", { name: "Setup script" }).click();
		return page.getByRole("dialog", { name: "Setup script" });
	};
	const dialog = await open();
	await expect(dialog.getByRole("alert")).toContainText("It failed when it last ran (Mon, Jan 5 9:30 AM)");
	await expect(dialog.getByRole("alert")).toContainText("Unable to locate package ripgrap");
	await dialog.getByRole("textbox", { name: "Setup script" }).fill("apt-get install -y ripgrep");
	await dialog.getByRole("button", { name: "Save" }).click();
	await expect(dialog).toHaveCount(0);
	await expect((await open()).getByRole("textbox", { name: "Setup script" })).toHaveValue("apt-get install -y ripgrep");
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
