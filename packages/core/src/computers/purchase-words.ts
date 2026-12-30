import { storedText } from "@heygofer/protocol";

const AMOUNT_SHAPE = String.raw`[$\u20ac\u00a3\u20b9\u00a5]\s?\d|\d[\d.,]*\s?(?:[\u20ac\u00a3\u20b9\u00a5]|(?:usd|eur|gbp|inr|jpy|cad|aud|chf|sek|nok|dkk|pln|brl|mxn)\b)`;
const AMOUNT = new RegExp(AMOUNT_SHAPE, "i");

const LAST_STEP =
	/^(?:place (?:my |your |the )?(?:order|bid)|buy(?: it)? now|pay(?: now| securely| with\b| \S*\d)?|complete (?:my |your |the )?(?:purchase|order|payment|booking|checkout)|confirm (?:and pay|& pay|(?:my |your |the )?(?:purchase|order|payment|booking|bid))|submit (?:my |your |the )?(?:order|payment)|book now|order now|purchase(?: now)?|subscribe and pay|start (?:my |your )?(?:paid )?(?:subscription|membership)|checkout now|make payment)\b/i;
const PRICED = new RegExp(
	String.raw`^(?:buy|rent|subscribe|join|donate|give|bid|send|pay|tip|upgrade|order|book|purchase|reserve|start|renew)(?: \S+)? ?(?:${AMOUNT_SHAPE})`,
	"i",
);

const BARE_LAST_STEP =
	/^(?:subscribe|buy|order|confirm|book|donate|submit|finish|reserve|rent|renew|upgrade|join)(?: now| today)?$/i;
const SPENDS =
	/\b(?:pay|buy|purchase|subscribe|donate|funds|credits?(?! card)|money|balance|top[ -]?up|seats?|licen[cs]es?|plan|subscription|membership|trial)\b|\b(?:place|submit|confirm) (?:\w+ )?(?:order|booking)\b|\bto (?:my |your |the )?order\b|kauf|bestell|zahlen|achet|command|payer|compra|pagar|acquist|betal|\u8cfc\u5165|\u6ce8\u6587|\u652f\u4ed8|\u8d2d\u4e70/i;
const JOINED = /(?:\band|&|\+) (?:pay|place|submit|order|confirm|book|buy|subscribe|renew)\b/i;

const TO_CHECKOUT = /^(?:(?:proceed|go|continue) to )?check ?out\b(?! now)/i;
const LEADS_NOWHERE =
	/^(?:(?:back|go back|return|previous|close|dismiss|cancel|show|hide|view|see|menu|search|find|sign in|log ?in|sign out|log ?out|help|chat|expand|collapse|copy|share|print|no,? thanks|no,? thank you|not now|maybe later|skip(?! (?:the |my )?trial)|got it|done|send (?:me )?(?:a |the )?(?:new )?(?:code|otp)|resend|verify|calculate|edit|remove|delete|clear|move to|reject|decline)\b|(?:accept|allow) (?:all|cookies)\b|[+\-\u2212\u2013\u00d7]$)/i;
const ON_THE_WAY =
	/^(?:add|apply|redeem|change|modify|update|continue|next|proceed to (?:delivery|shipping|payment)|review (?:my |your |the )?order|express check ?out|save|select|choose|use|deliver|ship|pick ?up|quantity|qty|increase|decrease|less|more|open)\b/i;

const AGREES = /^(?:(?:confirm|agree) (?:and|&) continue|create (?:an )?account)\b/i;

const FIELDS = new Set([
	"textbox",
	"searchbox",
	"combobox",
	"listbox",
	"option",
	"checkbox",
	"radio",
	"switch",
	"slider",
	"spinbutton",
	"tab",
]);

const CHECKOUT_PART =
	/^(?:[\w-]*check-?out[\w.-]*|cart|basket|bag|payment|pay|buy|purchase|spc|rxo|paymentpicker|place-?order|order-?review|review-?order|(?:cart|payment)[-_.][\w.-]+)$/i;
const CART_PART = /^(?:(?:view-?)?cart|basket|bag)$/i;
const BILLING_PART = /^(?:billing|upgrade)$/i;
const PLAN_PART = /^(?:subscriptions?|plans?)$/i;
const ACCOUNT_PART = /^(?:accounts?|settings|manage|user|profile|memberships?)$/i;
const CHECKOUT_HOST = /^(?:secure-?)?(?:checkout|pay|payments?|buy|billing|donate|cart)\.[^.]+\.[^.]/i;
const READING_HOST = /^(?:docs?|developers?|blog)\./i;
const READING_PART = /^(?:docs|documentation|blog)$/i;
const CODE_HOST = /(?:^|\.)(?:github|gitlab)\.com$/i;
const CHECKOUT_TITLE =
	/(?:^|[-|:\u2013\u2014\u00b7] ?)checkout\b|\bcheckout$|\b(?:place (?:your )?order|review (?:your )?order|order review|payment (?:details|method|information)|secure payment)\b/i;
const ORDERED =
	/thank[-_ ]?you|order[-_ ]?(?:received|confirmed|confirmation|placed|complete)|payment[-_ ]?(?:success|complete|received)|\/orders?\/[^/]+\/confirm|\/(?:receipt|success)\b/i;
