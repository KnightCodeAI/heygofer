import { devices } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";
import { expect, REAL, test } from "./fixtures.ts";
// The iPhone 15 profile in Chromium: Playwright's WebKit on Windows folds the display's scaling into the phone window
// (innerWidth 355 against a 393 px layout viewport, even on a blank page), so every page would "scroll" there.
test.use({ ...devices["iPhone 15"], defaultBrowserType: "chromium" });
test("phone layout has no horizontal scroll and is installable", async ({ page }) => {
	await page.goto("/");
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
	await expect(page.locator('link[rel="manifest"]')).toHaveCount(1);
	await page.goto("/bots/reviewer");
	await expect(page.getByRole("textbox", { name: "Message" })).toBeInViewport();
	await expect(page.getByRole("log").getByText("I left both as review comments.")).toBeVisible();
	await expect(page).toHaveScreenshot("phone-chat.png");
});

test("phone opens the sidebar as a drawer and details as a sheet", async ({ page }) => {
	await page.goto("/bots/reviewer");
	const sidebar = page.getByRole("navigation", { name: "Bots" });
	await expect(sidebar).toBeHidden();
	await page.getByRole("button", { name: "Menu" }).click();
	await sidebar.getByRole("link", { name: "Inbox", exact: true }).click();
	await expect(page).toHaveURL(/\/bots\/inbox$/);
	await expect(sidebar).toBeHidden();
	const details = page.getByRole("complementary", { name: "Conversation details" });
	await expect(details).toBeHidden();
	await page.getByRole("button", { name: "View conversation details" }).click();
	await expect(details).toBeVisible();
	await details.getByRole("button", { name: "Close" }).click();
	await expect(details).toBeHidden();
	await expect(page.getByRole("textbox", { name: "Message" })).toBeInViewport();
});

test("notifications can be turned on for this device", async ({ page }) => {
	await page.goto("/settings/account");
	await expect(page.getByRole("switch", { name: "Notifications on this device" })).toBeVisible();
});

test("the keyboard keeps the newest message, an open menu and the message box in view", async ({ page }) => {
	const phone = page.viewportSize()!;
	await page.goto("/bots/reviewer");
	const log = page.getByRole("log");
	await expect(log.getByText("I left both as review comments.")).toBeInViewport();
	const below = () => log.evaluate((el) => Math.round(el.scrollHeight - el.scrollTop - el.clientHeight));
	await expect.poll(below).toBe(0);
	const field = page.getByRole("textbox", { name: "Message" });
	await field.fill(Array.from({ length: 12 }, (_, line) => `line ${line}`).join("\n"));
	await page.setViewportSize({ ...phone, height: 420 });
	await expect.poll(below).toBe(0);
	const boxTop = async () => (await page.locator(".kb-composer__frame").boundingBox())!.y;
	const end = async (of: string) => { const box = (await page.locator(of).first().boundingBox())!; return box.y + box.height; };
	const newest = log.locator(".kb-entry").last();
	await expect.poll(async () => { const box = (await newest.boundingBox())!; return box.y + box.height <= (await boxTop()); }).toBe(true);

	await page.setViewportSize({ width: 852, height: 200 });
	await expect.poll(async () => (await boxTop()) - (await end(".kb-toolbar"))).toBeGreaterThan(0);
	await page.locator('.kb-composer input[type="file"]').setInputFiles([{ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("notes") }]);
	await expect(page.getByText("notes.txt")).toHaveCount(1);
	await expect.poll(async () => (await boxTop()) - (await end(".kb-toolbar"))).toBeGreaterThan(0);

	await page.setViewportSize(phone);
	await page.goto("/bots/reviewer");
	await expect.poll(below).toBe(0);
	await log.evaluate((el) => {
		const field = document.createElement("input");
		field.setAttribute("aria-label", "Code in the chat");
		const later = document.createElement("div");
		later.style.height = "330px";
		el.firstElementChild!.append(field, later);
		el.scrollTop = el.scrollHeight;
	});
	const code = page.getByRole("textbox", { name: "Code in the chat" });
	await code.focus();
	await page.setViewportSize({ ...phone, height: 420 });
	await expect.poll(async () => (await code.boundingBox())!.y - (await end(".kb-toolbar"))).toBeGreaterThanOrEqual(0);
	await expect(code).toBeInViewport();
	expect((await end('[aria-label="Code in the chat"]')) <= (await boxTop())).toBe(true);

	await page.setViewportSize(phone);
	await page.goto("/bots/reviewer?pane=details");
	await page.getByRole("combobox", { name: "Approvals", exact: true }).click();
	await expect(page.getByRole("listbox")).toBeVisible();
	await page.setViewportSize({ ...phone, height: phone.height - 100 });
	await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
	await expect(page.getByRole("listbox")).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(page.getByRole("listbox")).toBeHidden();
});

