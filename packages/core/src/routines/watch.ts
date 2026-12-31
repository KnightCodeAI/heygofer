import { type RoutineWatch, storedText } from "@heygofer/protocol";
import { decodeEntities } from "../web/html-text.ts";

export const WATCH_STUCK_AFTER = 3;
const EXCERPT = 4_000;
const FEED_ITEMS = 30;

export interface WatchState {
	source: string;
	value?: string;
	price?: string;
	seen?: string[];
	fails?: number;
}

export interface WatchReading {
	value: string;
	text?: string;
	price?: string;
	items?: { id: string; title: string; link?: string }[];
}

const ENTITY: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'" };

const HIDDEN_OPEN = /<(script|style)(?!\w)/iy;
const HIDDEN_CLOSE: Record<string, RegExp> = { script: /<\/script[\s/>]/gi, style: /<\/style[\s/>]/gi };

function markupEnd(body: string, open: number): number {
	if (body.startsWith("<!--", open)) {
		const close = body.indexOf("-->", open + 2);
		return close === -1 ? body.length : close + 3;
	}
	const close = body.indexOf(">", open + 1);
	if (close === -1) return -1;
	HIDDEN_OPEN.lastIndex = open;
	const hidden = HIDDEN_OPEN.exec(body)?.[1]?.toLowerCase();
	if (!hidden) return close + 1;
	const end = HIDDEN_CLOSE[hidden]!;
	end.lastIndex = close + 1;
	const found = end.exec(body);
	const after = found ? body.indexOf(">", found.index) : -1;
	return after === -1 ? body.length : after + 1;
}

export function pageText(body: string): string {
	const words: string[] = [];
	for (let at = 0; at < body.length;) {
		const open = body.indexOf("<", at);
		const end = open === -1 ? -1 : markupEnd(body, open);
		if (end === -1) {
			words.push(body.slice(at));
			break;
		}
		words.push(body.slice(at, open), " ");
		at = end;
	}
	return decodeEntities(words.join("")).replace(/\s+/g, " ").trim();
}

