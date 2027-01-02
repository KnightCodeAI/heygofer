import type { Locator, Page } from "@playwright/test";

type Held = { paused?: CSSTransition };

export async function holdTransition(page: Page, surface: Locator, property: string, change: () => Promise<void>): Promise<void> {
	const held = await surface.evaluateHandle((element, name): Held => {
		const found: Held = {};
		const hold = (event: TransitionEvent) => {
			if (event.target !== element || event.propertyName !== name) return;
			const transition = element.getAnimations().find((one): one is CSSTransition => one instanceof CSSTransition && one.transitionProperty === name);
			if (!transition) return;
			element.removeEventListener("transitionrun", hold as EventListener);
			transition.pause();
			transition.currentTime = Number(transition.effect!.getTiming().duration) / 2;
			found.paused = transition;
		};
		element.addEventListener("transitionrun", hold as EventListener);
		return found;
	}, property);
	await change();
	await page.waitForFunction((found) => found.paused !== undefined, held, { timeout: 10_000 }).catch((cause: unknown) => {
		throw new Error(`No transition of ${property} started`, { cause });
	});
}

export const finishTransitions = (surface: Locator): Promise<void> =>
	surface.evaluate((element) => {
		for (const animation of element.getAnimations()) animation.finish();
	});
