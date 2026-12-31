import { defineTool } from "@knightcode/durable";
import { arr, lit, num, obj, opt, str, union } from "@knightcode/schema";
import { siteOf } from "../memory/notes.ts";
import { AUTHENTICATOR_FIELD } from "../vault/authenticator.ts";
import { ownWords, type Refused, refusedWith, withOwnWords } from "../web/own-words.ts";
import { blockedAdvice, otherRoutesHint } from "./site-routes.ts";

export type BrowserRequest =
	| { action: "snapshot"; offset?: number; selector?: string; element?: string; keys?: boolean }
	| { action: "navigate"; url: string; newTab?: boolean }
	| {
			action: "act";
			ref: string;
			do: ActKind;
			text?: string;
			to?: string;
			expect?: { role: string; name: string };
	  }
	| { action: "fill"; ref: string; secret: string }
	| { action: "location" }
	| { action: "dialog"; accept: boolean; text?: string }
	| { action: "tabs" }
	| { action: "tab"; id: string; close?: boolean }
	| { action: "wait"; text?: string; url?: string; ms?: number }
	| { action: "evaluate"; script: string }
	| { action: "screenshot"; ref?: string }
	| { action: "upload"; ref: string; paths: string[] }
	| { action: "downloads" }
	| { action: "record"; stop?: boolean }
	| { action: "point"; x: number; y: number; press?: boolean }
	| { action: "signOut"; site: string };

export type PointedElement = {
	ref: string;
	role: string;
	name: string;
	selector?: string;
	text?: string;
	frame?: string;
	submits?: { role: string; name: string; text?: string };
};

export const RECORDING_MAX_SECONDS = 5 * 60;

export type TabRecording = {
	active: boolean;
	startedAt?: number;
	path?: string;
	seconds?: number;
	bytes?: number;
	note?: string;
	data?: string;
};

export const ACT_KINDS = [
	"click",
	"double_click",
	"right_click",
	"type",
	"select",
	"press",
	"hover",
	"scroll",
	"check",
	"uncheck",
	"drag",
] as const;
export type ActKind = (typeof ACT_KINDS)[number];

export type BrowserTab = { id: string; url: string; title: string; active: boolean };

export type BrowserResult = {
	url?: string;
	title?: string;
	snapshot?: string;
	error?: string;
	own?: true;
	about?: string;
	pointer?: { x: number; y: number };
	dialog?: { type: string; message: string };
	tabs?: BrowserTab[];
	tabNote?: string;
	image?: { data: string; mimeType: string };
	value?: string;
	more?: number;
	downloads?: string[];
	challenge?: string;
	blocked?: string;
	signIn?: "password" | "code";
	typedPassword?: boolean;
	signInNote?: string;
	uncertain?: boolean;
	recording?: TabRecording;
	posted?: string;
	element?: PointedElement;
	frames?: string[];
	also?: BrowserResult[];
};

export const clockOf = (seconds: number) =>
	`${Math.floor(seconds / 60)}:${String(Math.round(seconds) % 60).padStart(2, "0")}`;

function recordingText(recording: TabRecording, posted?: string): string {
	if (recording.active)
		return `Recording this tab${recording.note ? ` (${recording.note})` : ""}: everything on it from now is in the video, until you stop it with browser_page stop_recording (at most ${RECORDING_MAX_SECONDS / 60} minutes; it also stops when your task ends).`;
	if (!recording.path) return recording.note ?? "Not recording.";
	const length = recording.seconds !== undefined ? ` (${clockOf(recording.seconds)})` : "";
	return posted
		? `The recording${length} is in the chat as ${posted}${recording.note ? `; ${recording.note}` : ""}.`
		: `The recording${length} is saved at ${recording.path}${recording.note ? `; ${recording.note}` : ""}. Share it with share_file.`;
}

export type DesktopRequest =
	| { action: "screenshot"; always?: boolean }
	| { action: "click" | "double_click" | "move"; x: number; y: number }
	| { action: "type"; text: string }
	| { action: "key"; keys: string[] }
	| { action: "scroll"; x: number; y: number; dy: number }
	| { action: "drag"; points: Array<{ x: number; y: number }> };

