import { defaultSeed } from "@heygofer/protocol";
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";

async function openBlank(page: Page, more = "") {
	const seed = defaultSeed();
	const base = seed.bots.find((bot) => bot.id === "inbox")!;
	seed.bots.push({
		...base,
		id: "fresh",
		name: "Fresh",
		purpose: "",
		instructions: "",
		starters: undefined,
		appIds: [],
		main: false,
		pinned: false,
		unread: 0,
	});
	const name = `fresh-${Array.from({ length: 8 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("")}`;
	await page.route(`**/__seed/${name}.json`, (route) => route.fulfill({ json: seed }));
	await page.goto(`/bots/fresh?seed=${name}${more}`);
}

test("a pick on a new bot's first question is sent as the owner's answer", async ({ page }) => {
	await openBlank(page);
	await expect(page.getByText("What would you like me to do?")).toBeVisible();
	const card = page.getByRole("group", { name: "What should I help you with first?" });
	for (const choice of ["Research and digging into topics", "Data, spreadsheets and reports", "Something else"])
		await expect(card.getByRole("button", { name: choice })).toBeVisible();
	await card.getByRole("button", { name: "Research and digging into topics" }).focus();
	await page.keyboard.press("c");
	await expect(page.locator(".kb-bubble").filter({ hasText: "Email, calendar and messages" })).toBeVisible();
	await expect(card).toHaveCount(0);
});

test("a pick that waited for more than a day comes back into the message box", async ({ page }) => {
	await openBlank(page, "&refuse=submit:4000");
	await page.getByRole("button", { name: "Research and digging into topics" }).click();
	await expect(page.locator(".kb-bubble").filter({ hasText: "Research and digging into topics" })).toBeVisible();
	await page.clock.setFixedTime(Date.now() + 25 * 3_600_000);
	await expect(page.getByRole("textbox", { name: /message/i }).first()).toHaveValue("Research and digging into topics", { timeout: 15_000 });
	await expect(page.locator("[data-sileo-toast]").filter({ hasText: "A message may not have been sent" })).toHaveCount(1);
});

test("Something else has the bot ask in the owner's words, and the next message answers", async ({ page }) => {
	await openBlank(page);
	const card = page.getByRole("group", { name: "What should I help you with first?" });
	await card.getByRole("button", { name: "Something else" }).click();
	await expect(page.getByText(/Tell me what you'd like help with, in your own words/)).toBeVisible();
	const box = page.getByRole("textbox", { name: /message/i }).first();
	await expect(box).toBeFocused();
	await expect(box).toHaveAttribute("placeholder", "Tell Fresh what you'd like help with");
	await box.fill("Sort my inbox every morning");
	await box.press("Enter");
	await expect(page.locator(".kb-bubble").filter({ hasText: "Sort my inbox every morning" })).toBeVisible();
});

test("a chat waits for the answer to Something else while another one is open", async ({ page }) => {
	await openBlank(page);
	await page.getByRole("button", { name: "Something else" }).click();
	const box = page.getByRole("textbox", { name: /message/i }).first();
	await box.fill("Sort my inbox every morning");
	await page.getByRole("link", { name: /^Reviewer/ }).first().click();
	await expect(box).toHaveValue("");
	await page.getByRole("link", { name: /^Fresh/ }).first().click();
	await expect(box).toHaveValue("Sort my inbox every morning");
	await expect(box).toHaveAttribute("placeholder", "Tell Fresh what you'd like help with");
	await expect(page.getByText(/Tell me what you'd like help with, in your own words/)).toBeVisible();
	await expect(page.getByRole("button", { name: "Something else" })).toBeDisabled();
	await box.press("Enter");
	await expect(page.locator(".kb-bubble").filter({ hasText: "Sort my inbox every morning" })).toBeVisible();
	await expect(box).toHaveAttribute("placeholder", "Message Fresh");
});

test("a file on its way locks the first question and answers nothing", async ({ page }) => {
	await openBlank(page, "&slow=uploadFile:2500");
	const other = page.getByRole("button", { name: "Something else" });
	await expect(other).toBeEnabled();
	await page.locator("input[type=file]").first().setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("notes") });
	await page.getByRole("textbox", { name: /message/i }).first().press("Enter");
	await expect(other).toBeDisabled();
	await expect(other).toHaveAttribute("aria-pressed", "false");
	await expect(page.getByText(/Tell me what you'd like help with, in your own words/)).toHaveCount(0);
});

test("closing the first question brings back the usual first moves, and it stays closed", async ({ page }) => {
	await openBlank(page);
	await page.getByRole("button", { name: "Something else" }).click();
	const box = page.getByRole("textbox", { name: /message/i }).first();
	await expect(box).toHaveAttribute("placeholder", /^Tell Fresh/);
	await page.getByRole("button", { name: "Close question" }).click();
	await expect(box).not.toHaveAttribute("placeholder", /^Tell Fresh/);
	await expect(page.getByRole("group", { name: "What should I help you with first?" })).toHaveCount(0);
	await expect(page.getByRole("list", { name: "Things to ask" })).toBeVisible();
	await page.reload();
	await expect(page.getByRole("list", { name: "Things to ask" })).toBeVisible();
	await expect(page.getByRole("group", { name: "What should I help you with first?" })).toHaveCount(0);
});

test("a new bot's row in the sidebar shows its greeting until the chat starts", async ({ page }) => {
	await openBlank(page);
	const row = page.getByRole("link", { name: /^Fresh/ }).locator('[data-ref="row-preview"]');
	await expect(row).toHaveText("Hi, I'm Fresh. What would you like me to do?");
});
