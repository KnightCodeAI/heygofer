import { defineTool, type ToolRegistration } from "@knightcode/durable";
import type { Sql } from "@heygofer/ports";
import { num, obj, opt, str } from "@knightcode/schema";
import { END_TURN, type Gate, gateMessage } from "../actions/action-tools.ts";
import {
	type BrowserRequest,
	type BrowserResult,
	type DesktopRequest,
	type DesktopResult,
	ownRefusal,
} from "./browser-tools.ts";
import { ownWords } from "../web/own-words.ts";
import {
	asksForMoney,
	type Control,
	finishes,
	hostOfPage,
	isCart,
	isCheckout,
	isField,
	isLastStep,
	isOrdered,
	type Page,
	purchaseScope,
	saysOrdered,
} from "./purchase-words.ts";

export const PURCHASE_PASS_MS = 10 * 60_000;
export const PURCHASE_ACTION = "browser.purchase";
export const PURCHASE_SPENT_KEY = "purchase_spent_at";

const PRESSES = new Set(["click", "double_click", "check", "uncheck", "drag"]);
const ACTIVATING_KEY = /^(?:\s*|enter|return|numpadenter|kp_enter|space(?:bar)?)$/i;
const SPACE_KEY = /^(?: +|space(?:bar)?|kp_space)$/i;
const MODIFIER = /^(?:ctrl|control|alt|shift|super|meta|(?:control|alt|shift|super|meta)_[lr])$/i;
const HARMLESS_KEY =
	/^(?:[a-z0-9]|ctrl|control|alt|shift|super|meta|(?:control|alt|shift|super|meta)_[lr]|tab|iso_left_tab|escape|up|down|left|right|home|end|page_?(?:up|down)|prior|next|backspace|delete|f\d{1,2})$/i;

type Held = { taken: string; about?: string; as: "purchase" | "unclear" };
type Guarded<Request, Result> = { request: Request } | { refused: Result };

export interface PurchaseGuardPorts {
	read(ref: string, keys?: boolean): Promise<BrowserResult>;
	point(x: number, y: number): Promise<BrowserResult>;
	confirmed(scope: string, as: Held["as"]): Promise<boolean>;
	spent(): Promise<void>;
}

const NO_SCRIPTS =
	"Not done: scripts do not run on a checkout page. Read it with browser_snapshot and use its controls with browser_act.";
const ONE_PRESS =
	"Not done: Enter or Space goes in a request of its own here, because the keys before it can move to another control. Send the first keys, look at the screen, then press.";
const OTHER_TAB = "Nothing was done: the browser is in another tab now. Look at the page before the next step.";

const refusal = ({ taken }: Held) =>
	`Not done: ${taken} looks like the last step of a purchase, which needs the owner's confirmation first. If it is, call confirm_purchase from this page with the site, what is being bought and the final total the page shows, shipping and tax included; once the owner confirms, take this step again within 10 minutes. If it is not a purchase, look for another control on the page that does the same. Never look for another way to finish a purchase.`;

const clicking = (control: Control | undefined, page: Page): Held | undefined => {
	const as = finishes(control, page);
	if (!as) return undefined;
	const where = isLastStep(control?.name ?? "") || !isCheckout(page) ? "" : " on a checkout page";
	return {
		taken: `clicking this control${where}`,
		...(control?.name ? { about: `The control: "${control.name}"` } : {}),
		as,
	};
};

const pressing = (control: Control | undefined, page: Page, enter: boolean): Held | undefined => {
	if (control && isField(control)) {
		if (!enter) return undefined;
		if (control.submits) return clicking(control.submits, page);
	} else if (control) {
		const held = clicking(control, page);
		if (held || control.role === "button" || control.role === "link") return held;
	}
	return isCheckout(page) ? { taken: "pressing Enter or Space on a checkout page", as: "purchase" } : undefined;
};

export class PurchaseGuard {
	private last: Page = {};
	private asked: { url: string | undefined; as: Held["as"] } | undefined;
	private paying: Page | undefined;
	private readonly ports: PurchaseGuardPorts;

	constructor(ports: PurchaseGuardPorts) {
		this.ports = ports;
	}