export const DRAG_POINTS_MAX = 50;

export type DesktopResult = {
	image?: { data: string; mimeType: string };
	unchanged?: boolean;
	error?: string;
	own?: true;
	about?: string;
};

export const ownRefusal = (error: string, about?: string): { error: string; own: true; about?: string } => ({
	error,
	own: true,
	...(about ? { about } : {}),
});

export type ComputerRefusal = { text: string; asked: boolean };

export interface ComputerAccess {
	browser(request: BrowserRequest): Promise<BrowserResult>;
	desktop(request: DesktopRequest): Promise<DesktopResult>;
	fillLogin(ref: string, item: string, field: string): Promise<BrowserResult>;
	showScreen(caption: string): Promise<string>;
	checkSite?(url: string): Promise<Refused | undefined>;
	siteNotes?(url: string): Promise<string[]>;
}

export const SITE_NOTES_AGAIN_MS = 30 * 60_000;

const text = (value: unknown, isError = false) => ({
	output: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value) }],
	...(isError ? { isError } : {}),
});

export type BrowserOutput = {
	output: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
	isError?: boolean;
	details?: ReturnType<typeof ownWords>["details"];
};

export const outputText = (result: BrowserOutput) =>
	result.output.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");

export const tabLines = (tabs: readonly BrowserTab[]) =>
	tabs
		.map((tab) => `[${tab.id}] ${tab.title || "(no title)"} — ${tab.url}${tab.active ? " (current)" : ""}`)
		.join("\n");

const pageText = (result: BrowserResult): string =>
	[
		result.about,
		result.tabNote,
		result.url && `URL: ${result.url}`,
		result.title && `Title: ${result.title}`,
		result.challenge &&
			`Security check: ${result.challenge} Only the owner can pass it, and never try to solve it yourself. First look for another way to the same goal. ${otherRoutesHint(result.url)} If none fits, ask the owner once with request_takeover; the card hands your screen back by itself once the check is gone.`,
		result.blocked && `Blocked: ${result.blocked} ${blockedAdvice(result.url)}`,
		result.signInNote,
		result.snapshot,
		result.value !== undefined ? `Value: ${result.value}` : undefined,
		result.tabs?.length ? `Tabs:\n${tabLines(result.tabs)}` : undefined,
		result.downloads?.length ? `Downloads (share one with share_file):\n${result.downloads.join("\n")}` : undefined,
		result.recording ? recordingText(result.recording, result.posted) : undefined,
	]
		.filter(Boolean)
		.join("\n");

const readOn = ({ more }: BrowserResult) =>
	typeof more === "number"
		? `The page has more text than is shown: read on with browser_page read, offset ${more}.`
		: undefined;

const lines = (...said: (string | false | undefined)[]) => said.filter(Boolean).join("\n");

const refused = (said: string, outside: string, after?: string): BrowserOutput =>
	withOwnWords(refusedWith({ said, about: outside }), after ? { after } : {});

export const browserOutput = (result: BrowserResult): BrowserOutput => {
	const page = pageText(result);
	const more = readOn(result);
	if (!result.error) {
		const { image } = result;
		const picture = image ? [{ type: "image" as const, data: image.data, mimeType: image.mimeType }] : [];
		const shown = { output: [...text(page || "Done.").output, ...picture] };
		return more ? withOwnWords(shown, { after: more }) : shown;
	}
	if (result.own) return refused(result.error, page, more);
	const failed = text(page ? `${result.error}\n\n${page}` : result.error, true);
	const after = lines(more, result.uncertain && MAY_HAVE_HAPPENED);
	return after ? withOwnWords(failed, { after }) : failed;
};

const MAY_HAVE_HAPPENED = "The step may have happened: look at the page before doing it again.";

const desktopOutput = (result: DesktopResult) => {
	if (result.error) return result.own ? refused(result.error, result.about ?? "") : text(result.error, true);
	if (result.unchanged) return text("The screen has not changed since the last screenshot.");
	if (!result.image) return text("Done.");
	return { output: [{ type: "image" as const, data: result.image.data, mimeType: result.image.mimeType }] };
};

