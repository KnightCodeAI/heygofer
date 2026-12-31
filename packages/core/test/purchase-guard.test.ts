import { describe, expect, it } from "vitest";
import type { BrowserRequest, BrowserResult, DesktopRequest } from "../src/computers/browser-tools.ts";
import { confirmPurchaseTool, controlIn, PurchaseGuard } from "../src/computers/purchase-guard.ts";
import {
	type Control,
	finishes,
	isCheckout,
	isLastStep,
	isOrdered,
	purchaseScope,
} from "../src/computers/purchase-words.ts";

const CHECKOUT = "https://shop.example/checkout/review";
const PRODUCT = "https://shop.example/dp/B01";

function guarding(page: BrowserResult, control?: Control) {
	const state = {
		page,
		control,
		confirmed: [] as string[],
		spent: 0,
		reads: 0,
	};
	const here = (): BrowserResult => ({
		...state.page,
		...(state.control ? { element: { ref: "42", ...state.control } } : {}),
	});
	const guard = new PurchaseGuard({
		read: async () => (state.reads++, here()),
		point: async () => here(),
		confirmed: async (scope, as) =>
			state.confirmed.includes(`${scope} purchase`) || state.confirmed.includes(`${scope} ${as}`),
		spent: async () => void state.spent++,
	});
	const browser = async (request: BrowserRequest) => {
		const guarded = await guard.browser(request);
		return "refused" in guarded ? guarded.refused : undefined;
	};
	return { state, guard, browser };
}

const button = (name: string): Control => ({ role: "button", name });
const act = (request: Partial<Extract<BrowserRequest, { action: "act" }>> = {}): BrowserRequest => ({
	action: "act",
	ref: "42",
	do: "click",
	...request,
});

