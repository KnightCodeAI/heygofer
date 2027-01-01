import { defaultSeed } from "@heygofer/protocol";
import type { Locator, Page } from "@playwright/test";
import { expect, REAL, test } from "./fixtures.ts";

const sidebar = (page: Page, name: string) => page.locator(".kb-sidebar").getByRole("button", { name, exact: true });

async function choose(page: Page, name: string) {
	await expect(page.getByRole("menuitem").first()).toBeFocused();
	await page.getByRole("menuitem", { name }).press("Enter");
}

async function scrollsUnder(page: Page, list: Locator, chosen: Locator, rest: "row" | "gap" | "edge") {
	await expect(list).toBeVisible();
	const row = (await list.getByRole("option").nth(rest === "edge" ? 0 : 3).boundingBox())!;
	const x = Math.floor(row.x + 80);
	const y = Math.floor({ row: row.y + row.height - 8, gap: row.y + row.height + 1, edge: row.y - 3 }[rest]);
	await page.mouse.move(x, row.y + row.height / 2);
	await page.mouse.move(x, y);
	const onRow = await page.evaluate(([left, top]) => document.elementFromPoint(left!, top!)!.closest("[role=option]") !== null, [x, y]);
	expect(onRow).toBe(rest === "row");
	const before = await list.evaluate((el) => el.scrollTop);
	for (let i = 0; i < 15; i++) await page.keyboard.press("ArrowDown");
	expect(await list.evaluate((el) => el.scrollTop)).toBeGreaterThan(before);
	const id = (await chosen.getAttribute("id"))!;
	const option = list.getByRole("option").nth(3);
	await option.evaluate((el, [clientX, clientY]) => void el.dispatchEvent(new MouseEvent("mousemove", { clientX, clientY, bubbles: true })), [x, y]);
	await page.waitForTimeout(100);
	await expect(chosen).toHaveAttribute("id", id);
	const other = (await list.boundingBox())!;
	await page.mouse.move(x, other.y + other.height / 2 + 6);
	await page.mouse.move(x, other.y + other.height / 2);
	await expect(chosen).not.toHaveAttribute("id", id);
}

