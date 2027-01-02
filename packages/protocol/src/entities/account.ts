import { FavoriteModelsSchema, Id, Lit, ModelRefSchema, Opt, Time } from "./shared.ts";
import { type Static, Type } from "typebox";

export const PlanStateSchema = Lit(["none", "trial", "active", "lapsed"] as const);

export type PlanState = Static<typeof PlanStateSchema>;

export const CapLimitsSchema = Type.Object(
	{
		dailyUsd: Opt(Type.Number({ minimum: 0, maximum: 1_000_000 })),
		monthlyUsd: Opt(Type.Number({ minimum: 0, maximum: 1_000_000 })),
		dailyTokens: Opt(Type.Number({ minimum: 0, maximum: 1_000_000_000_000 })),
		monthlyTokens: Opt(Type.Number({ minimum: 0, maximum: 1_000_000_000_000 })),
	},
	{
		description: "Usage caps on model use, per day and per month, in dollars and in tokens; an absent field is no cap.",
	},
);

export type CapLimits = Static<typeof CapLimitsSchema>;

export const UsageCapsSchema = Type.Object(
	{
		account: Opt(CapLimitsSchema),
		stops: Opt(Type.Union([Type.Literal("unattended"), Type.Literal("everything")])),
	},
	{
		description:
			"The account's usage caps: on all its bots together, and what a reached cap stops: work nobody is waiting on (the default) or the owner's own messages too.",
	},
);

export type UsageCaps = Static<typeof UsageCapsSchema>;

export const CapStateSchema = Type.Object(
	{
		id: Type.String({
			description: '"account:day:usd", "bot:<id>:month:tokens": one cap, whatever its limit.',
		}),
		scope: Type.Union([Type.Literal("account"), Type.Literal("bot")]),
		botId: Opt(Type.String()),
		period: Type.Union([Type.Literal("day"), Type.Literal("month")]),
		unit: Type.Union([Type.Literal("usd"), Type.Literal("tokens")]),
		limit: Type.Number(),
		used: Type.Number(),
		percent: Type.Number(),
		warn: Type.Boolean(),
		reached: Type.Boolean(),
		resetsAt: Type.Number({
			description: "When the day or month rolls over and the cap counts from zero again.",
		}),
	},
	{ description: "One cap measured against its use this UTC day or month." },
);

export type CapState = Static<typeof CapStateSchema>;

export const AccountSchema = Type.Object({
	id: Id,
	workspaceId: Id,
	name: Type.String(),
	email: Opt(Type.String()),
	handle: Opt(
		Type.String({
			description: "Lowercase letters, digits and hyphens, 3 to 20 characters; absent until chosen.",
		}),
	),
	timeZone: Type.String(),
	plan: PlanStateSchema,
	defaultModel: Opt(
		Type.With(ModelRefSchema, {
			description: "The model new bots start with, chosen by the user. There is no built-in default.",
		}),
	),
	helperModels: Type.Object(
		{
			memory: Opt(ModelRefSchema),
			catchUp: Opt(ModelRefSchema),
			groupJudge: Opt(ModelRefSchema),
			router: Opt(
				Type.With(ModelRefSchema, {
					description: "Picks which bot a message in a shared chat (a chat app, the account's mail address) is for.",
				}),
			),
			updates: Opt(Type.With(ModelRefSchema, { description: "Writes the quick updates sent while a bot works." })),
		},
		{
			description:
				"Helper models the user picked; each falls back to the bot's own model, or `defaultModel` outside a bot.",
		},
	),
	favoriteModels: FavoriteModelsSchema,
	keptOutApps: Opt(
		Type.Array(Type.String(), {
			maxItems: 30,
			description:
				"Apps on the owner's own computer that bots' screen steps stop in front of, beside the built-in ones (terminals, system settings, password managers, KnightCode): app names as the system shows them (a Windows process name, a Mac app name, a Linux program name), as keptOutAppName writes them.",
		}),
	),
	usageCaps: Opt(UsageCapsSchema),
	talkingStyle: Opt(
		Lit(["native", "warm", "casual"] as const, {
			description: "How every bot talks to the owner: neutral (native, the default), warm, or casual.",
		}),
	),
	quickUpdates: Opt(
		Type.Boolean({
			description: "Short updates the app sends in a bot's name while it works (on unless turned off).",
		}),
	),
	routinesInChat: Opt(
		Type.Boolean({
			description:
				"What a routine finds or asks also goes to the direct chat the owner wrote from last (on unless turned off).",
		}),
	),
	createdAt: Time,
});