	async browser(request: BrowserRequest): Promise<Guarded<BrowserRequest, BrowserResult>> {
		if (request.action === "dialog") {
			const refused = request.accept ? await this.dialog() : undefined;
			return refused ? { refused } : { request };
		}
		const script = request.action === "evaluate";
		if (!script && request.action !== "act") return { request };
		const key = !script && request.do === "press" ? (request.text ?? "Enter") : undefined;
		if (!script && (key === undefined ? !PRESSES.has(request.do) : !ACTIVATING_KEY.test(key))) return { request };
		const page = await this.look(script ? "page" : request.ref, key !== undefined);
		if (page.error) return { refused: page };
		if (page.tabNote) return { refused: { ...page, ...ownRefusal(OTHER_TAB) } };
		if (script) return isCheckout(page) ? { refused: ownRefusal(NO_SCRIPTS) } : { request };
		const { element } = page;
		const held = key === undefined ? clicking(element, page) : pressing(element, page, !SPACE_KEY.test(key));
		const refused = await this.hold(held, page);
		if (refused) return { refused };
		return { request: element ? { ...request, expect: { role: element.role, name: element.name } } : request };
	}

	async desktop(request: DesktopRequest): Promise<DesktopResult | undefined> {
		const at = pressedSpot(request);
		const keys = at ? undefined : keysPressed(request);
		if (!at && !keys) return undefined;
		const { also = [], ...first } = at ? await this.ports.point(at.x, at.y) : await this.ports.read("focus");
		await this.saw(first);
		if (keys?.moves && first.url) return ownRefusal(ONE_PRESS);
		for (const page of [first, ...also]) {
			if (keys?.twice && /^(?:button|link)$/.test(page.element?.role ?? "")) return ownRefusal(ONE_PRESS);
			const here = page.url ? page : this.last;
			const held = page.error
				? offPage(page, here)
				: at
					? clicking(page.element, here)
					: pressing(page.element, here, keys!.enter);
			const refused = await this.hold(held, here);
			if (refused) return refused;
		}
		return undefined;
	}

	async toConfirm(): Promise<{ host: string; scope: string; as: Held["as"] } | undefined> {
		const page = await this.look("page");
		const here = page.url ? page : this.last;
		const host = hostOfPage(here);
		const early = isCart(here) || !isCheckout(here) ? "unclear" : "purchase";
		const as = this.asked?.url === here.url ? (this.asked?.as ?? early) : early;
		return host ? { host, scope: purchaseScope(here), as } : undefined;
	}

	async saw(result: BrowserResult): Promise<void> {
		if (!result.url) return;
		this.last = { url: result.url, title: result.title, frames: result.frames };
		const before = this.paying;
		if (!before) return;
		const left =
			result.url !== before.url &&
			hostOfPage(before) === hostOfPage(result) &&
			isCheckout(before) &&
			!isCheckout(result);
		if (!left && !isOrdered(result) && !saysOrdered(result.snapshot ?? "")) return;
		this.paying = undefined;
		await this.ports.spent();
	}

	private async look(ref: string, keys = false): Promise<BrowserResult> {
		const page = await this.ports.read(ref, keys);
		await this.saw(page);
		return page;
	}

	private async dialog(): Promise<BrowserResult | undefined> {
		const { dialog } = await this.look("page");
		if (!dialog || (dialog.type !== "confirm" && dialog.type !== "prompt")) return undefined;
		const money = asksForMoney(dialog.message) || isLastStep(dialog.message);
		return this.hold(
			money || isCheckout(this.last) ? { ...accepting(dialog.message), as: money ? "purchase" : "unclear" } : undefined,
			this.last,
		);
	}

	private async hold(held: Held | undefined, page: Page): Promise<ReturnType<typeof ownRefusal> | undefined> {
		if (!held) return undefined;
		if (await this.ports.confirmed(purchaseScope(page), held.as)) {
			this.paying = { url: page.url, title: page.title, frames: page.frames };
			return undefined;
		}
		this.asked = { url: page.url, as: held.as };
		return ownRefusal(refusal(held), held.about);
	}
}

const accepting = (message: string) => ({ taken: "accepting this dialog", about: `The dialog: "${message}"` });

function offPage(page: BrowserResult, here: Page): Held | undefined {
	if (asksForMoney(page.dialog?.message ?? "")) return { ...accepting(page.dialog!.message), as: "purchase" };
	return isCheckout(here) ? { taken: "a desktop step on a checkout page", as: "unclear" } : undefined;
}

function pressedSpot(request: DesktopRequest): { x: number; y: number } | undefined {
	if (request.action === "click" || request.action === "double_click") return request;
	return request.action === "drag" ? request.points[0] : undefined;
}