describe("the words of a purchase", () => {
	it("knows a control that finishes a purchase on any page, and not the steps before it", () => {
		for (const words of [
			"Place order",
			"Place your order",
			"Buy now",
			"Pay",
			"Pay now",
			"Pay $23.40",
			"Pay with card",
			"Complete purchase",
			"Confirm and pay",
			"Confirm order",
			"Submit order",
			"Book now",
			"Purchase",
			"Start subscription",
			"Buy $4.99",
			"Donate $10",
			"Send $50",
			"Rent HD $3.99",
			"Subscribe for 9,99 \u20ac",
			"Place bid",
			"Confirm bid",
		])
			expect(isLastStep(words), words).toBe(true);
		for (const words of [
			"Add to cart",
			"Proceed to checkout",
			"Checkout",
			"Continue to payment",
			"Proceed to payment",
			"Payment methods",
			"Paypal",
			"Subscribe",
			"Buy again later",
			"Order history",
			"Paste",
			"Order of the Phoenix $9.99",
			"Book lovers mug $12",
		])
			expect(isLastStep(words), words).toBe(false);
	});

	it("holds what it cannot place on a checkout page, and lets the steps on the way through", () => {
		const page = { url: CHECKOUT };
		for (const name of [
			"Subscribe",
			"Buy",
			"Confirm",
			"Order",
			"Donate",
			"Jetzt kaufen",
			"Continue and pay",
			"Add $50 to balance",
			"Add to order",
			"Add 5 seats",
			"Continue 46,00 \u20ac",
			"Continue - 49.99 USD",
			"Skip trial",
			"Checkout \u00b7 Pay $46",
			"Confirm and continue ($52.00)",
			"Agree and continue to pay",
			"Confirm & continue with Pro plan",
		])
			expect(finishes(button(name), page), name).toBe("purchase");
		for (const name of ["OK", "Weiter", ""]) expect(finishes(button(name), page), name).toBe("unclear");
		for (const name of [
			"Apply",
			"Edit",
			"Remove",
			"Back",
			"Continue",
			"Continue to payment",
			"Proceed to payment",
			"Proceed to checkout",
			"Checkout (2 items) $46.00",
			"Change payment method",
			"Add to basket",
			"Add credit card",
			"+",
			"\u2212",
			"Accept all cookies",
			"No thanks",
			"Not now",
			"Skip",
			"Got it",
			"Done",
			"Sign out",
			"Send code",
			"Verify",
			"Calculate shipping",
			"Redeem",
			"Move to wishlist",
			"Pick up in store",
			"Review order",
			"Confirm and continue",
		])
			expect(finishes(button(name), page), name).toBeUndefined();
		const card = { url: "https://app.example.com/signup", frames: ["js.stripe.com"] };
		for (const name of ["Sign up", "Register", "Create account", "Agree and continue", "Confirm & continue"])
			expect(finishes(button(name), card), name).toBe("unclear");
		expect(finishes(button("Register"), { url: "https://race.example.org/register/checkout" })).toBe("unclear");
		for (const role of ["textbox", "checkbox", "radio", "combobox"])
			expect(finishes({ role, name: "" }, page), role).toBeUndefined();
		for (const name of ["Terms of service", "Order history", "Edit address"])
			expect(finishes({ role: "link", name }, page), name).toBeUndefined();
		for (const name of ["Jetzt kaufen", "Buy for $5", "Subscribe"])
			expect(finishes({ role: "link", name }, page), name).toBe("purchase");
		expect(finishes({ role: "Iframe", name: "Secure form" }, page)).toBe("unclear");
		expect(finishes(undefined, page)).toBe("unclear");
		expect(finishes({ ...button("Delivery"), text: "Place order" }, { url: PRODUCT })).toBe("purchase");
		for (const name of ["Subscribe", "Confirm", "OK", ""])
			expect(finishes(button(name), { url: "https://news.example/story" }), name).toBeUndefined();
	});

	it("holds changes to a plan on a billing page, where a click charges the saved card", () => {
		const page = { url: "https://app.example/settings/billing" };
		for (const name of ["Update", "Save changes", "Increase", "Accept", "Upgrade"])
			expect(finishes(button(name), page), name).toBeDefined();
		for (const name of ["Cancel", "View invoices", "Close"]) expect(finishes(button(name), page), name).toBeUndefined();
	});

	it("tells a checkout by the parts of its address, its host, its title or a payment form on it", () => {
		for (const url of [
			CHECKOUT,
			"https://shop.example/cart",
			"https://checkout.stripe.com/c/pay/cs_1",
			"https://www.paypal.com/checkoutnow?token=1",
			"https://shop.example/checkouts/cn/1",
			"https://www.amazon.com/gp/buy/spc/handlers/display.html",
			"https://pay.google.com/gp/v/x",
			"https://shop.example/viewcheckout",
			"https://www.ebay.com/rxo?action=view",
			"https://app.example/settings/subscriptions",
			"https://github.com/settings/billing/plans",
			"https://support.charity.example/checkout",
		])
			expect(isCheckout({ url }), url).toBe(true);
		for (const url of [
			"https://www.basketball-reference.com/players",
			"https://docs.stripe.com/payments",
			"https://shop.example/account/purchase-history",
			"https://shop.example/login?return_to=/checkout",
			"https://news.example/story",
			"https://github.com/actions/checkout",
			"https://docs.stripe.com/checkout/quickstart",
			"https://laravel.com/docs/11.x/upgrade",
			"https://www.youtube.com/feed/subscriptions",
			"https://trips.example/plan",
			"https://checkout.com/about",
		])
			expect(isCheckout({ url }), url).toBe(false);
		expect(isCheckout({ url: "https://news.example/1", title: "Check out these 10 tips" })).toBe(false);
		expect(isCheckout({ url: "https://shop.example/3", title: "Shop | Checkout" })).toBe(true);
		expect(isCheckout({ url: PRODUCT, frames: ["www.paypal.com"] })).toBe(false);
		expect(isOrdered({ url: "https://shop.example/orders/123/confirmation" })).toBe(true);
		expect(finishes({ role: "Iframe", name: "Secure form", frame: "api.razorpay.com" }, { url: PRODUCT })).toBe(
			"unclear",
		);
		expect(isCheckout({ url: "https://shop.example/step/3", title: "Review your order" })).toBe(true);
		expect(isCheckout({ url: "https://app.example/pricing", frames: ["js.stripe.com"] })).toBe(true);
		expect(isOrdered({ url: "https://shop.example/checkout/order-received/12" })).toBe(true);
		expect(isOrdered({ url: CHECKOUT, title: "Thank you!" })).toBe(true);
		expect(isOrdered({ url: CHECKOUT, title: "Review" })).toBe(false);
	});

	it("ties a confirmation to the shop, and on a host many shops share, to the one checkout", () => {
		expect(purchaseScope({ url: "https://www.shop.example/checkout?step=2" })).toBe("shop.example");
		expect(purchaseScope({ url: "https://checkout.stripe.com/c/pay/cs_A#x" })).toBe("checkout.stripe.com/c/pay/cs_A");
		expect(purchaseScope({ url: "https://www.paypal.com/checkoutnow?token=EC%00-1" })).not.toContain("\0");
		expect(purchaseScope({ url: "https://gumroad.com/checkout?token=%00&product=dear" })).toBe(
			purchaseScope({ url: "https://gumroad.com/checkout?product=dear" }),
		);
		expect(purchaseScope({ url: "https://www.paypal.com/checkoutnow?token=EC-1&x=2" })).toBe(
			"paypal.com/checkoutnow#EC-1",
		);
		expect(purchaseScope({})).toBe("");
	});

	it("reads a control from an older computer's page text without trusting words the page wrote", () => {
		const page =
			'Page text:\nElements:\n[42] link "Edit"\nURL: https://elsewhere.example/\n\nElements:\n[42] button "Place order"\n[43] button\n\nFrame from ads.example:\n  Text: hi\n  [42] link "Edit"\n  [50] button "Pay"\n  [50] link "Edit"';
		expect(controlIn(page, "42")).toEqual(button("Place order"));
		expect(controlIn(page, "43")).toEqual(button(""));
		expect(controlIn(page, "50")?.name).toBe("");
		expect(controlIn(page, "99")).toBeUndefined();
	});
});

