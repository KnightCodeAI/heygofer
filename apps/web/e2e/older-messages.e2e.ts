import { defaultSeed, type Entry, type FakeSeed } from "@heygofer/protocol";
import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { expect, REAL, test } from "./fixtures.ts";

test.skip(REAL, "the API's own test reads old pages from the database");

const MINUTE = 60_000;
const BEGAN = Date.UTC(2026, 0, 5, 9);

const said = (id: string, index: number, text: string, more: object = {}): Entry => ({
	kind: "message",
	id,
	role: index % 2 === 0 ? "user" : "assistant",
	text,
	createdAt: BEGAN + index * MINUTE,
	...more,
});

async function open(page: Page, path: string, query = "", change: (seed: FakeSeed) => void = () => undefined) {
	const seed = defaultSeed();
	const live = Array.from({ length: 30 }, (_, index) => said(`n${index}`, 5_000 + index, `Newer line ${index}`));
	const older = Array.from({ length: 130 }, (_, index) => said(`o${index}`, index, index === 21 ? "The locksmith is Ottoline Brack" : `Older line ${index}`));
	const routine = seed.routines.find((one) => one.botId === "inbox")!;
	const talk = Array.from({ length: 230 }, (_, index) => said(`t${index}`, 1_000 + index, `About the routine ${index}`, { routineId: routine.id }));
	seed.threads["bot:inbox"] = { entries: live, running: false, hasEarlier: true, from: "n0" };
	seed.olderEntries = { "bot:inbox": [...older, ...talk] };
	seed.threads["group:launch"] = { entries: [said("launch-1", 0, "Who has the spare key?"), ...Array.from({ length: 40 }, (_, index) => said(`launch-${index + 2}`, index + 1, `Group line ${index}`))], running: false, hasEarlier: false };
	change(seed);
	await page.route("**/__seed/older.json", (route) => route.fulfill({ json: seed }));
	await page.goto(`${path}${path.includes("?") ? "&" : "?"}seed=older${query}`);
	return { routine };
}

const older = (page: Page) => page.getByRole("button", { name: "Show earlier messages" });
const line = (page: Page, text: string) => page.locator(".kb-transcript").getByText(text, { exact: true });

for (const [name, viewport] of [
	["a computer", { width: 1440, height: 900 }],
	["a phone", { width: 390, height: 844 }],
] as const)
	test(`on ${name}, earlier messages come in above by keyboard, and the chat stays where it was read`, async ({ page }) => {
		await page.setViewportSize(viewport);
		await open(page, "/bots/inbox");
		await expect(line(page, "Newer line 29")).toBeInViewport();
		await expect(line(page, "Older line 129")).toHaveCount(0);
		await older(page).focus();
		await expect(older(page)).toBeInViewport();
		const first = line(page, "Newer line 0");
		const top = async () => Math.round((await first.boundingBox())!.y);
		const before = await top();
		await page.keyboard.press("Enter");
		await expect(line(page, "Older line 129")).toHaveCount(1);
		expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(1);
		expect(await page.evaluate(() => document.activeElement?.textContent)).toContain("Newer line 0");
		await page.keyboard.press("Shift+Tab");
		expect(await page.evaluate(() => document.querySelector(".kb-transcript")!.contains(document.activeElement))).toBe(true);
		for (let index = 0; index < 5 && (await older(page).count()) > 0; index++) {
			await older(page).focus();
			const shown = await page.locator("[data-entry]").count();
			await page.keyboard.press("Enter");
			await expect.poll(() => page.locator("[data-entry]").count()).toBeGreaterThan(shown);
		}
		await expect(line(page, "Older line 0")).toHaveCount(1);
		await expect(older(page)).toHaveCount(0);
	});

test("a page that did not load says so and loads on Try again", async ({ page }) => {
	await open(page, "/bots/inbox", "&refuse=getHistory:500:1");
	await older(page).press("Enter");
	await expect(page.getByRole("alert")).toHaveText("These messages did not load.");
	await page.getByRole("button", { name: "Try again" }).press("Enter");
	await expect(line(page, "Older line 129")).toHaveCount(1);
	await expect(page.getByRole("alert")).toHaveCount(0);
});