const phone = devices["iPhone 15"].viewport;
const message = (page: Page) => page.getByRole("textbox", { name: "Message", exact: true });
const toEnd = (page: Page) => page.getByRole("log").evaluate((el) => Math.round(el.scrollHeight - el.scrollTop - el.clientHeight));
const lines = (count: number) => Array.from({ length: count }, (_, line) => `line ${line}`).join("\n");

async function putInChat(page: Page, tag: "input" | "iframe"): Promise<Locator> {
	await expect(page.getByRole("log").getByText("I left both as review comments.")).toBeInViewport();
	await page.getByRole("log").evaluate((el, tag) => {
		const field = document.createElement(tag);
		field.setAttribute("aria-label", "Field in the chat");
		field.style.cssText = "display: block; height: 40px";
		const later = document.createElement("div");
		later.style.height = "330px";
		el.firstElementChild!.append(field, later);
		el.scrollTop = el.scrollHeight;
		field.focus();
	}, tag);
	await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
	return page.locator('[aria-label="Field in the chat"]');
}

async function expectBetweenBars(page: Page, field: Locator) {
	await expect(async () => {
		const box = (await field.boundingBox())!;
		const toolbar = (await page.locator(".kb-toolbar").first().boundingBox())!;
		const composer = (await page.locator(".kb-composer__frame").boundingBox())!;
		expect(box.y).toBeGreaterThanOrEqual(toolbar.y + toolbar.height);
		expect(box.y + box.height).toBeLessThanOrEqual(composer.y);
	}).toPass({ timeout: 3_000 });
}