const unescape = (text: string) =>
	text
		.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
		.replace(/&(amp|lt|gt|quot|apos|#39);/g, (_, name: string) => ENTITY[name]!)
		.trim();
const tag = (block: string, name: string): string | undefined => {
	const match = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i").exec(block);
	return match ? unescape(match[1]!) : undefined;
};

export function feedItems(xml: string): NonNullable<WatchReading["items"]> {
	const items: NonNullable<WatchReading["items"]> = [];
	for (const match of xml.matchAll(/<(item|entry)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi)) {
		const block = match[2]!;
		const href = /<link[^>]*\bhref=["']([^"']+)["']/i.exec(block)?.[1];
		const link = tag(block, "link") || href;
		const id = tag(block, "guid") || tag(block, "id") || link || tag(block, "title");
		if (id)
			items.push({
				id: storedText(id.slice(0, 500)),
				title: storedText((tag(block, "title") ?? "").slice(0, 300)),
				...(link ? { link: storedText(link.slice(0, 1_000)) } : {}),
			});
		if (items.length >= FEED_ITEMS) break;
	}
	return items;
}

export function pagePrice(html: string, text: string): string | undefined {
	const structured =
		/"price"\s*:\s*"?(\d[\d,]*(?:\.\d+)?)"?/.exec(html)?.[1] ??
		/itemprop=["']price["'][^>]*content=["']([\d.,]+)["']/i.exec(html)?.[1] ??
		/property=["'](?:product|og):price:amount["'][^>]*content=["']([\d.,]+)["']/i.exec(html)?.[1];
	const currency = /"priceCurrency"\s*:\s*"([A-Z]{3})"/.exec(html)?.[1];
	if (structured) return currency ? `${structured} ${currency}` : structured;
	const shown = /([$€£₹¥])\s?(\d[\d,]*(?:\.\d{1,2})?)/.exec(text);
	return shown ? `${shown[1]}${shown[2]}` : undefined;
}

const VOID = new Set([
	"area",
	"base",
	"br",
	"col",
	"embed",
	"hr",
	"img",
	"input",
	"link",
	"meta",
	"source",
	"track",
	"wbr",
]);
const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function sectionOf(html: string, selector: string): string | undefined {
	const parts = /^([a-z][a-z0-9-]*)?(?:([#.])([\w-]+))?$/i.exec(selector.trim());
	if (!parts || (!parts[1] && !parts[3])) return undefined;
	const [, name, sign, label] = parts;
	const id = new RegExp(`\\bid\\s*=\\s*(["']?)${escapeRe(label ?? "")}\\1(?=[\\s/>]|$)`, "i");
	const classes = /\bclass\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
	for (const open of html.matchAll(new RegExp(`<(${name ? escapeRe(name) : "[a-z][a-z0-9-]*"})\\b([^>]*)>`, "gi"))) {
		const attrs = open[2] ?? "";
		if (sign === "#" && !id.test(attrs)) continue;
		if (sign === ".") {
			const list = classes.exec(attrs);
			if (!list || !(list[1] ?? list[2] ?? list[3] ?? "").split(/\s+/).includes(label!)) continue;
		}
		const element = open[1]!.toLowerCase();
		const start = open.index + open[0].length;
		if (VOID.has(element) || open[0].endsWith("/>")) return "";
		const walker = new RegExp(`<(/?)${escapeRe(element)}\\b[^>]*>`, "gi");
		walker.lastIndex = start;
		let depth = 1;
		for (let step = walker.exec(html); step; step = walker.exec(html)) {
			if (step[0].endsWith("/>")) continue;
			depth += step[1] ? -1 : 1;
			if (depth === 0) return html.slice(start, step.index);
		}
		return html.slice(start);
	}
	return undefined;
}

export function fingerprint(text: string): string {
	let a = 0x811c9dc5;
	let b = 0x01000193;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		a = Math.imul(a ^ code, 0x01000193) >>> 0;
		b = Math.imul(b ^ code, 0x811c9dc5) >>> 0;
	}
	return `${a.toString(16).padStart(8, "0")}${b.toString(16).padStart(8, "0")}`;
}

export const watchSource = (watch: RoutineWatch) =>
	`${watch.kind} ${watch.url}${watch.selector ? ` ${watch.selector}` : ""}`;

export function readingOf(watch: RoutineWatch, html: string): WatchReading | { error: string } {
	const body = watch.selector ? sectionOf(html, watch.selector) : html;
	if (body === undefined) return { error: `nothing on the page matches ${watch.selector}` };
	if (watch.kind === "feed") {
		const items = feedItems(body);
		return items.length
			? { value: fingerprint(items.map((item) => item.id).join("\n")), items }
			: { error: "it has no feed items to read" };
	}
	const text = pageText(body);
	if (watch.kind === "price") {
		const price = pagePrice(body, text);
		return price ? { value: price, price } : { error: "no price could be found on it" };
	}
	return text ? { value: fingerprint(text), text } : { error: "the page has no words to compare" };
}

const host = (url: string) => {
	try {
		return new URL(url).hostname;
	} catch {
		return url;
	}
};

export type WatchStep =
	| { kind: "run"; state: WatchState; change: string; title: string; found: string }
	| { kind: "quiet"; state: WatchState; found: string }
	| { kind: "failed"; state: WatchState; found: string; stuck: boolean };

export function watchStep(
	watch: RoutineWatch,
	kept: WatchState | undefined,
	reading: WatchReading | { error: string },
): WatchStep {
	const source = watchSource(watch);
	const last = kept?.source === source ? kept : undefined;
	if ("error" in reading) {
		const fails = (last?.fails ?? 0) + 1;
		return {
			kind: "failed",
			state: { ...(last ?? { source }), fails },
			found: `Couldn't check ${host(watch.url)}: ${reading.error}.`,
			stuck: fails === WATCH_STUCK_AFTER,
		};
	}
	const seen = reading.items?.map((item) => item.id);
	const state: WatchState = {
		source,
		value: reading.value,
		...(reading.price ? { price: reading.price } : {}),
		...(seen ? { seen } : {}),
	};
	if (!last?.value)
		return {
			kind: "quiet",
			state,
			found: "it read the page it watches for the first time, with nothing to compare it to.",
		};
	const fresh = reading.items?.filter((item) => !last.seen?.includes(item.id)) ?? [];
	const changed = watch.kind === "feed" ? fresh.length > 0 : reading.value !== last.value;
	if (!changed)
		return {
			kind: "quiet",
			state,
			found: {
				page: "nothing changed on the page it watches.",
				feed: "nothing new in the feed it watches.",
				price: `the price it watches is still ${reading.price ?? reading.value}.`,
			}[watch.kind],
		};
	const where = host(watch.url);
	if (watch.kind === "price") {
		const change = `The price at ${watch.url} changed from ${last.price ?? last.value} to ${reading.price}.`;
		return { kind: "run", state, title: `The price on ${where} changed`, change, found: change };
	}
	if (watch.kind === "feed")
		return {
			kind: "run",
			state,
			title: `${fresh.length} new in ${where}`,
			found: `${fresh.length} new in ${where}.`,
			change: `${fresh.length} new item${fresh.length === 1 ? "" : "s"} in ${watch.url}:\n${fresh
				.map((item) => `- ${item.title || "(untitled)"}${item.link ? ` · ${item.link}` : ""}`)
				.join("\n")}`,
		};
	const part = watch.selector ? ` (the part ${watch.selector})` : "";
	return {
		kind: "run",
		state,
		title: `${where} changed`,
		found: `${where} changed.`,
		change: `${watch.url}${part} changed since the last check. What it says now:\n${(reading.text ?? "").slice(0, EXCERPT)}`,
	};
}
