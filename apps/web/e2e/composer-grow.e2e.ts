import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";
import { finishTransitions, holdTransition } from "./held-transition.ts";

const frameAndBody = (page: Page) =>
	page.evaluate(() => {
		const frame = document.querySelector<HTMLElement>(".kb-composer__frame")!;
		const body = document.querySelector<HTMLElement>(".kb-composer__body")!;
		return { frame: frame.getBoundingClientRect().height, body: body.getBoundingClientRect().height };
	});

test.describe("composer height", () => {
	test.use({ reducedMotion: "no-preference" });

	test("grows and shrinks with a transition, keeping the typed line in view", async ({ page }) => {
		await page.goto("/bots/inbox");
		const field = page.locator('[data-ref="composer"]').getByRole("textbox", { name: "Message" });
		await field.fill("one");
		await expect.poll(async () => (await frameAndBody(page)).frame).toBe((await frameAndBody(page)).body);
		const oneLine = (await frameAndBody(page)).frame;

		const frame = page.locator(".kb-composer__frame");
		await holdTransition(page, frame, "height", () => field.fill("one\ntwo\nthree\nfour"));
		const during = await frameAndBody(page);
		expect(during.body).toBeGreaterThan(oneLine);
		expect(during.frame).toBeLessThan(during.body);
		const bottom = async (part: Locator) => {
			const { y, height } = (await part.boundingBox())!;
			return y + height;
		};
		await expect.poll(async () => (await bottom(field)) - (await bottom(frame))).toBeLessThanOrEqual(0.5);
		expect((await bottom(page.locator(".kb-composer__body"))) - (await bottom(frame))).toBeLessThanOrEqual(0.5);
		expect(await frameAndBody(page)).toEqual(during);
		await finishTransitions(frame);
		await expect.poll(async () => (await frameAndBody(page)).frame).toBe(during.body);

		await field.fill("");
		await expect.poll(async () => (await frameAndBody(page)).frame).toBe(oneLine);
	});

	test("reduced motion jumps straight to the new height", async ({ page }) => {
		await page.emulateMedia({ reducedMotion: "reduce" });
		await page.goto("/bots/inbox");
		const field = page.locator('[data-ref="composer"]').getByRole("textbox", { name: "Message" });
		await field.fill("one\ntwo\nthree");
		await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
		const { frame, body } = await frameAndBody(page);
		expect(frame).toBe(body);
	});
});