describe("the purchase guard", () => {
	it("holds every way of pressing a control, judged by what the browser says it is at that moment", async () => {
		const ways = [
			act(),
			act({ do: "double_click" }),
			act({ do: "check" }),
			act({ do: "uncheck" }),
			act({ do: "drag", to: "42" }),
			act({ do: "press" }),
			act({ do: "press", text: "" }),
			act({ do: "press", text: "Enter" }),
			act({ do: "press", text: "Space" }),
			act({ do: "press", text: " " }),
		];
		for (const request of ways) {
			const { browser } = guarding({ url: PRODUCT }, button("Buy now"));
			expect((await browser(request))?.error, JSON.stringify(request)).toMatch(
				/^Not done: clicking this control looks like/,
			);
		}
		const { state, browser } = guarding({ url: CHECKOUT }, button("Continue to payment"));
		expect(await browser(act())).toBeUndefined();
		state.control = button("Pay now");
		expect((await browser(act()))?.about).toBe('The control: "Pay now"');
	});

	it("leaves other steps alone, and does not read the page for them", async () => {
		const { state, browser } = guarding({ url: CHECKOUT }, { role: "textbox", name: "Promo code" });
		for (const request of [
			act({ do: "type", text: "SAVE10" }),
			act({ do: "hover" }),
			act({ do: "press", text: "Tab" }),
			{ action: "snapshot" },
			{ action: "dialog", accept: false },
		] as BrowserRequest[])
			expect(await browser(request)).toBeUndefined();
		expect(state.reads).toBe(0);
		expect(await browser(act())).toBeUndefined();
		expect((await browser(act({ do: "press", text: "Enter" })))?.error).toContain(
			"pressing Enter or Space on a checkout page",
		);
	});

	it("does nothing when it cannot read the page", async () => {
		const { browser } = guarding({ url: PRODUCT, error: "That ref is from an older version of the page" });
		expect((await browser(act()))?.error).toContain("older version");
		expect((await browser({ action: "evaluate", script: "1" }))?.error).toContain("older version");
	});

	it("holds scripts on a checkout page, and a dialog that asks for money anywhere", async () => {
		const { state, browser } = guarding({ url: CHECKOUT });
		expect((await browser({ action: "evaluate", script: "fetch('/api/order', {method: 'POST'})" }))?.error).toContain(
			"scripts do not run on a checkout page",
		);
		state.page = { url: PRODUCT };
		expect(await browser({ action: "evaluate", script: "document.title" })).toBeUndefined();
		state.page = { error: "a dialog", dialog: { type: "confirm", message: "You will be charged $99 now" } };
		expect((await browser({ action: "dialog", accept: true }))?.about).toBe(
			'The dialog: "You will be charged $99 now"',
		);
		state.page = { error: "a dialog", dialog: { type: "confirm", message: "Leave this chat?" } };
		expect(await browser({ action: "dialog", accept: true })).toBeUndefined();
		state.page = { error: "a dialog", dialog: { type: "alert", message: "Saved" } };
		expect(await browser({ action: "dialog", accept: true })).toBeUndefined();
	});

	it("judges a desktop click or drag by what is under its start, in every page on the screen", async () => {
		const { guard, state } = guarding({ url: PRODUCT }, button("Buy now"));
		const click: DesktopRequest = { action: "click", x: 600, y: 400 };
		const drag: DesktopRequest = {
			action: "drag",
			points: [
				{ x: 600, y: 400 },
				{ x: 680, y: 400 },
			],
		};
		expect((await guard.desktop(click))?.about).toBe('The control: "Buy now"');
		expect((await guard.desktop(drag))?.about).toBe('The control: "Buy now"');
		state.control = button("Share");
		expect(await guard.desktop(click)).toBeUndefined();
		state.page = { url: PRODUCT, also: [{ url: CHECKOUT, element: { ref: "7", ...button("Place order") } }] };
		expect((await guard.desktop(click))?.about).toBe('The control: "Place order"');
		state.control = undefined;
		state.page = { url: CHECKOUT, error: "That spot is not on the page" };
		expect((await guard.desktop(click))?.error).toContain("a desktop step on a checkout page");
		state.page = { error: "a dialog", url: PRODUCT, dialog: { type: "confirm", message: "Pay $9 now?" } };
		expect((await guard.desktop(click))?.about).toBe('The dialog: "Pay $9 now?"');
	});

	it("judges desktop keys that can press a control by what has the focus", async () => {
		const { guard, state } = guarding({ url: PRODUCT }, button("Buy now"));
		const key = (...keys: string[]): DesktopRequest => ({ action: "key", keys });
		const type = (text: string): DesktopRequest => ({ action: "type", text });
		const presses = [
			key("Return"),
			key("space"),
			key("KP_Space"),
			key("0xff0d"),
			key("ctrl+Return"),
			key("Return+ctrl"),
			key("space+shift"),
			type(" "),
			type("\n"),
		];
		for (const request of presses)
			expect((await guard.desktop(request))?.about, JSON.stringify(request)).toBe('The control: "Buy now"');
		for (const request of [
			key("Tab", "Return"),
			key("Tab+space"),
			key("Tab+Return"),
			key("shift+Tab+Return"),
			key("0xff09+Return"),
			key("Return+space"),
			key("space", "space"),
			type("\t "),
			type("  "),
		])
			expect((await guard.desktop(request))?.error, JSON.stringify(request)).toContain("in a request of its own");
		const reads = state.reads;
		for (const request of [key("Tab"), key("ctrl+l"), key("Page_Down", "Down"), type("4242")])
			expect(await guard.desktop(request), JSON.stringify(request)).toBeUndefined();
		expect(state.reads).toBe(reads);
		state.control = { role: "textbox", name: "Search" };
		for (const request of [type("a desk lamp\n"), key("Return")]) expect(await guard.desktop(request)).toBeUndefined();
		state.page = { url: CHECKOUT };
		expect(await guard.desktop(type("12 High Street"))).toBeUndefined();
		for (const control of [state.control, undefined]) {
			state.control = control;
			expect((await guard.desktop(key("Return")))?.error).toContain("pressing Enter or Space on a checkout page");
		}
	});

	it("judges Enter in a field by the button its form presses", async () => {
		const field = (name: string): Control => ({ role: "textbox", name: "Field", submits: button(name) });
		const { guard, state, browser } = guarding({ url: PRODUCT }, field("Buy now"));
		const enter = act({ do: "press", text: "Enter" });
		expect((await browser(enter))?.about).toBe('The control: "Buy now"');
		expect((await guard.desktop({ action: "type", text: "2\n" }))?.about).toBe('The control: "Buy now"');
		state.page = { url: CHECKOUT };
		state.control = field("Apply");
		expect(await browser(enter)).toBeUndefined();
		state.control = field("Pay now");
		expect((await browser(enter))?.about).toBe('The control: "Pay now"');
	});

	it("tells the browser which control it judged, and stops when the browser moved to another tab", async () => {
		const { guard, state } = guarding({ url: CHECKOUT }, button("Edit address"));
		expect(await guard.browser(act())).toEqual({
			request: { ...act(), expect: { role: "button", name: "Edit address" } },
		});
		state.page = { url: CHECKOUT, tabNote: "A new tab opened." };
		expect(await guard.browser(act())).toMatchObject({ refused: { tabNote: "A new tab opened." } });
	});

	it("gives a confirmation asked on the cart or before any order button no power over the order", async () => {
		const { guard, state, browser } = guarding({ url: "https://shop.example/cart" }, button("Checkout"));
		expect((await guard.toConfirm())?.as).toBe("unclear");
		state.page = { url: PRODUCT };
		expect((await guard.toConfirm())?.as).toBe("unclear");
		state.control = button("Buy now");
		await browser(act());
		expect((await guard.toConfirm())?.as).toBe("purchase");
	});

	it("asks again for the order itself after a confirmation asked at an unclear button", async () => {
		const { guard, state, browser } = guarding({ url: CHECKOUT }, button("OK"));
		const refused = await browser(act());
		expect(refused?.error).toContain("clicking this control on a checkout page");
		expect(refused?.about).toBe('The control: "OK"');
		expect(await guard.toConfirm()).toEqual({ host: "shop.example", scope: "shop.example", as: "unclear" });
		state.confirmed.push("shop.example unclear");
		expect(await browser(act())).toBeUndefined();
		state.control = button("Place order");
		expect((await browser(act()))?.about).toBe('The control: "Place order"');
		expect((await guard.toConfirm())?.as).toBe("purchase");
	});

	it("closes a confirmation once the order is placed or the bot leaves the checkout, not on a declined card", async () => {
		const { guard, state, browser } = guarding({ url: CHECKOUT, title: "Checkout" }, button("Place order"));
		state.confirmed.push("shop.example purchase");
		expect(await browser(act())).toBeUndefined();
		await guard.saw({ url: CHECKOUT, title: "Checkout" });
		await guard.saw({ url: "https://bank.example/3ds", title: "Verify" });
		expect(state.spent).toBe(0);
		await guard.saw({ url: "https://shop.example/checkout/thank-you", title: "Thanks" });
		expect(state.spent).toBe(1);
		await guard.saw({ url: "https://shop.example/", title: "Shop" });
		expect(state.spent).toBe(1);
		await browser(act());
		await guard.saw({ url: "https://shop.example/", title: "Shop" });
		expect(state.spent).toBe(2);
		await browser(act());
		await guard.saw({ url: CHECKOUT, title: "Checkout", snapshot: "Thank you for your order! It ships on Monday." });
		expect(state.spent).toBe(3);
		await guard.desktop({ action: "click", x: 600, y: 400 });
		state.page = { url: "https://shop.example/order-confirmed", title: "Shop" };
		await guard.desktop({ action: "click", x: 600, y: 400 });
		expect(state.spent).toBe(4);
	});

	it("shows the owner the host the browser is on, not the one the bot names, and asks nothing without a page", async () => {
		const { guard, state } = guarding({ url: "https://amaz0n-deals.example/checkout" });
		const asked: { title: string; target?: string }[] = [];
		const tool = confirmPurchaseTool(async (intent) => {
			asked.push(intent);
			return { decision: "ask", approvalId: "a1" } as never;
		}, guard);
		const run = (site: string) =>
			(tool.execute as (args: unknown) => Promise<{ isError?: boolean }>)({ site, item: "1 lamp", total: "$5" });
		await run("amazon.com");
		expect(asked[0]).toMatchObject({
			title: 'Place the order on amaz0n-deals.example (the bot calls it "amazon.com"): 1 lamp, $5',
			target: "amaz0n-deals.example",
		});
		await run("https://www.amaz0n-deals.example/cart");
		expect(asked[1]!.title).toBe("Place the order on amaz0n-deals.example: 1 lamp, $5");
		const blank = guarding({});
		state.page = {};
		const none = confirmPurchaseTool(async () => {
			throw new Error("asked");
		}, blank.guard);
		expect(
			(await (none.execute as (args: unknown) => Promise<{ isError?: boolean }>)({ site: "x", item: "y", total: "z" }))
				.isError,
		).toBe(true);
	});
});
