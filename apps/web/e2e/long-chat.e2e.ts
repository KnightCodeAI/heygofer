import type { Page } from "@playwright/test";
import { expect, REAL, test } from "./fixtures.ts";

interface Fiber {
	flags: number;
	type: { name?: string } | null;
	memoizedProps: { entry?: { id: string } } | null;
	child: Fiber | null;
	sibling: Fiber | null;
	alternate: Fiber | null;
}

async function countDraws(page: Page) {
	await page.addInitScript(() => {
		const draws: Record<string, number> = {};
		const visit = (fiber: Fiber) => {
			if (/^Message\d*$/.test(fiber.type?.name ?? "") && fiber.flags & 1) {
				const id = fiber.memoizedProps!.entry!.id;
				draws[id] = (draws[id] ?? 0) + 1;
			}
			const before = new Set<Fiber>();
			for (let child = fiber.alternate?.child ?? null; child; child = child.sibling) before.add(child);
			for (let child = fiber.child; child; child = child.sibling) if (!before.has(child)) visit(child);
		};
		Object.assign(window, {
			draws,
			__REACT_DEVTOOLS_GLOBAL_HOOK__: {
				supportsFiber: true,
				renderers: new Map(),
				inject: () => 1,
				onCommitFiberRoot: (_: number, root: { current: Fiber }) => visit(root.current),
				onCommitFiberUnmount: () => undefined,
				onPostCommitFiberRoot: () => undefined,
			},
		});
	});
	return {
		reset: () => page.evaluate(() => { const { draws } = window as unknown as { draws: Record<string, number> }; for (const id of Object.keys(draws)) delete draws[id]; }),
		read: () => page.evaluate(() => ({ ...(window as unknown as { draws: Record<string, number> }).draws })),
	};
}

test("a streamed reply draws only itself again, and typing draws no message", async ({ page }) => {
	test.skip(REAL, "counts what the fake backend streams");
	const draws = await countDraws(page);
	await page.goto("/bots/reviewer?pane=closed");
	await expect(page.getByRole("log").getByText("I left both as review comments.")).toBeVisible();
	const old = await page.locator(".kb-transcript [data-entry]").evaluateAll((rows) => rows.map((row) => row.getAttribute("data-entry")!));
	expect(old.length).toBeGreaterThan(2);
	const box = page.getByRole("textbox", { name: "Message" });
	await box.click();
	await page.waitForTimeout(500);
	await draws.reset();
	await box.pressSequentially("Carry on");
	await box.press("Shift+Enter");
	await box.pressSequentially("now, please");
	await expect(box).toHaveValue(/now, please$/);
	expect(await draws.read()).toEqual({});
	await box.press("Enter");
	await expect(page.getByTestId("streaming")).toBeVisible();
	await draws.reset();
	await expect(page.getByText(/the tests I added\./)).toBeVisible();
	await expect(page.getByTestId("streaming")).toHaveCount(0);
	const drawn = await draws.read();
	expect(Math.max(...Object.values(drawn))).toBeGreaterThan(5);
	for (const id of old) expect(drawn[id] ?? 0).toBeLessThanOrEqual(1);
});

test("a message still follows what changes around it", async ({ page }) => {
	await page.goto("/bots/reviewer?pane=closed");
	const message = page.locator(".kb-transcript .kb-entry--message:not(.kb-entry--user)").first();
	const menu = async (item: string) => {
		await message.hover();
		await message.getByRole("button", { name: "More message actions" }).click();
		await page.getByRole("menuitem", { name: item, exact: true }).click();
	};
	await menu("Pin");
	await menu("Unpin");
	await message.hover();
	await message.getByRole("button", { name: "More message actions" }).click();
	await expect(page.getByRole("menuitem", { name: "Pin", exact: true })).toBeVisible();
});

test("the bar stays over the chat while bots' messages to each other are open", async ({ page }) => {
	await page.goto("/bots/reviewer?pane=closed");
	await page.getByRole("button", { name: /^Open exchange with/ }).first().click();
	await expect(page.locator(".kb-exchange-sheet")).toBeVisible();
	await expect(page.locator(".kb-chat > .kb-toolbar")).toHaveCSS("z-index", "4");
	await page.keyboard.press("Escape");
	await expect(page.locator(".kb-exchange-sheet")).toHaveCount(0);
	await expect(page.locator(".kb-chat > .kb-toolbar")).not.toHaveCSS("z-index", "4");
});

test("a message's time follows the computer to another time zone, like the day over it", async ({ page }) => {
	await page.addInitScript(() => {
		const Real = Intl.DateTimeFormat;
		const zone = () => (window as unknown as { away?: boolean }).away ? "America/New_York" : "Asia/Kolkata";
		Intl.DateTimeFormat = function (locale?: string, options?: Intl.DateTimeFormatOptions) {
			return new Real(locale, { ...options, timeZone: options?.timeZone ?? zone() });
		} as typeof Real;
	});
	await page.goto("/bots/reviewer?pane=closed");
	const chat = page.locator(".kb-transcript");
	const time = chat.locator('.kb-entry--message [data-ref="row-time"]').first();
	await expect(chat.locator('[data-ref="day-stamp"]').first()).toHaveText(/6:30 PM$/);
	await expect(time).toHaveText("6:30 PM");
	await page.evaluate(() => Object.assign(window, { away: true }));
	await page.getByRole("textbox", { name: "Message" }).fill("Carry on");
	await expect(chat.locator('[data-ref="day-stamp"]').first()).toHaveText(/8:00 AM$/);
	await expect(time).toHaveText("8:00 AM");
});

test("a focused button shows its ring after a key, and not after a click", async ({ page }) => {
	await page.goto("/bots/reviewer?pane=closed");
	const button = page.getByRole("button", { name: "Connect apps" });
	const ring = () => button.evaluate((element) => getComputedStyle(element).outlineStyle);
	const chat = page.getByRole("log");
	await chat.click({ position: { x: 5, y: 200 } });
	await button.evaluate((element: HTMLElement) => element.focus());
	expect(await ring()).toBe("none");
	await page.keyboard.press("Shift");
	expect(await ring()).toBe("solid");
	await page.keyboard.press("Tab");
	await page.keyboard.press("Shift+Tab");
	await expect(button).toBeFocused();
	expect(await ring()).toBe("solid");
	await chat.dispatchEvent("pointerdown");
	expect(await ring()).toBe("none");
});