const STEP_FIELDS = {
	ref: str(),
	do: str({
		description:
			"click, double_click, right_click, type, select, press, hover, scroll, check, uncheck, drag (to: end ref), accept, dismiss",
	}),
	text: opt(str()),
	to: opt(str()),
	vaultItem: opt(str({ description: "A login's vault item id (list_secrets shows them)" })),
	field: opt(str({ description: "The login's field to fill: username, password, or another it has" })),
};

export type BrowserStep = {
	ref: string;
	do: string;
	text?: string | undefined;
	to?: string | undefined;
	vaultItem?: string | undefined;
	field?: string | undefined;
};

export const BROWSER_STEPS_MAX = 20;

export function refOf(ref: string): string {
	const trimmed = ref.trim();
	return /^\[?(\d+)\]?(?:\s|$)/.exec(trimmed)?.[1] ?? trimmed;
}

async function actOnce(computer: ComputerAccess, step: BrowserStep): Promise<BrowserResult> {
	const ref = refOf(step.ref);
	if (step.vaultItem) {
		if (!step.field)
			return ownRefusal("Say which field (username, password, or another the login has) to fill from the vault.");
		return computer.fillLogin(ref, step.vaultItem, step.field);
	}
	if (step.do === "accept" || step.do === "dismiss")
		return computer.browser({
			action: "dialog",
			accept: step.do === "accept",
			...(step.text === undefined ? {} : { text: step.text }),
		});
	const kind = ACT_KINDS.find((known) => known === step.do);
	if (!kind) return ownRefusal(`Unknown do: use one of ${[...ACT_KINDS, "accept", "dismiss"].join(", ")}.`);
	if (kind === "drag" && !step.to) return ownRefusal("Say where the drag ends with to (a ref).");
	return computer.browser({
		action: "act",
		ref,
		do: kind,
		...(step.text === undefined ? {} : { text: step.text }),
		...(step.to === undefined ? {} : { to: refOf(step.to) }),
	});
}

function stepName(index: number, step: BrowserStep): string {
	const does = [...ACT_KINDS, "accept", "dismiss"].includes(step.do) ? step.do : "unknown";
	const ref = refOf(step.ref);
	const on = ref === "page" || ref === "dialog" ? ` the ${ref}` : /^\d+$/.test(ref) ? ` ${ref}` : "";
	return `${index + 1} (${does}${on})`;
}

export async function browserSteps(computer: ComputerAccess, steps: readonly BrowserStep[]): Promise<BrowserOutput> {
	if (steps.length === 0) return ownWords("Give at least one step.");
	if (steps.length > BROWSER_STEPS_MAX) return ownWords(`At most ${BROWSER_STEPS_MAX} steps in one call; split them.`);
	let address = (await computer.browser({ action: "location" })).url;
	for (const [index, step] of steps.entries()) {
		const result = await actOnce(computer, step);
		if (result.error) {
			const done = index === 0 ? "No step was done." : `Steps 1 to ${index} were done.`;
			const rest = index + 1 < steps.length ? " The steps after it were not run." : "";
			const page = result.snapshot ? result : await computer.browser({ action: "snapshot" });
			const how = result.own
				? `failed: ${result.error}`
				: result.uncertain
					? "stopped partway and may have happened: look at the page before doing it again."
					: "failed.";
			return refused(
				`Step ${stepName(index, step)} ${how} ${done}${rest}`,
				[result.own ? result.about : result.error, pageText(page)].filter(Boolean).join("\n\n"),
				readOn(page),
			);
		}
		const moved = address !== undefined && result.url !== undefined && result.url !== address;
		address = result.url ?? address;
		if (moved && index + 1 < steps.length) {
			const page = await computer.browser({ action: "snapshot" });
			return refused(
				`The page changed to another address after step ${stepName(index, step)}, so steps ${index + 2} to ${steps.length} were not run: take them from the page below.`,
				[page.error, pageText(page)].filter(Boolean).join("\n\n"),
				readOn(page),
			);
		}
	}
	const page = await computer.browser({ action: "snapshot" });
	if (page.error) return browserOutput(page);
	const more = readOn(page);
	const did = text(`Did all ${steps.length} steps.\n\n${pageText(page)}`);
	return more ? withOwnWords(did, { after: more }) : did;
}

