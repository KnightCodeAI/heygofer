import { PlanStateSchema } from "./account.ts";
import { Id, Lit, ModelRefSchema, Opt, Time } from "./shared.ts";
import { type Static, Type } from "typebox";

export const VaultItemSchema = Type.Object(
	{
		id: Id,
		kind: Lit(["api", "login", "env"] as const),
		name: Type.String({ minLength: 1 }),
		origin: Opt(Type.String()),
		injection: Opt(Lit(["bearer", "header", "basic"] as const)),
		header: Opt(Type.String()),
		fields: Opt(
			Type.Array(Type.String(), {
				description:
					'A login\'s field names (never their values), so a bot knows what it can fill: "username", "password", "member id".',
			}),
		),
		alsoOrigins: Opt(
			Type.Array(Type.String(), {
				description: "Other sites a login may fill on (a single sign-on page), each allowed by the owner.",
			}),
		),
		createdAt: Time,
	},
	{ description: "Vault metadata. The value is write-only and appears in no response." },
);

export type VaultItem = Static<typeof VaultItemSchema>;

export const UsageRowSchema = Type.Object({
	botId: Id,
	routineId: Opt(Id),
	model: ModelRefSchema,
	runs: Type.Number(),
	inputTokens: Type.Number(),
	outputTokens: Type.Number(),
	costUsd: Type.Number({
		description: "The provider's cost as reported; the user pays the provider, not HeyGofer.",
	}),
	day: Type.String(),
});

export type UsageRow = Static<typeof UsageRowSchema>;

export const MaintenanceActionSchema = Lit(["stop", "update", "recover", "reset"] as const);

export type MaintenanceAction = Static<typeof MaintenanceActionSchema>;

export const SignInSchema = Type.Object({
	site: Type.String(),
	at: Time,
	how: Lit(["login", "owner", "typed"] as const),
});

export type SignIn = Static<typeof SignInSchema>;

export const ComputerStateSchema = Type.Object({
	status: Lit(["off", "starting", "awake", "saving", "sleeping", "restoring", "maintenance", "error"] as const),
	lastSavedAt: Opt(Time),
	generation: Opt(Type.Number()),
	screens: Type.Array(Type.Object({ botId: Id, controller: Lit(["bot", "user", "none"] as const) })),
	job: Opt(Type.Object({ action: MaintenanceActionSchema, step: Opt(Type.String()) })),
	saveUnreadable: Opt(
		Type.With(Type.Boolean(), {
			description: "The newest save can't be read, so the computer can't start until it is reset.",
		}),
	),
	recordings: Opt(Type.Array(Type.Object({ botId: Id, sessionId: Type.String(), startedAt: Time }))),
	hoursUsed: Type.Number(),
	hoursIncluded: Type.Number(),
});

export type ComputerState = Static<typeof ComputerStateSchema>;

export const ChatAppIdSchema = Lit(["discord", "whatsapp", "teams", "googlechat", "imessage"] as const, {
	description: "The chat apps linked by a code from Settings, beside Telegram.",
});

export type ChatAppId = Static<typeof ChatAppIdSchema>;

export const ChannelLinkSchema = Type.Object({
	id: Id,
	channel: Lit(["telegram", "slack", "email", "discord", "whatsapp", "teams", "googlechat", "imessage"] as const),
	botId: Opt(
		Type.With(Id, {
			description:
				"The bot the conversation is pinned to; absent when it is shared by every bot and each message is routed.",
		}),
	),
	externalId: Type.String(),
	label: Type.String(),
	mode: Opt(Lit(["mentions", "listen"] as const, { description: "For group conversations." })),
	rules: Opt(Type.String()),
	createdAt: Time,
});

export type ChannelLink = Static<typeof ChannelLinkSchema>;

export const ChannelsSchema = Type.Object({
	links: Type.Array(ChannelLinkSchema),
	slackInstalled: Type.Boolean(),
	chatApps: Opt(
		Type.Array(Type.Object({ id: ChatAppIdSchema, name: Type.String(), how: Type.String() }), {
			description: "The chat apps set up on this site: each one's name and where its link code is sent.",
		}),
	),
	imessage: Opt(
		Type.Object(
			{ via: Lit(["photon", "bluebubbles"] as const), url: Type.String() },
			{
				description:
					"The owner's iMessage line when connected: a Photon project (its id in `url`) or BlueBubbles on their Mac.",
			},
		),
	),
	address: Opt(
		Type.String({
			description:
				"The account's one mail address (its handle at the mail domain), when it has a handle. Every bot sends from it.",
		}),
	),
	telegramOff: Opt(Type.Literal(true, { description: "Set when this server has no Telegram bot." })),
	slackOff: Opt(Type.Literal(true, { description: "Set when this server has no Slack app." })),
	emailOff: Opt(
		Type.Literal(true, { description: "Set when this server has no mail domain, so bots have no email address." }),
	),
});

export type Channels = Static<typeof ChannelsSchema>;