test.describe("the message box and the chat", () => {
	test("a field in the chat stays in view while a reply streams in below it", async ({ page }) => {
		test.skip(REAL, "the fake backend streams the reply");
		await page.goto("/bots/reviewer");
		await message(page).fill("Carry on");
		const field = await putInChat(page, "input");
		await page.setViewportSize({ ...phone, height: 420 });
		await expect(field).toBeInViewport();
		await page.locator(".kb-composer").evaluate((form) => (form as HTMLFormElement).requestSubmit());
		await expect(page.getByText("Carry on", { exact: true })).toBeAttached();
		await expect(page.getByRole("button", { name: "Jump to latest" })).toBeVisible();
		await expect(page.getByText(/the tests I added\./)).toBeAttached();
		await expect(field).toBeFocused();
		await expectBetweenBars(page, field);
	});

	test("a reader who went back to the end stays there, also with a field in the chat focused", async ({ page }) => {
		test.skip(REAL, "the fake backend streams the reply");
		await page.goto("/bots/reviewer");
		await message(page).fill("Carry on");
		const field = await putInChat(page, "input");
		await page.setViewportSize({ ...phone, height: 420 });
		await expect(field).toBeInViewport();
		await page.getByRole("log").evaluate((el) => (el.scrollTop = el.scrollHeight));
		await expect(page.getByRole("button", { name: "Jump to latest" })).toHaveCount(0);
		await page.locator(".kb-composer").evaluate((form) => (form as HTMLFormElement).requestSubmit());
		await expect(page.getByText(/the tests I added\./)).toBeInViewport();
		await expect.poll(() => toEnd(page)).toBe(0);
		await page.setViewportSize({ ...phone, height: 400 });
		await expect.poll(() => toEnd(page)).toBe(0);
		await expect(field).toBeFocused();
		await expect(field).not.toBeInViewport();
	});

	test("a field that shows only in part under the top bar comes into view when the keyboard opens", async ({ page }) => {
		await page.goto("/bots/reviewer");
		const field = await putInChat(page, "input");
		await page.getByRole("log").evaluate((el) => {
			const band = el.getBoundingClientRect().top + parseFloat(getComputedStyle(el).scrollPaddingTop);
			const input = el.querySelector("input")!;
			(input.nextElementSibling as HTMLElement).style.height = `${330 + input.getBoundingClientRect().top - band + 10}px`;
			el.scrollTop = el.scrollHeight;
		});
		await expect.poll(() => toEnd(page)).toBe(0);
		const box = (await field.boundingBox())!;
		await page.mouse.click(box.x + 40, box.y + box.height - 6);
		await expect(field).toBeFocused();
		await page.setViewportSize({ ...phone, height: 420 });
		await expect.poll(() => page.evaluate(() => innerHeight)).toBe(420);
		await expectBetweenBars(page, field);
	});

	test("an app panel with the keyboard in it stays in view when the keyboard opens", async ({ page }) => {
		await page.goto("/bots/reviewer");
		const panel = await putInChat(page, "iframe");
		await page.setViewportSize({ ...phone, height: 420 });
		await expect.poll(() => page.evaluate(() => innerHeight)).toBe(420);
		await expect(panel).toBeInViewport();
		await expectBetweenBars(page, panel);
	});

	test("a long draft that is sent leaves the reply above the box, and the chat follows it", async ({ page }) => {
		test.skip(REAL, "the fake backend streams the reply");
		await page.emulateMedia({ reducedMotion: "no-preference" });
		await page.goto("/bots/reviewer");
		await expect(page.getByRole("log").getByText("I left both as review comments.")).toBeInViewport();
		await message(page).fill(lines(12));
		await expect.poll(() => page.locator(".kb-composer__frame").evaluate((frame) => frame.getAnimations().length)).toBe(0);
		await expect.poll(() => toEnd(page)).toBe(0);
		await page.locator(".kb-composer").evaluate((form) => (form as HTMLFormElement).requestSubmit());
		await expect(page.getByText(/the tests I added\./)).toBeInViewport();
		await expect
			.poll(async () => {
				const newest = (await page.locator(".kb-transcript .kb-entry").last().boundingBox())!;
				return newest.y + newest.height - (await page.locator(".kb-composer__frame").boundingBox())!.y;
			})
			.toBeLessThanOrEqual(0);
		await expect.poll(() => toEnd(page)).toBe(0);
		await expect(page.getByRole("button", { name: "Jump to latest" })).toHaveCount(0);
	});

	test("something tall that arrives right after a long draft was sent does not stop the chat from following", async ({ page }) => {
		test.skip(REAL, "the fake backend streams the reply");
		await page.emulateMedia({ reducedMotion: "no-preference" });
		await page.goto("/bots/reviewer");
		await expect(page.getByRole("log").getByText("I left both as review comments.")).toBeInViewport();
		await page.evaluate(() => {
			const now = window.setTimeout.bind(window);
			window.setTimeout = ((run: () => void, ms?: number) => now(run, ms || 150)) as typeof window.setTimeout;
		});
		await message(page).fill(lines(3));
		await expect.poll(() => page.locator(".kb-composer__frame").evaluate((frame) => frame.getAnimations().length)).toBe(0);
		await expect.poll(() => toEnd(page)).toBe(0);
		const spaces = await page.evaluate(async () => {
			const inner = document.querySelector<HTMLElement>(".kb-transcript__inner")!;
			const seen: string[] = [];
			document.querySelector<HTMLFormElement>(".kb-composer")!.requestSubmit();
			for (let frame = 0; frame < 24; frame++) {
				await new Promise((resolve) => requestAnimationFrame(resolve));
				const space = getComputedStyle(inner).paddingBottom;
				if (space !== seen.at(-1)) seen.push(space);
			}
			return seen;
		});
		expect(spaces.length).toBeLessThanOrEqual(2);
		expect(spaces.at(-1)).toBe("120px");
		await expect(page.getByText(/the tests I added\./)).toBeInViewport();
		await expect.poll(() => toEnd(page)).toBe(0);
		await expect(page.getByRole("button", { name: "Jump to latest" })).toHaveCount(0);
	});

	test("the welcome of an empty chat does not move with the suggestions in the box", async ({ page }) => {
		test.skip(REAL, "clears the chat");
		await page.goto("/bots/reviewer?clear=1");
		await page.getByRole("dialog").getByRole("button", { name: "Clear chat" }).click();
		await expect(message(page)).toHaveAttribute("placeholder", /^Try/);
		await expect.poll(async () => (await message(page).boundingBox())!.height).toBeGreaterThan(30);
		const welcome = page.locator(".kb-intro");
		const before = (await welcome.boundingBox())!;
		await message(page).fill("h");
		await expect.poll(async () => (await message(page).boundingBox())!.height).toBeLessThan(30);
		await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
		expect((await welcome.boundingBox())!.y).toBeCloseTo(before.y, 0);
	});

	test("files over a full message box settle at once and stay under the toolbar", async ({ page }) => {
		await page.addInitScript(() => {
			const late: string[] = [];
			Object.assign(window, { late });
			addEventListener("error", (event) => late.push(event.message));
		});
		await page.setViewportSize({ width: 852, height: 200 });
		await page.goto("/bots/reviewer");
		await message(page).fill(lines(12));
		const files = Array.from({ length: 8 }, (_, n) => ({ name: `notes-number-${n}.txt`, mimeType: "text/plain", buffer: Buffer.from("notes") }));
		await page.locator('.kb-composer input[type="file"]').setInputFiles(files);
		await expect(page.getByText("notes-number-7.txt")).toHaveCount(1);
		const room = async () => {
			const toolbar = (await page.locator(".kb-toolbar").first().boundingBox())!;
			return (await page.locator(".kb-composer__frame").boundingBox())!.y - toolbar.y - toolbar.height;
		};
		await expect.poll(room).toBeGreaterThan(0);
		await message(page).evaluate((field) => {
			const clipboardData = new DataTransfer();
			clipboardData.setData("text/plain", "long ".repeat(1_000));
			field.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
		});
		await expect(page.getByRole("group", { name: "Long paste" })).toHaveCount(1);
		await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
		await expect.poll(room).toBeGreaterThan(0);
		expect(await page.evaluate(() => (window as unknown as { late: string[] }).late)).toEqual([]);
	});

	test("a call gives the chat back the room a tall message box took", async ({ page }) => {
		await page.goto("/bots/reviewer");
		const room = () => page.locator(".kb-transcript__inner").evaluate((el) => parseFloat(getComputedStyle(el).paddingBottom));
		await expect.poll(room).toBe(120);
		await message(page).evaluate((field) => {
			const clipboardData = new DataTransfer();
			clipboardData.setData("text/plain", "long ".repeat(1_000));
			field.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
		});
		await expect.poll(room).toBeGreaterThan(150);
		await page.getByRole("button", { name: "Voice call", exact: true }).click();
		await expect(message(page)).toHaveCount(0);
		await expect.poll(room).toBe(120);
	});

	test("a file over a full message box leaves it still", async ({ page }) => {
		await page.setViewportSize({ ...phone, height: 300 });
		await page.goto("/bots/reviewer");
		await message(page).fill(lines(12));
		await page.locator('.kb-composer input[type="file"]').setInputFiles([{ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("notes") }]);
		await expect(page.getByText("notes.txt")).toBeVisible();
		const heights = () =>
			page.locator(".kb-composer__body").evaluate(async (body) => {
				const seen = new Set<number>();
				for (let frame = 0; frame < 12; frame++) {
					await new Promise((resolve) => requestAnimationFrame(resolve));
					seen.add(body.getBoundingClientRect().height);
				}
				return seen.size;
			});
		await expect.poll(heights).toBe(1);
	});
});

test("a field in a popover has text large enough that an iPhone does not zoom into it", async ({ page }) => {
	await page.goto("/bots/reviewer?pane=details");
	await page.getByRole("combobox", { name: "Model", exact: true }).click();
	const search = page.locator(".kb-floating input").first();
	await expect(search).toHaveCSS("font-size", "16px");
});