function siteNoteTeller(computer: ComputerAccess) {
	const told = new Map<string, number>();
	return async (result: BrowserOutput, url: string | undefined): Promise<BrowserOutput> => {
		const site = url && siteOf(url);
		if (!site || !computer.siteNotes || result.isError) return result;
		const last = told.get(site);
		if (last !== undefined && Date.now() - last < SITE_NOTES_AGAIN_MS) return result;
		const lines = await computer.siteNotes(url).catch(() => []);
		told.set(site, Date.now());
		if (lines.length === 0) return result;
		const said = `Your notes about ${site} (site_note corrects them):\n${lines.map((line) => `- ${line}`).join("\n")}`;
		const [first, ...rest] = result.output;
		return first?.type === "text"
			? { ...result, output: [{ type: "text" as const, text: `${said}\n\n${first.text}` }, ...rest] }
			: { ...result, output: [{ type: "text" as const, text: said }, ...result.output] };
	};
}

const BROWSER_PAGE_DESCRIPTION =
	"More of your browser. tabs lists your tabs; switch {tab} works in another; close {tab}; new_tab {url} opens one. wait {text|url, ms} waits for text or an address (or the page load). read {offset?, selector?} shows more of a long page or one part of it. screenshot {ref?} shows the page, or one element, as a picture. evaluate {script} runs a JavaScript expression in the page for what its text misses. upload {ref, paths} puts files from your computer into a file field. downloads lists your downloaded files (share one with share_file). record starts a video of this tab (to show the owner how something is done, or what happened); stop_recording ends it and posts it in the chat.";

type PageArgs = {
	action: string;
	tab?: string | undefined;
	url?: string | undefined;
	text?: string | undefined;
	ms?: number | undefined;
	offset?: number | undefined;
	selector?: string | undefined;
	ref?: string | undefined;
	script?: string | undefined;
	paths?: string[] | undefined;
};

export const WAIT_MAX_MS = 30_000;

async function browserPage(computer: ComputerAccess, args: PageArgs): Promise<BrowserResult> {
	const need = (value: unknown, what: string) =>
		value === undefined || value === "" ? ownRefusal(`${args.action} needs ${what}.`) : undefined;
	switch (args.action) {
		case "tabs":
			return computer.browser({ action: "tabs" });
		case "switch":
		case "close":
			return (
				need(args.tab, "tab (an id from tabs)") ??
				computer.browser({ action: "tab", id: args.tab!, close: args.action === "close" })
			);
		case "new_tab": {
			const missing = need(args.url, "url");
			if (missing) return missing;
			const refused = await computer.checkSite?.(args.url!);
			return refused
				? ownRefusal(refused.said, refused.about)
				: computer.browser({ action: "navigate", url: args.url!, newTab: true });
		}
		case "wait":
			return computer.browser({
				action: "wait",
				...(args.text ? { text: args.text } : {}),
				...(args.url ? { url: args.url } : {}),
				ms: Math.min(Math.max(args.ms ?? 10_000, 0), WAIT_MAX_MS),
			});
		case "read":
			return computer.browser({
				action: "snapshot",
				...(args.offset ? { offset: Math.max(0, Math.floor(args.offset)) } : {}),
				...(args.selector ? { selector: args.selector } : {}),
			});
		case "screenshot":
			return computer.browser({ action: "screenshot", ...(args.ref ? { ref: refOf(args.ref) } : {}) });
		case "evaluate":
			return need(args.script, "script") ?? computer.browser({ action: "evaluate", script: args.script! });
		case "upload":
			return (
				need(args.ref, "ref (the file field)") ??
				(args.paths?.length ? undefined : ownRefusal("upload needs paths (files on your computer).")) ??
				computer.browser({ action: "upload", ref: refOf(args.ref!), paths: args.paths! })
			);
		case "downloads":
			return computer.browser({ action: "downloads" });
		case "record":
			return computer.browser({ action: "record" });
		case "stop_recording":
			return computer.browser({ action: "record", stop: true });
		default:
			return ownRefusal(
				`Unknown action: use tabs, switch, close, new_tab, wait, read, screenshot, evaluate, upload or downloads.`,
			);
	}
}