test.describe("closing a dialog", () => {
	test("gives the keyboard back to the button that opened it", async ({ page }) => {
		await page.goto("/bots/reviewer");
		const opener = page.getByRole("button", { name: "New bot", exact: true });
		await opener.press("Enter");
		await expect(page.getByRole("textbox", { name: "Bot name" })).toBeFocused();
		await page.keyboard.press("Escape");
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await expect(opener).toBeFocused();
		await expect(page.getByRole("tooltip")).toHaveText("New bot");
	});

	test("shows no tooltip over the button again when the mouse closed it", async ({ page }) => {
		await page.goto("/bots/reviewer");
		const opener = page.getByRole("button", { name: "New bot", exact: true });
		await opener.click();
		await page.getByRole("button", { name: "Close dialog" }).click();
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await expect(opener).toBeFocused();
		await page.waitForTimeout(600);
		await expect(page.getByRole("tooltip")).toHaveCount(0);
	});

	for (const [menu, item] of [
		["More", "Skills"],
		["Open account menu", "Settings"],
		["Reviewer actions", "Rename"],
	] as const)
		test(`gives the keyboard back to the menu it came from: ${menu}, ${item}`, async ({ page }) => {
			await page.goto("/bots/reviewer");
			await sidebar(page, menu).press("Enter");
			await choose(page, item);
			await expect(page.getByRole("dialog")).toBeVisible();
			await page.keyboard.press("Escape");
			await expect(page.getByRole("dialog")).toHaveCount(0);
			await expect(sidebar(page, menu)).toBeFocused();
		});

	test("shows no tooltip over the button when a press beside the dialog closed it", async ({ page }) => {
		await page.goto("/bots/reviewer");
		const opener = page.getByRole("button", { name: "New bot", exact: true });
		await opener.press("Enter");
		await expect(page.getByRole("textbox", { name: "Bot name" })).toBeFocused();
		await page.mouse.click(5, 5);
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await expect(opener).toBeFocused();
		await page.waitForTimeout(600);
		await expect(page.getByRole("tooltip")).toHaveCount(0);
	});

	test("gives the keyboard back to the button also after a second dialog took over", async ({ page }) => {
		await page.goto("/settings/api");
		const opener = page.getByRole("button", { name: "Make a key" });
		await opener.press("Enter");
		const first = page.getByRole("dialog", { name: "Make an API key" });
		await first.getByRole("textbox", { name: "Key name" }).fill("Nightly");
		await first.getByRole("button", { name: "Make key" }).press("Enter");
		const second = page.getByRole("dialog", { name: "Nightly is ready" });
		await second.getByRole("button", { name: "Done" }).press("Enter");
		await expect(second).toHaveCount(0);
		await expect(opener).toBeFocused();
	});

	test("keeps the keyboard in the templates when Connect apps leads there", async ({ page }) => {
		await page.goto("/bots/reviewer");
		const opener = page.getByRole("button", { name: "Connect apps", exact: true });
		await opener.press("Enter");
		await page.getByRole("dialog").getByRole("button", { name: "Bot templates" }).press("Enter");
		const templates = page.getByRole("dialog", { name: "Create new bot" });
		await expect(templates).toBeVisible();
		await page.waitForTimeout(300);
		expect(await templates.evaluate((dialog) => dialog.contains(document.activeElement))).toBe(true);
		await page.keyboard.press("Escape");
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await expect(opener).toBeFocused();
	});

	test("gives the keyboard back to the dialog under it", async ({ page }) => {
		await page.goto("/settings/vault");
		const opener = page.getByRole("button", { name: "New item" });
		await opener.press("Enter");
		await choose(page, "API key");
		await expect(page.getByRole("dialog", { name: "New vault item" })).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(page.getByRole("dialog", { name: "New vault item" })).toHaveCount(0);
		await expect(opener).toBeFocused();
	});
});

test.describe("on a tablet", () => {
	test.use({ viewport: { width: 1080, height: 810 }, hasTouch: true, isMobile: true });

	test("does not go back to New bot when the bot was made", async ({ page }) => {
		await page.goto("/bots/reviewer");
		const opener = page.getByRole("button", { name: "New bot", exact: true });
		await opener.press("Enter");
		await page.getByRole("textbox", { name: "Bot name" }).fill("Tablet");
		await page.keyboard.press("Enter");
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await page.waitForTimeout(600);
		await expect(opener).not.toBeFocused();
		await expect(page.getByRole("tooltip")).toHaveCount(0);
		await page.keyboard.press("Enter");
		await expect(page.getByRole("dialog")).toHaveCount(0);
	});
});

test.describe("the folded sidebar", () => {
	const row = (page: Page) => page.locator(".kb-rail-item[aria-label='Reviewer']");

	test.beforeEach(async ({ page }) => {
		await page.goto("/bots/reviewer");
		await expect(sidebar(page, "Reviewer actions")).toHaveCount(1);
		await page.keyboard.press("Control+\\");
		await expect(row(page)).toBeVisible();
	});

	test("gives the keyboard back to the bot whose menu opened a dialog", async ({ page }) => {
		await row(page).focus();
		await row(page).dispatchEvent("contextmenu");
		await page.getByRole("menuitem", { name: "Rename" }).press("Enter");
		await expect(page.getByRole("dialog")).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await expect(row(page)).toBeFocused();
	});

	test("shows no card over a bot when the mouse closed search", async ({ page }) => {
		await row(page).click();
		await page.keyboard.press("Control+k");
		await expect(page.getByRole("combobox", { name: "Search" })).toBeFocused();
		await page.waitForTimeout(100);
		await page.mouse.click(1400, 880);
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await expect(row(page)).toBeFocused();
		await page.waitForTimeout(600);
		await expect(page.locator(".kb-rail-card")).toHaveCount(0);
	});
});

