import type { RouteName, RouteRequest, RouteResponse } from "../api.ts";

export const SPEECH_NAMES = [
	["openai", "OpenAI"],
	["elevenlabs", "ElevenLabs"],
	["deepgram", "Deepgram"],
	["cartesia", "Cartesia"],
	["gemini", "Gemini"],
	["grok", "Grok"],
	["fish", "Fish Audio"],
] as const;

export class FakeHttpError extends Error {
	readonly status: number;
	readonly code: string;

	constructor(status: number, code: string, message?: string) {
		super(message ?? code);
		this.status = status;
		this.code = code;
	}
}

export type Handlers = { [N in RouteName]: (request: RouteRequest<N>) => RouteResponse<N> | Promise<RouteResponse<N>> };

export const APP_EVENTS: Record<string, { id: string; name: string; description: string }[]> = {
	gmail: [
		{ id: "new_message", name: "New email", description: "A message arrives in the inbox" },
		{ id: "new_label", name: "Email labeled", description: "A label is added to a message" },
	],
	"google-calendar": [{ id: "event_starting", name: "Event starting", description: "An event starts in 10 minutes" }],
	hubspot: [{ id: "deal_stage", name: "Deal stage changed", description: "A deal moves to another stage" }],
};

export const DEFAULT_REPLY = "On it. I'll work through this and report back here with what I find.";

export const FEE_RATE = 0.029;

export const FEE_FIXED = 0.3;

export const CREDIT_MARKUP = 1.1;

export const POINTER_PATH: [number, number, boolean][] = [
	[640, 400, false],
	[420, 120, true],
	[900, 520, true],
];

export const COMPUTER_TOUR: { label: string; at?: [number, number, boolean] }[] = [
	{ label: "Opening example.com" },
	{ label: "Reading the page" },
	{ label: "Clicking", at: [420, 120, true] },
	{ label: "Scrolling", at: [640, 520, false] },
	{ label: "Typing", at: [560, 300, true] },
	{ label: "Pressing Enter" },
	{ label: "Reading the page" },
	{ label: "Clicking", at: [900, 520, true] },
	{ label: "Looking at the page" },
];

export const TOUR_STEP_MS = 1_600;
export const TOUR_MS = COMPUTER_TOUR.length * TOUR_STEP_MS;

export const WANTS_COMPUTER = /\b(browse|browser|computer|screen|website|sign in|log in)\b/i;

export const WANTS_SIGN_IN = /\b(sign in|log in)\b/i;
export const WANTS_LOGIN = /\bask me for (a|the) login\b/i;
export const WANTS_PAGE = /\bshow me the roadmap\b/i;

export const GITHUB_FILES: Record<string, string> = {
	"references/style.md": "# Release notes style\n\nOne line per change, past tense, no ticket numbers.\n",
	"scripts/collect.py":
		"import subprocess\n\nprint(subprocess.run(['gh', 'pr', 'list', '--state', 'merged'], capture_output=True, text=True).stdout)\n",
};

export function defined<T extends object>(value: T): Partial<T> {
	return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as Partial<T>;
}

export const FAKE_BOT_TOOLS = [
	{ name: "web_search", description: "Search the web." },
	{ name: "web_fetch", description: "Read a web page." },
	{ name: "send_email", description: "Send an email from the bot's own address." },
	{ name: "save_page", description: "Build a page shown in the app." },
	{ name: "save_note", description: "Remember one fact for later chats." },
	{ name: "message_bot", description: "Message another of your bots." },
	{ name: "generate_image", description: "Make an image." },
	{ name: "bash", description: "Run a command on the computer." },
];

export const FAKE_SERVER_TOOLS = [
	{ name: "search", description: "Search the server's records.", read: true },
	{ name: "create_record", description: "Create a record.", read: false },
];

export function safeHost(url: string): string | undefined {
	try {
		return new URL(url).host;
	} catch {
		return undefined;
	}
}
