import { Id, Json, Lit, Opt, PermissionLevelSchema, Time } from "./shared.ts";
import { type Static, Type } from "typebox";

export const CATALOG_CATEGORIES = [
	"developer",
	"productivity",
	"google-workspace",
	"microsoft-365",
	"crm-sales",
	"marketing-social",
	"seo",
	"support",
	"hr",
	"finance",
	"data",
] as const;

export const CatalogCategorySchema = Lit(CATALOG_CATEGORIES);

export type CatalogCategory = Static<typeof CatalogCategorySchema>;

export const ConnectorPermissionsSchema = Type.Object({
	reads: PermissionLevelSchema,
	writes: PermissionLevelSchema,
	tools: Type.Record(Type.String(), PermissionLevelSchema),
});

export type ConnectorPermissions = Static<typeof ConnectorPermissionsSchema>;

export const ServerHealthSchema = Type.Object({
	status: Lit(["ok", "error", "signin"] as const),
	checkedAt: Time,
	toolCount: Opt(Type.Number()),
	error: Opt(Type.String()),
	failures: Opt(
		Type.Number({
			description: "Calls in a row that could not reach the server; it counts as down from the second.",
		}),
	),
});

export type ServerHealth = Static<typeof ServerHealthSchema>;

export const ServerAuthSchema = Type.Object(
	{
		kind: Lit(["none", "token", "header", "oauth"] as const),
		token: Opt(Type.String({ maxLength: 4000, description: "The bearer token, or the header's value." })),
		header: Opt(Type.String({ maxLength: 100, description: "The header's name, for `header`." })),
		clientId: Opt(Type.String({ maxLength: 500, description: "For servers that do not register clients themselves." })),
		clientSecret: Opt(Type.String({ maxLength: 2000 })),
	},
	{
		description: "How HeyGofer signs in to a server the user adds. Secrets are write-only: they appear in no response.",
	},
);

export type ServerAuth = Static<typeof ServerAuthSchema>;

export const AppAccountSchema = Type.Object(
	{
		id: Id,
		label: Type.String(),
		main: Type.Boolean(),
		status: Lit(["connected", "pending", "reconnect"] as const),
	},
	{ description: 'One account of a connected app: the main one, or another the owner added beside it ("Personal").' },
);

export type AppAccount = Static<typeof AppAccountSchema>;

export const AppKeyFieldSchema = Type.Object(
	{
		name: Type.String(),
		label: Type.String(),
		secret: Type.Boolean({ description: "Typed hidden, like a password." }),
	},
	{ description: "One value an app asks for to connect with a key, such as its API key or the account's subdomain." },
);

export type AppKeyField = Static<typeof AppKeyFieldSchema>;

export const CatalogEntrySchema = Type.Object(
	{
		id: Id,
		name: Type.String(),
		maker: Type.String(),
		category: CatalogCategorySchema,
		icon: Type.String(),
		description: Type.String(),
		auth: Lit(["oauth", "api_key", "none"] as const),
		skills: Type.Array(Type.Object({ name: Type.String(), description: Type.String() })),
		usageNote: Opt(
			Type.String({
				maxLength: 500,
				description: "At most 500 characters; the bot always follows it when using the app.",
			}),
		),
		permissions: ConnectorPermissionsSchema,
		notice: Opt(
			Type.String({
				description: "One line naming a third party that processes this app's data, when one does.",
			}),
		),
		connection: Opt(
			Type.Object({
				status: Lit(["connected", "reconnect", "off"] as const),
				connectedAt: Time,
				pending: Opt(Type.Boolean({ description: "Its first sign-in was started and never finished." })),
			}),
		),
		accounts: Opt(
			Type.Array(AppAccountSchema, {
				description: "A connected app's accounts, when it has more than its main one or the main one was named.",
			}),
		),
		custom: Opt(
			Type.Boolean({
				description: "A server the user added themselves: it can be removed, and its address is shown to them.",
			}),
		),
		url: Opt(Type.String()),
		signIn: Opt(
			Type.Object(
				{ callbackUrl: Type.String(), clientId: Opt(Type.String()) },
				{
					description:
						"For a server the user added that signs in on its own page: the address to give it when registering HeyGofer there, and the client ID it issued, if any.",
				},
			),
		),
		health: Opt(
			Type.With(ServerHealthSchema, {
				description:
					"The newest check of a server HeyGofer reaches directly: whether it answered, and with how many tools.",
			}),
		),
		tools: Opt(
			Type.Array(
				Type.Object({
					name: Type.String(),
					description: Type.String(),
					read: Type.Boolean(),
					destructive: Opt(
						Type.Boolean({
							description:
								"It deletes or destroys something: it asks first even when the app's writes run on their own.",
						}),
					),
				}),
				{ description: "The server's tools as last listed, so each can get its own permission." },
			),
		),
	},
	{ description: "One app in the catalog. Deliberately has no field for where the entry came from." },
);