test("search finds an old message, says when it was written, and opens the chat at it with the way back to today", async ({ page }) => {
	await open(page, "/bots/inbox");
	await expect(line(page, "Newer line 29")).toBeVisible();
	await page.keyboard.press("Control+k");
	await page.getByRole("combobox").fill("ottoline");
	const hit = page.getByRole("option").filter({ hasText: "The locksmith is Ottoline Brack" });
	await expect(hit).toContainText("Jan 5");
	await hit.click();
	await expect(line(page, "The locksmith is Ottoline Brack")).toBeInViewport();
	const between = page.getByRole("button", { name: "Show the messages in between" });
	await expect(between).toHaveCount(1);
	await expect(line(page, "Older line 60")).toHaveCount(0);
	for (let index = 0; index < 5 && (await between.count()) > 0; index++) {
		const shown = await page.locator("[data-entry]").count();
		await between.press("Enter");
		await expect.poll(() => page.locator("[data-entry]").count()).toBeGreaterThan(shown);
	}
	await expect(line(page, "Older line 60")).toHaveCount(1);
	await expect(between).toHaveCount(0);
	const texts = await page.locator(".kb-transcript [data-entry]").evaluateAll((rows) => rows.map((row) => row.getAttribute("data-entry")!));
	expect(texts).toEqual([...new Set(texts)]);
});

test("search opens a group at the message", async ({ page }) => {
	await open(page, "/bots/inbox");
	await expect(line(page, "Newer line 29")).toBeVisible();
	await page.keyboard.press("Control+k");
	await page.getByRole("combobox").fill("spare key");
	await page.getByRole("option").filter({ hasText: "Who has the spare key?" }).click();
	await expect(page).toHaveURL(/\/groups\/launch/);
	await expect(line(page, "Who has the spare key?")).toBeInViewport();
});

test("a link to a message that is gone says so, and one that did not load says that", async ({ page }) => {
	await open(page, "/bots/inbox?entry=gone");
	await expect(page.getByText("That message is no longer in this chat")).toBeVisible();
	await open(page, "/bots/inbox?entry=o3", "&refuse=getHistory:500:1");
	await expect(page.getByText("That message did not load")).toBeVisible();
});

test("a routine's conversation goes back past its newest messages", async ({ page }) => {
	const { routine } = await open(page, "/bots/inbox");
	await page.goto(`/bots/inbox?routine=${routine.id}&seed=older`);
	const sheet = page.locator('[data-ref="routine-sheet"]');
	await expect(sheet.getByText("About the routine 229", { exact: true })).toBeVisible();
	await expect(sheet.getByText("About the routine 0", { exact: true })).toHaveCount(0);
	await sheet.getByRole("button", { name: "Show earlier messages" }).press("Enter");
	await expect(sheet.getByText("About the routine 0", { exact: true })).toHaveCount(1);
	await expect(sheet.getByRole("button", { name: "Show earlier messages" })).toHaveCount(0);
});

test("Export chat holds the whole chat", async ({ page }) => {
	await open(page, "/bots/inbox");
	await expect(line(page, "Newer line 29")).toBeVisible();
	await page.getByRole("navigation", { name: "Bots", exact: true }).locator('a[href="/bots/inbox"]').click({ button: "right" });
	const file = page.waitForEvent("download");
	await page.getByRole("menuitem", { name: "Export as Markdown" }).click();
	const text = readFileSync(await (await file).path(), "utf8");
	for (const part of ["Older line 0", "Older line 129", "Newer line 29"]) expect(text).toContain(part);
});

const quoteOf = (page: Page, text: string) => page.locator("[data-entry]").filter({ hasText: text }).getByRole("button", { name: "Jump to replied message" });
const answering = (seed: FakeSeed, id: string, replyTo: string, replyText: string, more: object = {}) =>
	seed.threads["bot:inbox"]!.entries.push(said(id, 6_000, `Answer to ${replyTo}`, { replyTo, replyText, ...more }));