export const ReceiptSchema = Type.Object({
	id: Id,
	at: Time,
	amount: Type.Number(),
	fee: Type.Number({
		description: "The payment processor's actual fee, deducted before credits are converted.",
	}),
	credited: Type.Number(),
});

export type Receipt = Static<typeof ReceiptSchema>;

export const BillingSchema = Type.Object({
	metered: Type.Boolean({
		description:
			"Whether this server charges for computer time: true only when it has a Stripe key. A self-hosted server without one has no plan, credits or limits.",
	}),
	plan: PlanStateSchema,
	trialEndsAt: Opt(Time),
	renewsAt: Opt(Time),
	endsAt: Opt(Type.With(Time, { description: "Set once the plan is cancelled: the day it ends instead of renewing." })),
	computerHours: Type.Object({ used: Type.Number(), included: Type.Number() }),
	storage: Type.Object({ usedBytes: Type.Number(), includedBytes: Type.Number() }),
	credits: Type.Number(),
	spendingLimit: Type.Union([Type.Number(), Type.Null()]),
	autoTopUp: Type.Object({ enabled: Type.Boolean(), threshold: Opt(Type.Number()), amount: Opt(Type.Number()) }),
	receipts: Type.Array(ReceiptSchema),
});

export type Billing = Static<typeof BillingSchema>;

export const HomeRoutingSchema = Type.Object({
	enabled: Type.Boolean(),
	route: Lit(["desktop", "tailscale"] as const),
	failClosed: Type.Boolean(),
	allowedPrivateHosts: Type.Array(Type.String()),
});

export type HomeRouting = Static<typeof HomeRoutingSchema>;

export const NotificationChoicesSchema = Type.Object(
	{
		needsYou: Type.Boolean(),
		replies: Type.Boolean(),
		routines: Type.Boolean(),
		prepared: Type.Boolean(),
		problems: Type.Boolean(),
		previews: Type.Boolean(),
	},
	{
		description:
			"What the owner's devices are told about, by kind, on top of each bot's own notification level: a bot that needs them (approvals, questions, sign-ins), its replies, routines (their reports, one paused after failures), work preparation got ready, and a bot that stopped making progress. `previews` shows what it is about in the notification, not only the bot's name.",
	},
);

export type NotificationChoices = Static<typeof NotificationChoicesSchema>;

export const TailscaleSchema = Type.Object({
	joined: Type.Boolean(),
	hasKey: Type.Boolean(),
	exitNode: Opt(Type.String()),
});

export type Tailscale = Static<typeof TailscaleSchema>;

export const SecurityEventSchema = Type.Object(
	{
		id: Id,
		at: Time,
		kind: Lit(["sign-in", "vault", "app", "approvals", "provider", "coding", "data", "api-key"] as const),
		text: Type.String(),
		botId: Opt(Id),
	},
	{ description: "One line of the account's security log. Never holds a secret's value." },
);

export type SecurityEvent = Static<typeof SecurityEventSchema>;

export const LocalModelServerSchema = Type.Object(
	{
		id: Id,
		name: Type.String({ minLength: 1 }),
		url: Type.String({
			minLength: 1,
			description: "Its address as the owner's computer reaches it, such as http://localhost:11434/v1.",
		}),
		models: Type.Array(Type.String({ minLength: 1 }), {
			description: "The models the owner chose to offer to bots.",
		}),
		vision: Opt(
			Type.Array(Type.String({ minLength: 1 }), {
				description:
					"Those of them that read images (a server does not say, so the owner marks them); the rest are text only.",
			}),
		),
		contextWindow: Type.Number({ description: "How much text a model here can take at once, in tokens." }),
		hasKey: Type.Boolean(),
	},
	{ description: "An OpenAI-compatible model server on the owner's own computer, reached through the desktop app." },
);

export type LocalModelServer = Static<typeof LocalModelServerSchema>;

export const LocalModelsSchema = Type.Object({
	servers: Type.Array(LocalModelServerSchema),
	desktopOnline: Type.Boolean({
		description: "Whether the desktop app is open and linked right now: local models answer only while it is.",
	}),
});

export type LocalModels = Static<typeof LocalModelsSchema>;

export const GitHubSettingsSchema = Type.Object(
	{
		installUrl: Opt(
			Type.String({ description: "Where to install the GitHub App; absent when this server has no app." }),
		),
		githubLinked: Type.Boolean({
			description: "Whether this account signed in with GitHub, which is how an installation finds its account.",
		}),
		installations: Type.Array(
			Type.Object({
				id: Type.String(),
				account: Type.String(),
				organization: Type.Boolean(),
				repositories: Lit(["all", "selected"] as const, {
					description: "Every repository, or the ones chosen on GitHub.",
				}),
				manageUrl: Type.String(),
			}),
		),
	},
	{ description: "The GitHub App's installations on this account." },
);

export type GitHubSettings = Static<typeof GitHubSettingsSchema>;