export type CatalogEntry = Static<typeof CatalogEntrySchema>;

export const SkillScopeSchema = Lit(["user", "bot", "app", "catalog"] as const);

export type SkillScope = Static<typeof SkillScopeSchema>;

export const SkillFileSchema = Type.Object(
	{ path: Type.String(), size: Type.Number() },
	{
		description:
			"A file kept beside a skill's steps, as in an Agent Skills folder: `references/` the bot reads when it needs them, `scripts/` it runs on its computer, `assets/` it copies or fills in. `path` is relative to the skill's folder.",
	},
);

export type SkillFile = Static<typeof SkillFileSchema>;

export const SkillFileUploadSchema = Type.Object(
	{
		path: Type.String(),
		content: Type.String(),
		encoding: Opt(Lit(["utf8", "base64"] as const)),
	},
	{ description: 'A file as sent: text as is, anything else base64 (`encoding: "base64"`).' },
);

export type SkillFileUpload = Static<typeof SkillFileUploadSchema>;

export const DroppedSkillFileSchema = Type.Object({ skill: Type.String(), path: Type.String(), reason: Type.String() });

export type DroppedSkillFile = Static<typeof DroppedSkillFileSchema>;

export const SavedStepsSchema = Type.Object(
	{
		id: Id,
		label: Type.String(),
		description: Opt(Type.String()),
		site: Opt(Type.String({ description: "The site its first address opens." })),
		steps: Type.Array(Type.String()),
		placeholders: Type.Array(Type.String(), { description: "What a replay must be given, by name." }),
		savedAt: Time,
		replays: Type.Number(),
		lastReplayAt: Opt(Time),
		lastOutcome: Opt(
			Type.Union(
				[
					Type.Object({ ok: Type.Literal(true) }),
					Type.Object({ ok: Type.Literal(false), step: Type.Number(), reason: Type.String() }),
				],
				{ description: "How the last replay went: every step ran, or the step it stopped at (from 1) and why." },
			),
		),
	},
	{
		description:
			'A browser task the bot saved as the steps that worked, which it replays in one call without working each step out again. `steps` are lines for the owner ("click button \\"Sign in\\""); typed text may hold placeholders a replay fills.',
	},
);

export type SavedSteps = Static<typeof SavedStepsSchema>;

export const PointedElementSchema = Type.Object(
	{
		ref: Type.String(),
		role: Type.String(),
		name: Type.String(),
		selector: Opt(Type.String()),
		text: Opt(Type.String()),
	},
	{
		description:
			"An element on the bot's page the owner pointed at on its screen: its ref for the bot's steps, role, name, a CSS selector and its words.",
	},
);

export type PointedElement = Static<typeof PointedElementSchema>;

export const SkillSchema = Type.Object({
	id: Id,
	name: Type.String({ minLength: 1 }),
	description: Type.String({ description: "When to use it, in one line." }),
	content: Type.String(),
	scope: SkillScopeSchema,
	botId: Opt(Id),
	appId: Opt(Id),
	files: Opt(
		Type.Array(SkillFileSchema, {
			description: "The skill's other files, sorted by path; absent when it is only its steps.",
		}),
	),
	ownerEdited: Opt(
		Type.Boolean({
			description: "A bot's skill the owner edited: the bot no longer changes it without asking.",
		}),
	),
	ownerOnly: Opt(
		Type.Boolean({
			description:
				"Only the owner starts it: bots use it only when the owner asks for it by name (disable-model-invocation).",
		}),
	),
	updatedAt: Time,
	usedAt: Opt(
		Type.With(Time, { description: "When a bot last read it (noted at most once a day); absent when no bot has yet." }),
	),
	uses: Opt(Type.Number({ description: "How many times bots have read it; absent before the first." })),
});

export type Skill = Static<typeof SkillSchema>;

export const SkillRevisionSchema = Type.Object(
	{
		version: Type.Number(),
		name: Type.String(),
		description: Type.String(),
		content: Type.String(),
		writtenAt: Type.With(Time, { description: "When this text was written." }),
		replacedAt: Type.With(Time, {
			description: 'When a change replaced it, and who made that change: "owner", or the bot\'s id.',
		}),
		replacedBy: Opt(Type.String()),
	},
	{ description: "An earlier version of a skill: the text a change replaced, newest first." },
);

export type SkillRevision = Static<typeof SkillRevisionSchema>;

export const SkillDraftSchema = Type.Object({
	name: Type.String(),
	description: Type.String(),
	content: Type.String(),
	ownerOnly: Opt(
		Type.Boolean({ description: "Its SKILL.md says only a person starts it (disable-model-invocation)." }),
	),
	files: Opt(
		Type.Array(SkillFileSchema, {
			description: "The files that come with it, listed before they are fetched (a GitHub preview).",
		}),
	),
});