test.describe("a button that gets the keyboard back while its tooltip still fades", () => {
	for (const [what, path, tip] of [
		["a button", "New bot", ".kb-tooltip"],
		["a bot in the folded sidebar", "Analyst", ".kb-rail-card"],
	] as const)
		test(`shows it again: ${what}`, async ({ page }) => {
			await page.goto("/bots/reviewer");
			await page.getByRole("textbox", { name: "Message" }).waitFor();
			if (tip === ".kb-rail-card") await page.keyboard.press("Control+\\");
			const button = page.locator(".kb-sidebar").locator(`[aria-label="${path}"]`).first();
			await page.keyboard.press("Tab");
			await button.focus();
			const shown = page.locator(tip).filter({ hasText: path });
			await expect(shown).toBeVisible();
			await button.evaluate((element: HTMLElement) => {
				element.blur();
				return new Promise<void>((done) =>
					requestAnimationFrame(() => {
						element.focus();
						done();
					}),
				);
			});
			await page.waitForTimeout(400);
			await expect(shown).toBeVisible();
		});
});

test.describe("search", () => {
	test("opens when its keys were pressed before the app was drawn", async ({ page }) => {
		test.skip(REAL, "the fake backend's seed loading");
		let start = () => {};
		const pressed = new Promise<void>((done) => (start = done));
		await page.route("**/__seed/late-start.json", async (route) => {
			await pressed;
			await route.fulfill({ json: defaultSeed() });
		});
		await page.goto("/bots/reviewer?seed=late-start");
		await expect(page.locator("#root")).toBeEmpty();
		await page.keyboard.press("Control+k");
		start();
		await expect(page.getByRole("combobox", { name: "Search" })).toBeFocused();
		await page.keyboard.press("Escape");
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await page.keyboard.press("Control+k");
		await expect(page.getByRole("combobox", { name: "Search" })).toBeFocused();
	});

	test("gives the keyboard back to the message box when it was opened again while closing", async ({ page }) => {
		await page.goto("/bots/reviewer");
		const box = page.getByRole("textbox", { name: "Message" });
		await box.focus();
		await page.keyboard.press("Control+k");
		await expect(page.getByRole("combobox", { name: "Search" })).toBeFocused();
		await page.evaluate(() => {
			const press = (key: string, ctrlKey = false) =>
				document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, ctrlKey, bubbles: true, cancelable: true }));
			press("Escape");
			return new Promise<void>((done) => setTimeout(() => (press("k", true), done()), 60));
		});
		await page.waitForTimeout(400);
		await expect(page.getByRole("combobox", { name: "Search" })).toBeFocused();
		await page.keyboard.press("Escape");
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await expect(box).toBeFocused();
	});

	for (const { place, rest } of [
		{ place: "on a row", rest: "row" },
		{ place: "between two rows", rest: "gap" },
		{ place: "at the edge of the list", rest: "edge" },
	] as const)
		test(`keeps the highlight when the results scroll under a pointer that rests ${place}`, async ({ page }) => {
			await page.goto("/bots/reviewer");
			await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
			await page.keyboard.press("Control+k");
			await scrollsUnder(page, page.getByRole("listbox", { name: "Results" }), page.getByRole("option", { selected: true }), rest);
		});

	for (const { left, tells } of [
		{ left: "the app", tells: "blur" },
		{ left: "an embedded page", tells: "focus" },
	] as const)
		test(`keeps the highlight when the pointer moved while the window was in the background, with the keyboard in ${left}`, async ({ page }) => {
			await page.goto("/bots/reviewer");
			await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
			await page.keyboard.press("Control+k");
			const list = page.getByRole("listbox", { name: "Results" });
			await expect(list).toBeVisible();
			const place = (await list.boundingBox())!;
			const at = { clientX: Math.round(place.x + 200), clientY: Math.round(place.y + place.height / 2) };
			await page.mouse.move(20, 20);
			await page.mouse.move(30, 30);
			await page.evaluate((type) => window.dispatchEvent(new Event(type)), tells);
			for (let i = 0; i < 15; i++) await page.keyboard.press("ArrowDown");
			expect(await list.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
			const chosen = await page.getByRole("option", { selected: true }).getAttribute("id");
			const fakeMove = () =>
				page.evaluate(({ clientX, clientY }) => {
					const row = document.elementFromPoint(clientX, clientY)?.closest("[role=option]");
					if (!row) throw new Error("the pointer rests on no row");
					row.dispatchEvent(new MouseEvent("mousemove", { clientX, clientY, bubbles: true }));
					return row.id;
				}, at);
			for (let i = 0; i < 2; i++) expect(await fakeMove()).not.toBe(chosen);
			await page.waitForTimeout(100);
			await expect(page.getByRole("option", { selected: true })).toHaveAttribute("id", chosen!);
		});

	test("keeps the highlight when the results open and scroll over an embedded page that the pointer rests on", async ({ page }) => {
		test.skip(REAL, "the fake backend's seed loading");
		const seed = defaultSeed();
		seed.pages.find((one) => one.id === "weekly")!.blocks = [{ id: "app", type: "html", html: "<p>Report</p>".repeat(60) }];
		await page.route("**/__seed/embedded-page.json", (route) => route.fulfill({ json: seed }));
		await page.goto("/pages/weekly?seed=embedded-page");
		const frame = (await page.locator("iframe").boundingBox())!;
		const [clientX, clientY] = [Math.round(frame.x + 400), Math.round(frame.y + 300)];
		await page.mouse.move(100, 100);
		await page.mouse.move(clientX, clientY, { steps: 4 });
		await page.keyboard.press("Control+k");
		const list = page.getByRole("listbox", { name: "Results" });
		await expect(list).toBeVisible();
		for (let i = 0; i < 15; i++) await page.keyboard.press("ArrowDown");
		expect(await list.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
		await page.evaluate(
			(at) => document.elementFromPoint(at.clientX, at.clientY)!.closest("[role=listbox] [role=option]")!.dispatchEvent(new MouseEvent("mousemove", { ...at, bubbles: true })),
			{ clientX, clientY },
		);
		await page.waitForTimeout(100);
		await expect(page.getByRole("option", { selected: true })).toHaveAttribute("id", "kb-hit-15");
		await page.mouse.move(clientX, clientY - 60, { steps: 3 });
		await expect(page.getByRole("option", { selected: true })).not.toHaveAttribute("id", "kb-hit-15");
	});

	test("keeps the highlighted model when the models scroll under a pointer that rests at the edge of the list", async ({ page }) => {
		test.skip(REAL, "the fake backend's seed loading");
		const seed = defaultSeed();
		seed.models = Array.from({ length: 30 }, (_, i) => ({ provider: "fake", modelId: `m${i}`, name: `Model ${i}`, thinking: [], images: true }));
		await page.route("**/__seed/many-models.json", (route) => route.fulfill({ json: seed }));
		await page.goto("/bots/reviewer?pane=details&seed=many-models");
		await page.getByRole("combobox", { name: "Model", exact: true }).click();
		await scrollsUnder(page, page.getByRole("listbox", { name: "Models" }), page.locator(".kb-model-picker [data-highlighted]"), "edge");
	});

	test("gives the keyboard back to the message box, also after what it opened", async ({ page }) => {
		await page.goto("/bots/reviewer");
		const box = page.getByRole("textbox", { name: "Message" });
		await box.focus();
		await page.keyboard.press("Control+k");
		await expect(page.getByRole("combobox", { name: "Search" })).toBeFocused();
		await page.keyboard.press("Escape");
		await expect(box).toBeFocused();
		await page.keyboard.press("Control+k");
		await page.getByRole("combobox", { name: "Search" }).fill("Keyboard shortcuts");
		await page.keyboard.press("Enter");
		await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(box).toBeFocused();
	});

	test("keeps the highlighted result in view", async ({ page }) => {
		await page.goto("/bots/reviewer");
		await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
		await page.keyboard.press("Control+k");
		await expect(page.getByRole("combobox", { name: "Search" })).toBeFocused();
		for (let i = 0; i < 15; i++) await page.keyboard.press("ArrowDown");
		const chosen = page.getByRole("option", { selected: true });
		await expect(chosen).toHaveAttribute("id", "kb-hit-15");
		await expect(chosen).toBeInViewport({ ratio: 1 });
		for (let i = 0; i < 15; i++) await page.keyboard.press("ArrowUp");
		await expect(page.locator("#kb-hit-0")).toBeInViewport({ ratio: 1 });
	});
});

