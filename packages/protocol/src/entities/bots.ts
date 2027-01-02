import { AvatarSchema } from "../avatars.ts";
import { CapLimitsSchema } from "./account.ts";
import { ApprovalModeSchema, Id, Lit, ModelRefSchema, NotifySchema, Opt, Time } from "./shared.ts";
import { type Static, Type } from "typebox";

export const BotStatusSchema = Lit(["idle", "working", "sleeping"] as const);

export type BotStatus = Static<typeof BotStatusSchema>;

export const SiteRulesSchema = Type.Object(
	{
		only: Opt(Type.Array(Type.String(), { maxItems: 100 })),
		never: Opt(Type.Array(Type.String(), { maxItems: 100 })),
	},
	{
		description:
			"The owner's rules for the sites a bot opens and reads (web reads and its browser): with `only`, just those sites (an empty list: none); `never` sites are refused either way. Each is a site name as siteName writes it, and covers its subdomains.",
	},
);

export type SiteRules = Static<typeof SiteRulesSchema>;

/** The most sites one list of a bot's site rules holds. */
export const SITE_RULES_MAX = 100;

/**
 * A site as the rules hold it: the host of what was written, in lower case, without "www." ("https://www.Example.com/a"
 * is "example.com"); undefined for text that names no site.
 */
export function siteName(input: string): string | undefined {
	let host = input.trim().toLowerCase();
	if (!host) return undefined;
	try {
		host = new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(host) ? host : `https://${host}`).hostname;
	} catch {
		return undefined;
	}
	host = host
		.replace(/^\*\./, "")
		.replace(/^www\./, "")
		.replace(/\.$/, "");
	return /^(?=.{1,253}$)([a-z0-9-]{1,63}\.)+[a-z0-9-]{2,63}$/.test(host) || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)
		? host
		: undefined;
}

const UnreadRev = Opt(
	Type.Number({ description: "Goes up with each change of unread, so the newer of two numbers can be told." }),
);

export const BotSchema = Type.Object({
	id: Id,
	name: Type.String({ minLength: 1 }),
	purpose: Type.String({ description: 'The one-line "what I\'m for" other bots read.' }),
	instructions: Type.String(),
	instructionsVersion: Type.Number(),
	model: ModelRefSchema,
	avatar: AvatarSchema,
	approvals: Type.Union([ApprovalModeSchema, Type.Literal("default")], {
		description: "The bot's approval mode, or \"default\" for the user's.",
	}),
	computerAccess: Type.Boolean(),
	notify: NotifySchema,
	preparation: Type.Boolean({
		description: "Automatic preparation: the bot reads its sources on its own and nudges the owner with prepared work.",
	}),
	showTools: Type.Boolean(),
	appIds: Type.Array(Id),
	disabledTools: Opt(Type.Array(Type.String(), { description: "Tools the owner turned off for this bot, by name." })),
	privateComputer: Opt(
		Type.Boolean({
			description: "The bot has a computer of its own instead of its own user on the account's shared computer.",
		}),
	),
	sites: Opt(
		Type.With(SiteRulesSchema, {
			description: "The owner's rules for the sites it opens and reads; absent: any site.",
		}),
	),
	caps: Opt(Type.With(CapLimitsSchema, { description: "Usage caps on this bot alone; absent: none." })),
	suggestSkills: Opt(
		Type.Boolean({
			description:
				"It proposes skills from its recent work, as cards the owner saves or dismisses. Off unless turned on.",
		}),
	),
	finishCheck: Opt(
		Type.Boolean({
			description:
				"After a task the owner gave, a second look checks it was finished, and the bot goes on when it was not. On unless turned off.",
		}),
	),
	starters: Opt(
		Type.Array(Type.String({ maxLength: 200 }), {
			maxItems: 3,
			description: "Example first tasks, shown in its empty chat to put in the message box; absent: general ones.",
		}),
	),
	recordingSince: Opt(Type.With(Time, { description: "When its video of its browser tab started, while one runs." })),
	status: BotStatusSchema,
	pinned: Type.Boolean(),
	archived: Type.Boolean(),
	paused: Opt(
		Type.Boolean({
			description:
				"The owner paused it: its run was stopped, and nothing new starts until they resume it. Everything is kept.",
		}),
	),
	sectionId: Opt(Id),
	unread: Type.Number({
		description:
			"Finished answers and waiting cards the owner has not seen, 0 once the chat was open on a screen. The owner can also set it by hand.",
	}),
	unreadRev: UnreadRev,
	needsYou: Type.Boolean(),
	managedBy: Opt(
		Type.With(Id, { description: "The bot that manages this one, when a manager created it or was assigned it." }),
	),
	manager: Opt(
		Type.Boolean({
			description:
				"A Chief of Staff: it gets the management tools, and its avatar wears a star. Only the server sets it.",
		}),
	),
	main: Opt(Type.Boolean({ description: "The account's main bot (its first), marked in the sidebar." })),
	preview: Opt(
		Type.String({
			description: "The bot's latest reply as one plain line, under its name in the sidebar.",
		}),
	),
	lastActivityAt: Opt(Time),
	createdAt: Time,
});