export type SkillDraft = Static<typeof SkillDraftSchema>;

export const ChartSpecSchema = Type.Object(
	{
		kind: Lit(["line", "bar", "area", "pie"] as const),
		title: Opt(Type.String()),
		labels: Type.Array(Type.String()),
		series: Type.Array(Type.Object({ name: Type.String(), values: Type.Array(Type.Number()) })),
	},
	{ description: "A declarative chart the client renders; never code." },
);

export type ChartSpec = Static<typeof ChartSpecSchema>;

const Cell = Type.Union([Type.String(), Type.Number(), Type.Null()]);

export const PageActionSchema = Type.Union(
	[
		Type.Object({ kind: Type.Literal("routine"), routineId: Id }),
		Type.Object({
			kind: Type.Literal("connector"),
			appId: Id,
			tool: Type.String(),
			args: Type.Record(Type.String(), Json),
		}),
	],
	{ description: "What a page button, or a code page's `page.runRoutine` / `page.runAction`, does when pressed." },
);

export type PageAction = Static<typeof PageActionSchema>;

export const PageBlockSchema = Type.Union([
	Type.Object(
		{ type: Type.Literal("html"), id: Id, html: Type.String({ maxLength: 400_000 }), data: Opt(Json) },
		{
			description:
				"A whole page as the bot's own HTML (styles and scripts inline) with its data snapshot. The client runs it in a sandboxed frame with no network, so it can draw anything but reach nothing; actions go through the app.",
		},
	),
	Type.Object(
		{ type: Type.Literal("text"), id: Id, text: Type.String() },
		{ description: "Rich text as Markdown; rendered without raw HTML." },
	),
	Type.Object({
		type: Type.Literal("table"),
		id: Id,
		columns: Type.Array(Type.String()),
		rows: Type.Array(Type.Array(Cell)),
	}),
	Type.Object({ type: Type.Literal("chart"), id: Id, spec: ChartSpecSchema }),
	Type.Object({ type: Type.Literal("image"), id: Id, fileId: Id, alt: Type.String() }),
	Type.Object({ type: Type.Literal("file"), id: Id, fileId: Id, name: Type.String() }),
	Type.Object({
		type: Type.Literal("widget"),
		id: Id,
		title: Type.String(),
		source: Type.Object({ kind: Lit(["routine", "connector", "file"] as const), ref: Type.String() }),
		view: Lit(["number", "list", "table", "chart"] as const),
		data: Opt(Json),
		refreshedAt: Opt(Time),
	}),
	Type.Object({ type: Type.Literal("button"), id: Id, label: Type.String(), action: PageActionSchema }),
]);

export type PageBlock = Static<typeof PageBlockSchema>;

export const PageSummarySchema = Type.Object({
	id: Id,
	title: Type.String(),
	icon: Opt(Type.String({ description: "One emoji the bot picked for the page." })),
	ownerBotId: Id,
	pinned: Type.Boolean(),
	updatedAt: Time,
});

export type PageSummary = Static<typeof PageSummarySchema>;

export const PageSchema = Type.Object({
	...PageSummarySchema.properties,
	version: Type.Number(),
	blocks: Type.Array(PageBlockSchema),
});

export type Page = Static<typeof PageSchema>;

export const InboxKindSchema = Lit(["approval", "question", "takeover", "review", "failure", "task", "nudge"] as const);

export type InboxKind = Static<typeof InboxKindSchema>;

export const InboxItemSchema = Type.Object({
	id: Id,
	kind: InboxKindSchema,
	botId: Id,
	title: Type.String(),
	detail: Opt(Type.String()),
	entryId: Opt(Type.With(Id, { description: "The chat entry this item links to." })),
	approvalId: Opt(Id),
	createdAt: Time,
	pinned: Type.Boolean(),
	done: Type.Boolean(),
	read: Type.Boolean(),
});

export type InboxItem = Static<typeof InboxItemSchema>;

export const TaskSchema = Type.Object({
	id: Id,
	title: Type.String(),
	ownerBotId: Opt(Id),
	status: Lit(["open", "done"] as const),
	due: Opt(Time),
	source: Lit(["user", "bot", "open-work"] as const),
	createdAt: Time,
});

export type Task = Static<typeof TaskSchema>;

export const CatchUpSchema = Type.Object(
	{
		since: Time,
		summary: Type.String(),
		finished: Type.Array(InboxItemSchema),
		waiting: Type.Array(InboxItemSchema),
		failed: Type.Array(InboxItemSchema),
	},
	{ description: '"While you were away": what finished, waits and failed across bots.' },
);

export type CatchUp = Static<typeof CatchUpSchema>;