export function computerTools(computer: ComputerAccess) {
	const withSiteNotes = siteNoteTeller(computer);
	return [
		defineTool({
			name: "browser_snapshot",
			description: "See your browser's current page as text, with a ref for each element to act on.",
			parameters: obj({}),
			execute: async () => browserOutput(await computer.browser({ action: "snapshot" })),
		}),
		defineTool({
			name: "browser_navigate",
			description: 'Open a URL in your browser ("back" goes back); returns its text and refs.',
			parameters: obj({ url: str() }),
			execute: async ({ url }) => {
				const refused = url === "back" ? undefined : await computer.checkSite?.(url);
				if (refused) return refusedWith(refused);
				const opened = await computer.browser({ action: "navigate", url });
				const page = opened.error || opened.dialog ? opened : await computer.browser({ action: "snapshot" });
				return withSiteNotes(browserOutput(page), page.url ?? opened.url);
			},
		}),
		defineTool({
			name: "browser_act",
			description:
				'Act on a ref from your latest view of a page. press: text "Enter"; scroll: ref "page", text "down"/"up"; a dialog: ref "dialog", accept (text answers a prompt) or dismiss. Sign-ins: vaultItem + field fills from the vault, unseen.',
			parameters: obj(STEP_FIELDS),
			execute: async (args) => {
				const page = await actOnce(computer, args);
				return withSiteNotes(browserOutput(page), page.url);
			},
		}),
		defineTool({
			name: "browser_steps",
			description: `Several browser_act steps in one call, in order, on the page you last saw (fill a form's fields, then submit): each step takes browser_act's fields. Up to ${BROWSER_STEPS_MAX}. Stops at the first step that fails or once the page's address changes, then shows the page as browser_snapshot does.`,
			deferred: true,
			parameters: obj({ steps: arr(obj(STEP_FIELDS)) }),
			execute: async ({ steps }) => {
				const done = await browserSteps(computer, steps);
				return withSiteNotes(done, /^URL: (\S+)/m.exec(outputText(done))?.[1]);
			},
		}),
		defineTool({
			name: "browser_page",
			description: BROWSER_PAGE_DESCRIPTION,
			deferred: true,
			parameters: obj({
				action: str({
					description:
						"tabs, switch, close, new_tab, wait, read, screenshot, evaluate, upload, downloads, record or stop_recording",
				}),
				tab: opt(str({ description: "switch/close: a tab id from tabs" })),
				url: opt(str({ description: "new_tab: the address; wait: part of the address to wait for" })),
				text: opt(str({ description: "wait: text to wait for on the page" })),
				ms: opt(num({ description: "wait: how long at most, in milliseconds (default 10000, at most 30000)" })),
				offset: opt(num({ description: "read: the page text from this character on" })),
				selector: opt(str({ description: "read: only this part of the page (a CSS selector)" })),
				ref: opt(str({ description: "screenshot: only this element; upload: the file field" })),
				script: opt(str({ description: "evaluate: one JavaScript expression; its value comes back as JSON" })),
				paths: opt(arr(str(), { description: "upload: absolute paths of files on your computer" })),
			}),
			execute: async (args) => {
				const page = await browserPage(computer, args);
				return withSiteNotes(browserOutput(page), page.url);
			},
		}),
		defineTool({
			name: "computer_screenshot",
			description: "See your whole desktop (1280x800): other apps, or what browser_snapshot misses.",
			parameters: obj({}),
			execute: async () => desktopOutput(await computer.desktop({ action: "screenshot" })),
		}),
		defineTool({
			name: "show_screen",
			description: "Post a screenshot of your screen in the chat for the owner, with a one-line caption.",
			parameters: obj({ caption: str() }),
			execute: async ({ caption }) => {
				try {
					return text(`Posted the screen in the chat (${await computer.showScreen(caption)}).`);
				} catch (error) {
					return text(error instanceof Error ? error.message : String(error), true);
				}
			},
		}),
		defineTool({
			name: "computer_act",
			description:
				'Click, double-click, type, press keys (xdotool names, e.g. ["ctrl+l"]) or scroll on your desktop, at computer_screenshot coordinates. drag holds the button down along points (at least two, from the start to the end), for sliders, canvases and drawing that elements cannot do.',
			deferred: true,
			parameters: obj({
				action: union([
					lit("click"),
					lit("double_click"),
					lit("move"),
					lit("type"),
					lit("key"),
					lit("scroll"),
					lit("drag"),
				]),
				x: opt(num()),
				y: opt(num()),
				text: opt(str()),
				keys: opt(arr(str())),
				dy: opt(num()),
				points: opt(arr(obj({ x: num(), y: num() }))),
			}),
			execute: async (args) => {
				const { action } = args;
				const request: DesktopRequest | undefined =
					action === "type"
						? args.text === undefined
							? undefined
							: { action, text: args.text }
						: action === "key"
							? args.keys?.length
								? { action, keys: args.keys }
								: undefined
							: action === "drag"
								? (args.points?.length ?? 0) >= 2
									? { action, points: args.points!.slice(0, DRAG_POINTS_MAX) }
									: undefined
								: args.x === undefined || args.y === undefined
									? undefined
									: action === "scroll"
										? { action, x: args.x, y: args.y, dy: args.dy ?? 3 }
										: { action, x: args.x, y: args.y };
				if (!request) return ownWords("Missing arguments for that action.");
				return desktopOutput(await computer.desktop(request));
			},
		}),
	];
}