export type Bot = Static<typeof BotSchema>;

export const GroupSchema = Type.Object({
	id: Id,
	name: Type.String({ minLength: 1 }),
	memberIds: Type.Array(Id, { minItems: 2, maxItems: 10 }),
	leadId: Id,
	turnBudget: Type.Number(),
	autoAnswer: Opt(
		Type.Boolean({
			description:
				"A message that names no member goes to the one whose purpose fits it best (a model picks), not to the lead.",
		}),
	),
	pinned: Type.Boolean(),
	unread: Type.Number(),
	unreadRev: UnreadRev,
	needsYou: Type.Boolean(),
	createdAt: Time,
	preview: Opt(Type.String({ description: "The latest message's text, for the sidebar row." })),
});

export type Group = Static<typeof GroupSchema>;

export const SectionSchema = Type.Object(
	{ id: Id, name: Type.String(), itemIds: Type.Array(Id) },
	{ description: "A named sidebar section holding bots and groups in order." },
);

export type Section = Static<typeof SectionSchema>;

export const InstructionsVersionSchema = Type.Object({
	version: Type.Number(),
	text: Type.String(),
	createdAt: Time,
	author: Type.Union(
		[Type.Object({ kind: Type.Literal("user") }), Type.Object({ kind: Type.Literal("bot"), botId: Id })],
		{ description: '"You", or the bot that made the change ("Updated by <bot>").' },
	),
});

export type InstructionsVersion = Static<typeof InstructionsVersionSchema>;

export const TemplateSchema = Type.Object({
	id: Id,
	name: Type.String(),
	area: Type.String(),
	description: Type.String(),
	instructions: Type.String(),
	avatar: AvatarSchema,
	connectors: Type.Array(Id),
	routines: Type.Array(Type.Object({ name: Type.String(), prompt: Type.String() })),
	starters: Opt(
		Type.Array(Type.String(), {
			description: "Example first tasks for bots made from it (see Bot.starters).",
		}),
	),
	manager: Opt(Type.Boolean({ description: "Bots made from it are a Chief of Staff (see Bot.manager)." })),
});

export type Template = Static<typeof TemplateSchema>;

export const NoteLetGoSchema = Type.Object(
	{
		at: Time,
		reason: Lit(["forgotten", "merged", "contradicted", "duplicate", "ended"] as const),
	},
	{ description: "A note the bot no longer sees, kept 30 days so the owner can bring it back, and why it was let go." },
);

export type NoteLetGo = Static<typeof NoteLetGoSchema>;

export const NoteSchema = Type.Object({
	name: Id,
	description: Type.String(),
	type: Lit(["fact", "preference", "decision", "reference"] as const),
	body: Type.String(),
	updatedAt: Time,
	version: Opt(Type.Number({ description: "Changes whenever the note is written again." })),
	shared: Type.Boolean(),
	outside: Type.Boolean({ description: "Written by a run that outside text started or entered." }),
	pending: Opt(
		Type.Boolean({
			description: "Written after outside text: the bot does not see it until the owner keeps it.",
		}),
	),
	searchOnly: Opt(
		Type.Boolean({
			description: "Past the index the bot always sees (its newest notes): the bot finds it only by search.",
		}),
	),
	endsOn: Opt(Type.String({ description: "Its last day (YYYY-MM-DD): after it the bot no longer sees it." })),
	letGo: Opt(
		Type.With(NoteLetGoSchema, { description: "Let go: the bot no longer sees it; the owner can bring it back." }),
	),
	quote: Opt(Type.String({ description: "The owner's own words the note rests on, as they wrote them." })),
	site: Opt(
		Type.String({
			description: "The site it is about (a host): the bot gets it back when it opens that site.",
		}),
	),
});

export type Note = Static<typeof NoteSchema>;

export const PinnedMessageSchema = Type.Object(
	{
		entryId: Id,
		text: Type.String({ maxLength: 300, description: "Its text as one line, cut short." }),
		mine: Type.Boolean({ description: "The owner's own message, not the bot's." }),
		from: Opt(Type.String({ maxLength: 300, description: "Who wrote it, when neither the owner nor the bot did." })),
		at: Time,
		pinnedAt: Time,
	},
	{ description: "A message the owner pinned in a bot's chat, with its first words, to find it again." },
);

export type PinnedMessage = Static<typeof PinnedMessageSchema>;

/** The most messages pinned in one chat. */
export const PINS_MAX = 20;

export const unreadAfter = (unread: number, seen?: number): number =>
	seen === undefined ? 0 : Math.max(0, unread - seen);

export const OpenWorkItemSchema = Type.Object({ id: Id, text: Type.String(), done: Type.Boolean(), createdAt: Time });

export type OpenWorkItem = Static<typeof OpenWorkItemSchema>;