test.describe("pressing twice", () => {
	test.skip(REAL, "the fake backend answers late");

	test("makes one bot", async ({ page }) => {
		await page.goto("/new?slow=createBot:800");
		const name = page.getByRole("textbox", { name: "Bot name" });
		await name.fill("Twice");
		await name.press("Enter");
		await name.press("Enter");
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await page.waitForTimeout(1_000);
		await expect(sidebar(page, "Twice actions")).toHaveCount(1);
	});

	test("leaves the keyboard in the new bot's message box, so a late second press opens nothing", async ({ page }) => {
		await page.goto("/bots/reviewer");
		await page.getByRole("button", { name: "New bot", exact: true }).press("Enter");
		const name = page.getByRole("textbox", { name: "Bot name" });
		await name.fill("Late");
		await name.press("Enter");
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await expect(page.getByRole("textbox", { name: "Message" })).toBeFocused();
		await page.keyboard.press("Enter");
		await page.waitForTimeout(300);
		await expect(page.getByRole("dialog")).toHaveCount(0);
	});

	const submitTwice = (form: Locator) =>
		form.evaluate((element: HTMLFormElement) => {
			element.requestSubmit();
			element.requestSubmit();
		});
	const sentOnce = async (page: Page, route: string, act: () => Promise<void>) => {
		const sent: string[] = [];
		page.on("console", (message) => message.text() === `refused ${route}` && sent.push(route));
		await act();
		await expect.poll(() => sent.length).toBeGreaterThan(0);
		await page.waitForTimeout(500);
		expect(sent).toHaveLength(1);
	};

	test("sends one provider key", async ({ page }) => {
		const seed = defaultSeed();
		seed.providers.push({ provider: "example", name: "Example", kind: "api_key", status: "available" });
		await page.route("**/__seed/key.json", (route) => route.fulfill({ json: seed }));
		await page.goto("/settings/providers?seed=key&refuse=connectProvider:403");
		await page.getByRole("button", { name: "Add key" }).click();
		const panel = page.locator("form.kb-prov__panel");
		await panel.getByLabel(/API key$/).fill("sk-test");
		await sentOnce(page, "connectProvider", () => submitTwice(panel));
	});

	test("answers a request for a login once", async ({ page }) => {
		await page.goto("/bots/reviewer?refuse=answerSecretRequest:403");
		const message = page.getByRole("textbox", { name: "Message" });
		await message.fill("Ask me for the login");
		await message.press("Enter");
		const form = page.locator("form.kb-secret-form");
		await form.getByLabel("Username or email").fill("ada");
		await form.locator("input[type=password]").fill("hunter2");
		await sentOnce(page, "answerSecretRequest", () => submitTwice(form));
	});

	test("saves one vault item", async ({ page }) => {
		await page.goto("/settings/vault?slow=putVault:800");
		await page.getByRole("button", { name: "New item" }).click();
		await page.getByRole("menuitem", { name: "API key" }).click();
		const editor = page.getByRole("dialog", { name: "New vault item" });
		await editor.getByRole("textbox", { name: "Name" }).fill("Twice");
		await editor.getByRole("textbox", { name: "Origin" }).fill("https://api.example.com");
		await editor.getByLabel("Value").fill("abc");
		await editor.getByRole("button", { name: "Save" }).click();
		await expect(editor.getByRole("button", { name: "Saving…" })).toBeDisabled();
		await expect(editor).toHaveCount(0);
		await expect(page.getByText("Twice", { exact: true })).toHaveCount(1);
	});
});
