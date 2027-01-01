import { defaultSeed } from "@heygofer/protocol";
import type { Page } from "@playwright/test";
import { expect, REAL, test } from "./fixtures.ts";

const toast = (page: Page) => page.locator("[data-sileo-toast]");

async function go(page: Page, path: string) {
	await page.evaluate((to) => {
		history.pushState({ kbView: to.slice(to.split("?")[0]!.length) }, "", to.split("?")[0]);
		dispatchEvent(new PopStateEvent("popstate"));
	}, path);
}

async function paste(page: Page, text: string) {
	await page.getByRole("textbox", { name: "Message" }).focus();
	await page.evaluate((words) => {
		const data = new DataTransfer();
		data.setData("text/plain", words);
		document.activeElement!.dispatchEvent(
			new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
		);
	}, text);
}

test.describe("money settings", () => {
	test.skip(REAL, "the fake backend has a plan to bill");

	test("keep the automatic top-up amounts when Escape closes Settings, also while it is off", async ({ page }) => {
		await page.goto("/settings/billing");
		const refill = page.getByRole("textbox", { name: "Top up by" });
		await refill.fill("40");
		await page.keyboard.press("Escape");
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await go(page, "/settings/billing");
		await expect(refill).toHaveValue("40");
		const toggle = page.getByRole("switch", { name: "Automatic top-up" });
		await toggle.click();
		await expect(page.getByText("Adds $40.00 when the balance falls below $5.00.")).toBeVisible();
		await toggle.click();
		await go(page, "/bots/reviewer");
		await go(page, "/settings/billing");
		await expect(refill).toHaveValue("40");
	});

	test("say an amount that cannot be used, instead of putting another in its place", async ({ page }) => {
		await page.goto("/settings/billing");
		await page.getByRole("textbox", { name: "Top up by" }).fill("2");
		await page.getByRole("switch", { name: "Automatic top-up" }).click();
		await expect(toast(page).first()).toContainText("The smallest top-up is $5.00.");
		await expect(page.getByRole("switch", { name: "Automatic top-up" })).not.toBeChecked();
	});

	test("keep a custom spending limit when Back takes the field away", async ({ page }) => {
		await page.goto("/settings/billing");
		await page.getByRole("combobox", { name: "Spending limit" }).click();
		await page.getByRole("option", { name: "Custom…" }).click();
		await page.getByRole("textbox", { name: "Custom spending limit, in dollars" }).fill("75");
		await go(page, "/bots/reviewer");
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await go(page, "/settings/billing");
		await expect(page.getByRole("combobox", { name: "Spending limit" })).toContainText("$75");
	});

	test("do not take 7,50 for a cap of $750", async ({ page }) => {
		await page.goto("/settings/usage");
		const caps = page.locator('[data-ref="usage-caps"]');
		await caps.getByRole("button", { name: /All bots/ }).first().click();
		const day = caps.getByRole("textbox", { name: "All bots: dollars per day" });
		await day.fill("7,50");
		await caps.getByRole("button", { name: /^Save/ }).click();
		await expect(caps.getByText("Dollars per day takes an amount, like 2.50.")).toBeVisible();
		await expect(day).toBeFocused();
	});

	test("let Escape leave the custom limit and stay in Settings", async ({ page }) => {
		await page.goto("/settings/billing");
		const limit = page.getByRole("combobox", { name: "Spending limit" });
		await limit.click();
		await page.getByRole("option", { name: "Custom…" }).click();
		const field = page.getByRole("textbox", { name: "Custom spending limit, in dollars" });
		await field.fill("75");
		await page.keyboard.press("Escape");
		await expect(field).toHaveCount(0);
		await expect(page.getByRole("dialog")).toBeVisible();
		await expect(limit).toContainText("$20");
	});

	test("say it when the server refuses a spending limit", async ({ page }) => {
		await page.goto("/settings/billing?refuse=setSpendingLimit:500");
		await page.getByRole("combobox", { name: "Spending limit" }).click();
		await page.getByRole("option", { name: "$50" }).click();
		await expect(toast(page).first()).toContainText("Your spending limit did not change");
		await expect(page.getByRole("combobox", { name: "Spending limit" })).toContainText("$20");
	});

	test("open one checkout for two presses of Add credits", async ({ page }) => {
		let opened = 0;
		page.on("popup", () => opened++);
		await page.goto("/settings/billing?slow=topUp:700");
		await page.getByRole("button", { name: "Add credits" }).dblclick();
		await expect(page.getByRole("button", { name: "Opening…" })).toBeDisabled();
		await expect(page.getByRole("button", { name: "Add credits" })).toBeEnabled();
		expect(opened).toBe(1);
	});
});