function keysPressed(request: DesktopRequest): { enter: boolean; moves: boolean; twice: boolean } | undefined {
	if (request.action === "type")
		return /[ \r\n]/.test(request.text)
			? {
					enter: /[\r\n]/.test(request.text),
					moves: /\t[^]*[ \r\n]/.test(request.text),
					twice: /[ \r\n][^]*[ \r\n]/.test(request.text),
				}
			: undefined;
	if (request.action !== "key") return undefined;
	const presses = (combination: string) => combination.split("+").some((part) => !HARMLESS_KEY.test(part));
	if (!request.keys.some(presses)) return undefined;
	const first = (request.keys[0] ?? "").split("+");
	const parts = first.filter((part) => !HARMLESS_KEY.test(part));
	return {
		enter: !parts.every((part) => SPACE_KEY.test(part)),
		moves: request.keys.slice(1).some(presses) || first.filter((part) => part && !MODIFIER.test(part)).length > 1,
		twice: false,
	};
}

export function controlIn(snapshot: string, ref: string): Control | undefined {
	const lines = snapshot.split("\n");
	const elements = lines.slice(lines.lastIndexOf("Elements:") + 1);
	const found = elements.flatMap((line) => {
		const element = /^( *)\[(\d+)\]\s+(\S+)(?:\s+"(.*)")?$/.exec(line);
		return element?.[2] === ref ? [{ indent: element[1]!.length, role: element[3]!, name: element[4] ?? "" }] : [];
	});
	const own = found.filter((element) => element.indent === 0);
	const [first, ...rest] = own.length ? own : found;
	if (!first) return undefined;
	return rest.some((other) => other.name !== first.name)
		? { role: first.role, name: "" }
		: { role: first.role, name: first.name };
}

export async function purchaseConfirmed(
	sql: Pick<Sql, "query">,
	botId: string,
	scope: string,
	as: Held["as"],
	now = Date.now(),
): Promise<boolean> {
	if (!scope) return false;
	const { rows } = await sql.query<{ id: string }>(
		`SELECT id FROM actions WHERE bot_id = $1 AND intent->>'tool' = $2 AND intent->'args'->>'scope' = $3
			AND ($4 = 'unclear' OR intent->'args'->>'as' = 'purchase')
			AND approved_at > GREATEST($5, COALESCE((SELECT value::bigint FROM bot_meta WHERE bot_id = $1 AND key = $6), 0))
			LIMIT 1`,
		[botId, PURCHASE_ACTION, scope, as, now - PURCHASE_PASS_MS, PURCHASE_SPENT_KEY],
	);
	return rows.length > 0;
}

const named = (site: string) =>
	site
		.trim()
		.toLowerCase()
		.replace(/^https?:\/\//, "")
		.replace(/^www\./, "")
		.replace(/[/?#].*$/, "");

export function confirmPurchaseTool(gate: Gate, guard: Pick<PurchaseGuard, "toConfirm">): ToolRegistration {
	return defineTool({
		name: "confirm_purchase",
		description:
			"Ask the owner to confirm a purchase before its last step (Place order, Pay, Buy now, Book now), which your browser does not take without it. Ask from the page that last step is on, once it shows the final total: the confirmation counts only for that checkout. Give the site, what is being bought and the total exactly as the page shows them. Their answer comes as a message; once confirmed, take the step within 10 minutes.",
		deferred: true,
		parameters: obj({
			site: str({ description: "The shop or site, as its address shows it" }),
			item: str({ description: "What is being bought, with the quantity" }),
			total: str({ description: "The total with its currency, as the page shows it" }),
			amount: opt(num({ description: "The total as a number, when the page shows one" })),
		}),
		execute: async (args) => {
			const at = await guard.toConfirm();
			if (!at) return ownWords("Open the page with the order's last step in your browser first, then ask.");
			const site = named(args.site) === at.host ? at.host : `${at.host} (the bot calls it "${args.site}")`;
			const result = await gate(
				{
					tool: PURCHASE_ACTION,
					title: `Place the order on ${site}: ${args.item}, ${args.total}`,
					target: at.host,
					args: {
						site: args.site,
						item: args.item,
						total: args.total,
						scope: at.scope,
						as: at.as,
						nonce: crypto.randomUUID(),
					},
				},
				{ alwaysAsk: true },
			);
			if (result.decision === "ask")
				return {
					...ownWords(
						`The owner was asked to confirm the order (approval ${result.approvalId}). End your turn; their answer comes as a message.`,
						false,
					),
					control: END_TURN,
				};
			return ownWords(gateMessage(result).text, result.decision !== "run");
		},
	}) as ToolRegistration;
}