export type SavedLogin = {
	id: string;
	name: string;
	kind: string;
	origin?: string | undefined;
	fields?: readonly string[] | undefined;
	alsoOrigins?: readonly string[] | undefined;
};

export function signInNote(
	siteOf: SiteOf,
	kind: "password" | "code",
	pageUrl: string,
	items: readonly SavedLogin[],
): string {
	let host = "this site";
	try {
		host = new URL(pageUrl).hostname.replace(/^www\./, "");
	} catch {}
	const logins = items.filter(
		(item) => item.kind === "login" && originMatches(siteOf, pageUrl, item.origin, item.alsoOrigins ?? []),
	);
	const named = (item: SavedLogin) =>
		`"${item.name}" (vault item ${item.id}${item.fields?.length ? `, fields ${item.fields.join(", ")}` : ""})`;
	if (kind === "code") {
		for (const login of logins) {
			const field = login.fields?.find((name) => AUTHENTICATOR_FIELD.test(name));
			if (field)
				return `This page asks for a one-time code. The vault login ${named(login)} holds the site's authenticator: fill its ${field} field with browser_act (vaultItem and field), which puts in the code it gives now.`;
		}
		return `This page asks for a one-time code, and the vault has no authenticator for ${host}. Ask the owner: request_secret with kind "code" (the code goes straight into the page), or request_takeover with the reason "Enter the code for ${host}" so they type it on your screen. Never ask for a code in chat.`;
	}
	if (logins.length > 0)
		return `This page asks to sign in. The vault has ${logins.length === 1 ? "a login" : "logins"} for ${host}: ${logins.map(named).join("; ")}. Fill the fields with browser_act (vaultItem and field); you never see the values.`;
	return `This page asks to sign in, and the vault has no login for ${host}. If you must be signed in to go on, hand the owner the screen now: request_takeover with the reason "Sign in to ${host}". They sign in on your screen and hand it back, and your browser keeps the sign-in. Never ask for a password in chat.`;
}

export type SiteOf = (host: string) => string;

export function originMatches(
	siteOf: SiteOf,
	pageUrl: string,
	itemOrigin: string | undefined,
	also: readonly string[] = [],
): boolean {
	if (!itemOrigin) return false;
	try {
		const page = new URL(pageUrl);
		const item = new URL(itemOrigin);
		if (also.includes(page.origin)) return true;
		if (page.origin === item.origin) return true;
		return page.protocol === item.protocol && siteOf(page.hostname) === siteOf(item.hostname);
	} catch {
		return false;
	}
}