export type Account = Static<typeof AccountSchema>;

/** The most apps the owner can keep bots out of, beside the built-in ones. */
export const KEPT_OUT_MAX = 30;

/**
 * An app name as the keep-out list holds it: its process or app name in lower case, without ".exe" or ".app"
 * ("Slack.exe" and "Slack.app" are "slack"); undefined for text that cannot be one.
 */
export function keptOutAppName(input: string): string | undefined {
	const name = input
		.trim()
		.toLowerCase()
		.replace(/\.(exe|app)$/, "")
		.trim();
	return /^[a-z0-9][a-z0-9 ._+-]{0,63}$/.test(name) ? name : undefined;
}

/** A handle, or the bot part of a bot's email address: lowercase letters, digits and hyphens, 3 to 20 characters. */
export const NAME_PATTERN = /^[a-z0-9-]{3,20}$/;

/** Names no handle or bot address may take. */
export const RESERVED_NAMES: ReadonlySet<string> = new Set([
	"abuse",
	"admin",
	"administrator",
	"billing",
	"help",
	"hostmaster",
	"info",
	"knightcode",
	"mailer-daemon",
	"no-reply",
	"noreply",
	"official",
	"postmaster",
	"root",
	"security",
	"staff",
	"support",
	"system",
	"webmaster",
]);

/** Checks a handle or bot address part against the shape and reserved-name rules. */
export function checkName(name: string): "ok" | "invalid" | "reserved" {
	if (!NAME_PATTERN.test(name)) return "invalid";
	return RESERVED_NAMES.has(name) ? "reserved" : "ok";
}

export const SignInMethodSchema = Type.Object({
	kind: Lit(["github", "google", "email", "passkey"] as const),
	label: Type.String(),
});

export type SignInMethod = Static<typeof SignInMethodSchema>;

export const PasskeySchema = Type.Object({ id: Id, name: Type.String(), createdAt: Time, lastUsedAt: Opt(Time) });

export const SignedInDeviceSchema = Type.Object(
	{
		id: Id,
		name: Type.String(),
		signedInAt: Time,
		lastSeenAt: Time,
		current: Type.Boolean(),
	},
	{
		description:
			'A device signed in to the account: "Chrome on Windows", when it signed in and was last used; `current`: this one.',
	},
);

export type SignedInDevice = Static<typeof SignedInDeviceSchema>;

export const ApiKeySchema = Type.Object(
	{
		id: Id,
		name: Type.String(),
		hint: Type.String(),
		scope: Type.Union([Type.Literal("read"), Type.Literal("work")], {
			description: '"read": list bots, read chats and work. "work": also send work.',
		}),
		outside: Type.Boolean({
			description: "What it sends reaches bots as outside text, not as the owner's own words.",
		}),
		bots: Opt(Type.Array(Id, { description: "The bots it reaches; every bot when absent." })),
		createdAt: Time,
		lastUsedAt: Opt(Time),
	},
	{
		description:
			"A key scripts and other agents reach the account's bots with; only its last four characters show again.",
	},
);

export type ApiKey = Static<typeof ApiKeySchema>;