const SAYS_ORDERED =
	/thank(?:s| you) for (?:your |the )?(?:order|purchase|booking|payment)|\b(?:order|purchase|booking|payment) (?:is |was |has been )?(?:confirmed|placed|complete|successful|received)\b/i;
const SHARED_CHECKOUTS =
	/(?:^|\.)(?:stripe\.com|paypal\.com|pay\.google\.com|paddle\.com|razorpay\.com|lemonsqueezy\.com|klarna\.com|adyen\.com|checkout\.com|mollie\.com|square\.link|gumroad\.com|shop\.app|payments\.amazon\.com|pay\.amazon\.com|ko-fi\.com|patreon\.com|buymeacoffee\.com)$/i;
const PAYMENT_FORM =
	/(?:^|\.)(?:stripe\.com|stripe\.network|braintreegateway\.com|braintree-api\.com|adyen\.com|checkout\.com|squareup\.com|klarna\.com|razorpay\.com|paddle\.com|lemonsqueezy\.com|(?:pay|payments)\.google\.com|shop\.app|(?:pay|payments)\.amazon\.com|cashfree\.com|payu\.in)$/i;
const PAYPAL = /(?:^|\.)paypal\.com$/i;
const SESSION_PARTS = ["token", "session_id", "order_id", "orderId", "product"];

export type Page = { url?: string | undefined; title?: string | undefined; frames?: string[] | undefined };
type Pressed = { role: string; name: string; text?: string };
export type Control = Pressed & { frame?: string; submits?: Pressed };

const addressOf = (page: Page): URL | undefined => {
	try {
		return new URL(page.url ?? "");
	} catch {
		return undefined;
	}
};

const parts = (page: Page) => addressOf(page)?.pathname.split("/").filter(Boolean) ?? [];
const tidy = (words: string) => words.replace(/\s+/g, " ").trim();

export const hostOfPage = (page: Page) => addressOf(page)?.hostname.replace(/^www\./, "") ?? "";

export function purchaseScope(page: Page): string {
	const address = addressOf(page);
	const host = hostOfPage(page);
	if (!address || !SHARED_CHECKOUTS.test(host)) return host;
	const session = SESSION_PARTS.map((part) => storedText(address.searchParams.get(part) ?? "")).find(Boolean) ?? "";
	return `${host}${address.pathname}${session && `#${session}`}`;
}

const has = (page: Page, part: RegExp) => parts(page).some((found) => part.test(found));
const isReading = (page: Page) => READING_HOST.test(hostOfPage(page)) || has(page, READING_PART);

const billing = (page: Page) =>
	!isReading(page) && (has(page, BILLING_PART) || (has(page, PLAN_PART) && has(page, ACCOUNT_PART)));

export const isField = (control: Control) => FIELDS.has(control.role);
export const isCart = (page: Page) => has(page, CART_PART);

export const isCheckout = (page: Page) =>
	(page.frames ?? []).some((host) => PAYMENT_FORM.test(host)) ||
	billing(page) ||
	CHECKOUT_HOST.test(hostOfPage(page)) ||
	(!isReading(page) &&
		!CODE_HOST.test(hostOfPage(page)) &&
		(has(page, CHECKOUT_PART) || CHECKOUT_TITLE.test(page.title ?? "")));

export const isOrdered = (page: Page) =>
	ORDERED.test(addressOf(page)?.pathname ?? "") || ORDERED.test(page.title ?? "");

export const saysOrdered = (words: string) => SAYS_ORDERED.test(words);

export const isLastStep = (words: string) => {
	const said = tidy(words);
	return LAST_STEP.test(said) || PRICED.test(said);
};

export const asksForMoney = (words: string) => AMOUNT.test(words) || SPENDS.test(words);

function staysOpen(words: string, page: Page): boolean {
	if (JOINED.test(words)) return false;
	if (LEADS_NOWHERE.test(words)) return true;
	if (billing(page)) return false;
	if (TO_CHECKOUT.test(words)) return !SPENDS.test(words);
	if (AGREES.test(words)) return !asksForMoney(words) && !(page.frames ?? []).some((host) => PAYMENT_FORM.test(host));
	return ON_THE_WAY.test(words) && !asksForMoney(words);
}

export function finishes(control: Control | undefined, page: Page): "purchase" | "unclear" | undefined {
	const words = tidy(control?.name ?? "");
	if (isLastStep(words) || isLastStep(control?.text ?? "")) return "purchase";
	if (control?.frame && (PAYMENT_FORM.test(control.frame) || PAYPAL.test(control.frame))) return "unclear";
	if (!isCheckout(page) || (control && isField(control))) return undefined;
	if (!words || /iframe/i.test(control?.role ?? "")) return "unclear";
	if (control?.role !== "button")
		return BARE_LAST_STEP.test(words) || (!LEADS_NOWHERE.test(words) && asksForMoney(words)) ? "purchase" : undefined;
	if (staysOpen(words, page)) return undefined;
	return BARE_LAST_STEP.test(words) || asksForMoney(words) ? "purchase" : "unclear";
}