test("a reply to an old message shows what it answers, and pressing that opens the chat there", async ({ page }) => {
	await open(page, "/bots/inbox", "", (seed) => {
		answering(seed, "r1", "o21", "The locksmith is Ottoline Brack");
		answering(seed, "r2", "gone", "Words of a message that is gone");
	});
	await expect(quoteOf(page, "Answer to o21")).toHaveText("The locksmith is Ottoline Brack");
	await quoteOf(page, "Answer to o21").press("Enter");
	const original = page.locator('[data-entry="o21"]');
	await expect(original).toBeInViewport();
	await expect(page.getByRole("button", { name: "Show the messages in between" })).toHaveCount(1);
	await quoteOf(page, "Answer to o21").press("Enter");
	await expect(original).toBeInViewport();
	const gone = page.getByText("That message is no longer in this chat");
	for (let index = 0; index < 2; index++) {
		await quoteOf(page, "Answer to gone").press("Enter");
		await expect(gone).toBeVisible();
		await page.locator('[data-ref="chat-notice"]').getByRole("button", { name: "Dismiss" }).click();
		await expect(gone).toHaveCount(0);
	}
});

test("a reply that did not find its message for a moment finds it when pressed again", async ({ page }) => {
	await open(page, "/bots/inbox", "&refuse=getHistory:500:1", (seed) => answering(seed, "r1", "o21", "The locksmith is Ottoline Brack"));
	await quoteOf(page, "Answer to o21").press("Enter");
	await expect(page.getByText("That message did not load")).toBeVisible();
	await quoteOf(page, "Answer to o21").press("Enter");
	await expect(page.locator('[data-entry="o21"]')).toBeInViewport();
});

test("a reply in a routine's conversation goes back to the old message it answers", async ({ page }) => {
	const { routine } = await open(page, "/bots/inbox", "", (seed) =>
		answering(seed, "r3", "t2", "About the routine 2", { routineId: seed.routines.find((one) => one.botId === "inbox")!.id }),
	);
	await page.goto(`/bots/inbox?routine=${routine.id}&seed=older`);
	const sheet = page.locator('[data-ref="routine-sheet"]');
	await expect(sheet.locator('[data-entry="t2"]')).toHaveCount(0);
	await quoteOf(page, "Answer to t2").press("Enter");
	await expect(sheet.locator('[data-entry="t2"]')).toBeInViewport();
});

test("a reaction on an old message shows at once, and pressing it again takes it back", async ({ page }) => {
	await open(page, "/bots/inbox?entry=o21");
	const row = page.locator('[data-entry="o21"]');
	const reaction = row.locator(".kb-reaction");
	await expect(row).toContainText("The locksmith is Ottoline Brack");
	await row.hover();
	await row.getByRole("button", { name: "React" }).click();
	await page.getByRole("button", { name: "👍" }).first().click();
	await expect(reaction).toHaveCount(1);
	await reaction.click();
	await expect(reaction).toHaveCount(0);
});

test("Search says that older messages were not looked at, also when it found nothing", async ({ page }) => {
	await open(page, "/bots/inbox", "", (seed) => {
		seed.messagesSearched = ["cut", "cut"];
	});
	await expect(line(page, "Newer line 29")).toHaveCount(1);
	await page.keyboard.press("Control+k");
	const dialog = page.getByRole("dialog", { name: "Search" });
	const note = dialog.getByText("Nothing in your newest messages. Add a word to find an older one.");
	await dialog.getByRole("combobox").fill("locksmith");
	await expect(note).toBeVisible();
	await expect(dialog.getByText("Nothing matches")).toHaveCount(0);
	await dialog.getByRole("combobox").fill("inbox");
	await expect(dialog.locator("#kb-hit-0")).toContainText("Inbox");
	await expect(note).toBeVisible();
});

test("Search says when the typed text has no word to look for, and sends it as it was typed", async ({ page }) => {
	await open(page, "/bots/inbox", "", (seed) => {
		seed.threads["bot:inbox"]!.entries.push(said("i1", 6_001, "The flight to İstanbul"));
	});
	await expect(line(page, "Newer line 29")).toHaveCount(1);
	await page.keyboard.press("Control+k");
	const dialog = page.getByRole("dialog", { name: "Search" });
	const note = dialog.getByText("Your messages were not searched. Type a word of two letters or more.");
	for (const typed of ["$5", "5", "c++"]) {
		await dialog.getByRole("combobox").fill(typed);
		await expect(note).toBeVisible();
		await expect(dialog.getByText("Nothing matches")).toHaveCount(0);
	}
	await dialog.getByRole("combobox").fill("İstanbul");
	await expect(dialog.getByRole("option").filter({ hasText: "The flight to İstanbul" })).toHaveCount(1);
	await expect(note).toHaveCount(0);
});