export const ApiTaskSchema = Type.Object(
	{
		id: Id,
		botId: Id,
		text: Type.String(),
		status: Type.Union([
			Type.Literal("queued"),
			Type.Literal("working"),
			Type.Literal("waiting"),
			Type.Literal("done"),
			Type.Literal("failed"),
		]),
		reply: Opt(Type.String({ description: "The bot's answer, once done." })),
		note: Opt(
			Type.String({
				description: "Why it waits (a card for the owner) or failed (paused, a cap reached).",
			}),
		),
		progress: Type.Array(Type.String(), { description: "What the bot said while it worked, newest last." }),
		createdAt: Time,
		updatedAt: Time,
	},
	{ description: "Work sent to a bot through a key, and what its run said back." },
);

export type ApiTask = Static<typeof ApiTaskSchema>;

export type Passkey = Static<typeof PasskeySchema>;

export const ProviderFieldSchema = Type.Object(
	{ name: Id, label: Type.String(), optional: Opt(Type.Boolean()) },
	{ description: "A setting a provider needs beside its API key; `name` is the env value it reaches the provider as." },
);

export type ProviderField = Static<typeof ProviderFieldSchema>;

export const ProviderConnectionSchema = Type.Object(
	{
		provider: Id,
		name: Type.String(),
		kind: Lit(["oauth", "api_key"] as const),
		status: Lit(["connected", "reconnect", "available", "unavailable"] as const),
		signIn: Opt(Type.Boolean({ description: "The provider also has its own sign-in, in the desktop app." })),
		webSignIn: Opt(Type.Boolean({ description: "That sign-in also works from the website." })),
		fields: Opt(Type.Array(ProviderFieldSchema, { description: "What it needs beside the API key." })),
		note: Opt(Type.String({ description: "One line shown under the provider, such as how its usage is billed." })),
	},
	{ description: "A model provider the user can connect, and whether the cloud holds a working credential for it." },
);

export type ProviderConnection = Static<typeof ProviderConnectionSchema>;

export const SignInStateSchema = Type.Object(
	{
		status: Lit(["idle", "waiting", "connected", "failed"] as const),
		url: Opt(Type.String()),
		code: Opt(Type.String()),
		instructions: Opt(Type.String()),
		needsCode: Opt(Type.Boolean()),
		question: Opt(
			Type.Object(
				{ message: Type.String(), placeholder: Opt(Type.String()) },
				{
					description:
						"A question the sign-in waits on, such as GitHub Copilot's Enterprise domain. A blank answer is allowed.",
				},
			),
		),
		error: Opt(Type.String()),
	},
	{
		description:
			"A sign-in running from the website: where to go, what to type there, and whether a code or an answer comes back.",
	},
);

export type SignInState = Static<typeof SignInStateSchema>;

export const ModelOptionSchema = Type.Object(
	{
		provider: Id,
		providerName: Opt(
			Type.String({ description: "The provider's own name, such as \"OpenRouter\" or a local server's." }),
		),
		signIn: Opt(
			Type.Boolean({
				description: "The account reaches this provider through a sign-in (a subscription), not an API key.",
			}),
		),
		modelId: Id,
		name: Type.String(),
		thinking: Type.Array(Type.String()),
		images: Type.Boolean(),
		price: Opt(
			Type.Object(
				{ input: Type.Number(), output: Type.Number() },
				{
					description:
						"Its catalog price in US dollars per million tokens, read and written; absent through a sign-in (the plan pays) and for a model that costs nothing or whose price is unknown.",
				},
			),
		),
	},
	{ description: "A model the user's connected providers offer." },
);

export type ModelOption = Static<typeof ModelOptionSchema>;

export const OnboardingItemSchema = Type.Object({
	id: Lit(["providers", "bot", "app", "approvals", "chat-app"] as const),
	done: Type.Boolean(),
});

export const OnboardingSchema = Type.Object({ items: Type.Array(OnboardingItemSchema) });

export type Onboarding = Static<typeof OnboardingSchema>;
