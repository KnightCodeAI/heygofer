import { defaultSeed } from "@heygofer/protocol";
import { expect, test } from "./fixtures.ts";

test("words the owner quoted are readable in the owner's own bubble", async ({ page }) => {
	const seed = defaultSeed();
	const asked = seed.threads["bot:reviewer"]!.entries.findLast((entry) => entry.kind === "message" && entry.role === "user")!;
	Object.assign(asked, { quote: "the third migration" });
	await page.route("**/__seed/quoted.json", (route) => route.fulfill({ json: seed }));
	await page.goto("/bots/reviewer?seed=quoted&pane=closed");
	const quote = page.locator("blockquote").filter({ hasText: "the third migration" });
	await quote.scrollIntoViewIfNeeded();
	const ratio = await quote.evaluate((element) => {
		const canvas = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
		const light = (...colors: string[]) => {
			for (const color of colors) {
				canvas.fillStyle = color;
				canvas.fillRect(0, 0, 1, 1);
			}
			const [r, g, b] = [...canvas.getImageData(0, 0, 1, 1).data].map((channel) => {
				const part = channel / 255;
				return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
			});
			return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
		};
		const back = getComputedStyle(element.closest(".kb-bubble")!).backgroundColor;
		const [high, low] = [light(back), light(back, getComputedStyle(element).color)].sort((a, b) => b - a);
		return (high! + 0.05) / (low! + 0.05);
	});
	expect(ratio).toBeGreaterThan(4.5);
});