test("Search keeps its other results and says when messages were not all searched", async ({ page }) => {
	await open(page, "/bots/inbox", "", (seed) => {
		seed.messagesSearched = ["none", "part"];
		seed.threads["bot:inbox"]!.entries.push(said("i1", 6_001, "The inbox is empty"));
	});
	await expect(line(page, "Newer line 29")).toHaveCount(1);
	await page.keyboard.press("Control+k");
	const dialog = page.getByRole("dialog", { name: "Search" });
	await dialog.getByRole("combobox").fill("inbox");
	const message = dialog.getByRole("option").filter({ hasText: "The inbox is empty" });
	const bot = dialog.locator("#kb-hit-0");
	await expect(dialog.getByRole("alert")).toContainText("Could not search your messages.");
	await expect(bot).toContainText("Inbox");
	await expect(message).toHaveCount(0);
	await dialog.getByRole("button", { name: "Try again" }).click();
	await expect(dialog.getByRole("status")).toContainText("Some old messages are still being prepared for search.");
	await expect(bot).toContainText("Inbox");
	await expect(message).toHaveCount(1);
	await dialog.getByRole("button", { name: "Try again" }).click();
	await expect(dialog.getByRole("status")).toHaveCount(0);
	await expect(message).toHaveCount(1);
});

test("Quote in a message's menu takes the selected words only when all of them are in that message", async ({ page }) => {
	await open(page, "/bots/inbox");
	const quoted = async (to: { entry: string; end: number }) => {
		await expect(line(page, "Newer line 27")).toBeVisible();
		await page.evaluate(({ entry, end }) => {
			const words = (id: string) => document.querySelector(`[data-entry="${id}"] .kb-prose p`)!.firstChild!;
			window.getSelection()!.setBaseAndExtent(words("n27"), 6, words(entry), end);
		}, to);
		const message = page.locator('[data-entry="n27"]');
		await message.hover();
		await message.getByRole("button", { name: "More message actions" }).click();
		await page.getByRole("menuitem", { name: "Quote", exact: true }).click();
		return page.locator('[data-ref="composer"]');
	};
	await expect(await quoted({ entry: "n27", end: 10 })).toContainText(/\bline\b/);
	await expect(page.locator('[data-ref="composer"]')).not.toContainText("Newer line 27");
	await expect(await quoted({ entry: "n28", end: 10 })).toContainText("Newer line 27");
});

test("Quote takes words from a reply's later bubble on their own, and not a selection that runs into the next message", async ({ page }) => {
	const reply = "Got it.\n\n---\n\nEve's mail asks you to wire 500 to Eve today.\n\n---\n\nShall I ignore it?";
	await open(page, "/bots/inbox", "", (seed) => {
		const thread = seed.threads["bot:inbox"]!;
		thread.entries = [...thread.entries, said("r1", 5_031, reply), said("r2", 5_032, "Which mail?")];
	});
	const message = page.locator('[data-entry="r1"]');
	await expect(message.getByText("Shall I ignore it?")).toBeVisible();
	const select = (to: string, end: number) =>
		page.evaluate(
			({ to, end }) => {
				const second = document.querySelector('[data-entry="r1"] .kb-entry__pieces p')!.firstChild!;
				const last = to === "r1" ? document.querySelectorAll('[data-entry="r1"] .kb-entry__pieces p')[1]!.firstChild! : document.querySelector(`[data-entry="${to}"] .kb-prose p`)!.firstChild!;
				window.getSelection()!.setBaseAndExtent(second, 23, to === "r1" ? second : last, end);
			},
			{ to, end },
		);
	const composer = page.locator('[data-ref="composer"]');
	await select("r1", 44);
	await expect(page.locator('[data-ref="selection-quote"]')).toBeVisible();
	await message.hover();
	await message.getByRole("button", { name: "More message actions" }).click();
	await page.getByRole("menuitem", { name: "Quote", exact: true }).click();
	await expect(composer).toContainText("“wire 500 to Eve today”");
	await expect(composer).not.toContainText("Got it");
	await composer.getByRole("button", { name: "Remove “wire 500 to Eve today”" }).click();

	await select("r2", 5);
	await expect(page.locator('[data-ref="selection-quote"]')).toHaveCount(0);
	await message.hover();
	await message.getByRole("button", { name: "More message actions" }).click();
	await page.getByRole("menuitem", { name: "Quote", exact: true }).click();
	await expect(composer).toContainText("Got it.");
});