test.describe("what was typed", () => {
	test("a long paste goes with the message as a file, and comes back with it when it is refused", async ({ page }) => {
		await page.goto("/bots/reviewer?refuse=uploadFile");
		await paste(page, "line of text\n".repeat(800));
		await expect(page.getByRole("group", { name: "Long paste" })).toBeVisible();
		await page.getByRole("textbox", { name: "Message" }).fill("Summarise this");
		await page.keyboard.press("Enter");
		await expect(page.getByRole("group", { name: "Long paste" })).toHaveCount(0);
		await expect(page.getByTestId("attachment")).toContainText("pasted-1.txt");
		await expect(page.getByRole("textbox", { name: "Message" })).toHaveValue("Summarise this");
	});

	test("a long paste is sent with Enter when nothing else is typed", async ({ page }) => {
		await page.goto("/bots/reviewer?refuse=uploadFile");
		await paste(page, "line of text\n".repeat(800));
		await expect(page.getByRole("button", { name: "Send" })).toBeEnabled();
		await page.keyboard.press("Enter");
		await expect(page.getByRole("group", { name: "Long paste" })).toHaveCount(0);
		await expect(page.getByTestId("attachment")).toContainText("pasted-1.txt");
	});

	test("a second long paste keeps the first one", async ({ page }) => {
		await page.goto("/bots/reviewer");
		await paste(page, "first line\n".repeat(800));
		await paste(page, "second line\n".repeat(900));
		await expect(page.getByTestId("attachment")).toContainText("pasted-1.txt");
		await expect(page.getByText("Pasted 10,800 characters")).toBeVisible();
		await page.getByRole("button", { name: "Remove Pasted 10,800 characters" }).click();
		await expect(page.getByRole("group", { name: "Long paste" })).toHaveCount(0);
	});

	test("a page's new title is kept when Back closes the page", async ({ page }) => {
		await page.goto("/bots/reviewer?page=weekly");
		await page.getByRole("button", { name: /, rename$/ }).click();
		await page.getByRole("textbox", { name: "Page title" }).fill("Report of the week");
		await go(page, "/bots/reviewer");
		await expect(page.getByRole("textbox", { name: "Page title" })).toHaveCount(0);
		await go(page, "/bots/reviewer?page=weekly");
		await expect(page.getByRole("button", { name: "Report of the week, rename" })).toBeVisible();
	});

	test("Back does not put an old title over a newer one after Escape in the title", async ({ page }) => {
		await page.goto("/bots/chief/library?page=weekly");
		const rename = page.getByRole("button", { name: /, rename$/ });
		await rename.click();
		await page.keyboard.press("Escape");
		await expect(rename).toBeVisible();
		await page.evaluate(() => {
			const answer = Response.json.bind(Response);
			Response.json = (body, init) => {
				if ((body as { id?: string } | null)?.id !== "weekly") return answer(body, init);
				Response.json = answer;
				return answer(Object.assign(body as object, { title: "Renamed by the bot" }), init);
			};
		});
		await page.getByRole("button", { name: "More actions for Weekly report" }).focus();
		await page.keyboard.press("Enter");
		await page.getByRole("menuitem", { name: /^(Pin|Unpin)/ }).press("Enter");
		await expect(rename).toHaveText(/Renamed by the bot/);
		await go(page, "/bots/chief");
		await expect(rename).toHaveCount(0);
		await go(page, "/bots/chief?page=weekly");
		await expect(rename).toHaveText(/Renamed by the bot/);
		await rename.click();
		await expect(page.getByRole("textbox", { name: "Page title" })).toHaveValue("Renamed by the bot");
	});

	test("a page's new title stays while it is being saved, and when the field is opened again", async ({ page }) => {
		await page.goto("/bots/reviewer?page=weekly&slow=updatePage:1500");
		const rename = page.getByRole("button", { name: /, rename$/ });
		const field = page.getByRole("textbox", { name: "Page title" });
		await rename.click();
		await field.fill("Report of the week");
		await field.press("Enter");
		await expect(rename).toHaveText(/Report of the week/, { timeout: 1_000 });
		await rename.click();
		await expect(field).toHaveValue("Report of the week");
		await field.fill("Report of March");
		await field.press("Enter");
		await go(page, "/bots/reviewer");
		await page.waitForTimeout(3_500);
		await go(page, "/bots/reviewer?page=weekly");
		await expect(rename).toHaveText(/Report of March/);
	});

	test("a page's new title that is refused is in the field when it is opened again", async ({ page }) => {
		await page.goto("/bots/reviewer?page=weekly&refuse=updatePage:409:1");
		const rename = page.getByRole("button", { name: /, rename$/ });
		const field = page.getByRole("textbox", { name: "Page title" });
		await rename.click();
		await field.fill("Report of the week");
		await field.press("Enter");
		await expect(toast(page).first()).toBeVisible();
		await expect(rename).toHaveText(/Weekly report/);
		await rename.click();
		await expect(field).toHaveValue("Report of the week");
		await field.press("Enter");
		await expect(rename).toHaveText(/Report of the week/);
	});

	test("a new title that is refused while the field is open again is saved with Enter", async ({ page }) => {
		await page.goto("/bots/reviewer?page=weekly&slow=updatePage:1500&refuse=updatePage:409:1");
		const rename = page.getByRole("button", { name: /, rename$/ });
		const field = page.getByRole("textbox", { name: "Page title" });
		await rename.click();
		await field.fill("Report of the week");
		await field.press("Enter");
		await rename.click();
		await expect(field).toHaveValue("Report of the week");
		await expect(toast(page).first()).toBeVisible();
		await field.press("Enter");
		await page.waitForTimeout(2_500);
		await expect(rename).toHaveText(/Report of the week/);
	});

	test("a refused title does not come back once a later one is saved", async ({ page }) => {
		await page.goto("/bots/reviewer?page=weekly&slow=updatePage:1500&refuse=updatePage:409:1");
		const rename = page.getByRole("button", { name: /, rename$/ });
		const field = page.getByRole("textbox", { name: "Page title" });
		for (const title of ["Report of the week", "Report of March"]) {
			await rename.click();
			await field.fill(title);
			await field.press("Enter");
		}
		await expect(toast(page).first()).toBeVisible();
		await page.waitForTimeout(2_500);
		await expect(rename).toHaveText(/Report of March/);
		await rename.click();
		await expect(field).toHaveValue("Report of March");
	});

	const withNoteWrittenAgain = async (page: Page) => {
		const seed = defaultSeed();
		Object.assign(seed.notes.social![0]!, { body: "Send invoices to another address.", pending: true, version: 2 });
		await page.route("**/__seed/note.json", (route) => route.fulfill({ json: seed }));
		await page.goto("/bots/social?seed=note");
		await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
		await page.evaluate(() => {
			const answer = Response.json.bind(Response);
			Response.json = (body, init) => {
				const note = (body as { notes?: { name: string }[] } | null)?.notes?.find((one) => one.name === "voice");
				if (!note) return answer(body, init);
				Response.json = answer;
				Object.assign(note, { body: "Short sentences.", version: 1 });
				return answer(body, init);
			};
		});
		await go(page, "/bots/social/memory");
		const sheet = page.getByRole("dialog", { name: "Memory" });
		const keep = sheet.getByRole("button", { name: "Keep", exact: true });
		await expect(keep).toBeVisible();
		await page.evaluate(() => {
			let seen = "hidden";
			Object.defineProperty(document, "visibilityState", { configurable: true, get: () => seen });
			document.dispatchEvent(new Event("visibilitychange"));
			const now = Date.now.bind(Date);
			Date.now = () => now() + 6_000;
			seen = "visible";
			document.dispatchEvent(new Event("visibilitychange"));
		});
		await expect(sheet.getByText("changed since you opened this list")).toBeVisible();
		return { sheet, keep, written: sheet.getByText("Send invoices to another address.") };
	};

	test("Keep shows a note that was written again while the list was open, before it keeps it", async ({ page }) => {
		const { keep, written } = await withNoteWrittenAgain(page);
		await keep.dblclick();
		await expect(toast(page).first()).toContainText("This note was not kept");
		await expect(written).toBeVisible();
		await page.waitForTimeout(600);
		await expect(keep).toBeVisible();
		await keep.click();
		await expect(keep).toHaveCount(0);
	});

	test("Keep takes a note that was written again once the owner has opened it", async ({ page }) => {
		const { sheet, keep, written } = await withNoteWrittenAgain(page);
		await sheet.getByRole("button", { name: /changed since you opened this list/ }).click();
		await expect(written).toBeVisible();
		await expect(sheet.getByText("changed since you opened this list")).toHaveCount(0);
		await keep.click();
		await expect(keep).toHaveCount(0);
		await expect(toast(page)).toHaveCount(0);
	});

	test("a title nobody typed in, or typed on another page, is written on no page", async ({ page }) => {
		await page.goto("/bots/chief/library?page=roadmap");
		const rename = page.getByRole("button", { name: /, rename$/ });
		const field = page.getByRole("textbox", { name: "Page title" });
		await expect(rename).toHaveText(/Roadmap/);
		await go(page, "/bots/chief/library?page=weekly");
		await rename.click();
		await field.fill("Report of the week");
		await go(page, "/bots/chief/library?page=roadmap");
		await page.keyboard.press("Enter");
		await expect(rename).toHaveText(/Roadmap/);
		await go(page, "/bots/chief/library?page=weekly");
		await expect(rename).toHaveText(/Report of the week/);
		await rename.click();
		await page.evaluate(() => {
			const answer = Response.json.bind(Response);
			Response.json = (body, init) => {
				if ((body as { id?: string } | null)?.id !== "weekly") return answer(body, init);
				Response.json = answer;
				return answer(Object.assign(body as object, { title: "Renamed by the bot" }), init);
			};
			let seen = "hidden";
			Object.defineProperty(document, "visibilityState", { get: () => seen, configurable: true });
			document.dispatchEvent(new Event("visibilitychange"));
			const now = Date.now.bind(Date);
			Date.now = () => now() + 3_600_000;
			seen = "visible";
			document.dispatchEvent(new Event("visibilitychange"));
		});
		await expect(page.getByRole("dialog", { name: "Renamed by the bot" })).toBeVisible();
		await expect(field).toHaveValue("Report of the week");
		await field.press("Enter");
		await expect(rename).toHaveText(/Renamed by the bot/);
		await page.waitForTimeout(500);
		await expect(rename).toHaveText(/Renamed by the bot/);
	});

	for (const [form, path, field] of [
		["a new vault item", "/settings/vault", "Name"],
		["a new server", "/connectors", "Server address"],
	] as const)
		test(`Escape asks before it throws away ${form}`, async ({ page }) => {
			await page.goto(path);
			if (field === "Name") {
				await page.getByRole("button", { name: "New item" }).click();
				await page.getByRole("menuitem", { name: "API key" }).click();
			} else await page.getByRole("button", { name: "Add your own", exact: true }).click();
			const box = page.getByRole("textbox", { name: field });
			await box.fill("https://example.com");
			await page.keyboard.press("Escape");
			await expect(page.getByRole("dialog", { name: "Discard your changes?" })).toBeVisible();
			await page.keyboard.press("Escape");
			await expect(page.getByRole("dialog", { name: "Discard your changes?" })).toHaveCount(0);
			await expect(box).toHaveValue("https://example.com");
			await page.keyboard.press("Escape");
			await page.getByRole("button", { name: "Discard", exact: true }).click();
			await expect(box).toHaveCount(0);
		});

	test("Escape does not offer to throw away an item that is being saved", async ({ page }) => {
		await page.goto("/settings/vault?new=env&slow=putVault:1500");
		const form = page.getByRole("dialog", { name: "New vault item" });
		await form.getByRole("textbox", { name: "Name", exact: true }).fill("DEPLOY_REGION");
		await form.getByLabel("Value").fill("eu-west");
		await form.getByRole("button", { name: "Save" }).click();
		await expect(form.getByRole("button", { name: "Saving…" })).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(form.getByRole("button", { name: "Saving…" })).toBeVisible();
		await expect(page.getByRole("dialog", { name: "Discard your changes?" })).toHaveCount(0);
		await expect(form).toHaveCount(0);
		await expect(page.getByText("DEPLOY_REGION", { exact: true })).toBeVisible();
	});

	test("a new vault item says so and can be left when the server does not answer", async ({ page }) => {
		await page.clock.install();
		await page.goto("/settings/vault?new=env&slow=putVault:40000");
		const form = page.getByRole("dialog", { name: "New vault item" });
		await form.getByRole("textbox", { name: "Name", exact: true }).fill("DEPLOY_REGION");
		await form.getByLabel("Value").fill("eu-west");
		await form.getByRole("button", { name: "Save" }).click();
		await expect(form.getByRole("button", { name: "Cancel" })).toBeDisabled();
		await page.clock.runFor(31_000);
		await expect(form.getByText("The server did not answer, so this may not be saved.")).toBeVisible();
		await form.getByRole("button", { name: "Cancel" }).click();
		await expect(form).toHaveCount(0);
		await expect(page.getByText("DEPLOY_REGION", { exact: true })).toHaveCount(0);
		await page.clock.runFor(10_000);
		await expect(page.getByText("DEPLOY_REGION", { exact: true })).toBeVisible();
	});

	test("an added server is listed when the answer comes after the form gave up", async ({ page }) => {
		await page.clock.install();
		await page.goto("/connectors?slow=addCustomServer:40000");
		await page.getByRole("button", { name: "Add your own", exact: true }).click();
		const form = page.getByRole("dialog", { name: "Add your own server" });
		await form.getByLabel("Server name").fill("Slow tools");
		await form.getByRole("textbox", { name: "Server address" }).fill("https://slow.example/mcp");
		await form.getByRole("button", { name: "Add server" }).click();
		await page.clock.runFor(31_000);
		await expect(form.getByText("The server did not answer, so this may not be saved.")).toBeVisible();
		await form.getByRole("button", { name: "Cancel" }).click();
		await expect(form).toHaveCount(0);
		await expect(page.getByText("Slow tools", { exact: true })).toHaveCount(0);
		await page.clock.runFor(10_000);
		await expect(page.getByText("Slow tools", { exact: true })).toBeVisible();
	});

	test("says that the edits were saved when only the test run fails", async ({ page }) => {
		await page.goto("/bots/reviewer/routines/rt-ci?refuse=testRoutine:500");
		const sheet = page.getByRole("dialog", { name: "Nightly CI digest" });
		await sheet.getByRole("textbox", { name: "What to do" }).fill("Only list the failures.");
		await sheet.getByRole("button", { name: "Save and test run" }).click();
		await expect(toast(page).first()).toContainText("Saved, but the test run did not start");
		await expect(sheet.getByRole("button", { name: "Test run", exact: true })).toBeEnabled();
	});

	test("a test run saves the edits first, and says so", async ({ page }) => {
		await page.goto("/bots/reviewer/routines/rt-ci");
		const sheet = page.getByRole("dialog", { name: "Nightly CI digest" });
		await expect(sheet.getByRole("button", { name: "Test run", exact: true })).toBeVisible();
		await sheet.getByRole("textbox", { name: "What to do" }).fill("Only list the failures.");
		await sheet.getByRole("button", { name: "Save and test run" }).click();
		await expect(toast(page).first()).toContainText("Saved, and test run started");
		await expect(sheet.getByRole("button", { name: "Test run", exact: true })).toBeEnabled();
		await page.keyboard.press("Escape");
		await expect(sheet).toHaveCount(0);
	});
});
