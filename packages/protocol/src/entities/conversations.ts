import { ApprovalSchema } from "./approvals.ts";
import { SkillDraftSchema } from "./connectors.ts";
import type { Trigger } from "./routines.ts";
import { FileRefSchema, Id, Lit, Opt, Time } from "./shared.ts";
import { type Static, Type } from "typebox";

export const ReactionSchema = Type.Object({ emoji: Type.String(), count: Type.Number(), mine: Type.Boolean() });

export const CardSchema = Type.Union([
	Type.Object({
		type: Type.Literal("question"),
		question: Type.String(),
		choices: Type.Array(Type.String()),
		allowOther: Type.Boolean(),
		content: Opt(
			Type.String({
				description: "What the decision is about (a draft, a list, a diff), in Markdown, shown above the choices.",
			}),
		),
		more: Opt(Type.Array(Type.Object({ question: Type.String(), choices: Type.Array(Type.String()) }))),
		answer: Opt(Type.String()),
	}),
	Type.Object({ type: Type.Literal("approval"), approval: ApprovalSchema }),
	Type.Object({
		type: Type.Literal("takeover"),
		reason: Type.String(),
		state: Lit(["requested", "active", "released", "skipped"] as const, {
			description: "`released`: the owner is done with the screen; `skipped`: they declined.",
		}),
		site: Opt(
			Type.String({
				description: "The site the bot's page was on when it asked (one ask per site in a task).",
			}),
		),
		check: Opt(
			Type.Boolean({
				description: "The page showed a security check; the card hands the screen back by itself once it is gone.",
			}),
		),
		cleared: Opt(Type.Boolean({ description: "Released because the check cleared, not by the owner." })),
	}),
	Type.Object({
		type: Type.Literal("nudge", {
			description:
				"Work the bot prepared on its own, worth the owner's attention now; the full result is behind its link.",
		}),
		matterId: Id,
		title: Type.String(),
		summary: Type.String(),
		state: Lit(["offered", "resolved", "dismissed"] as const),
	}),
	Type.Object({
		type: Type.Literal("helper"),
		title: Type.String(),
		state: Lit(["running", "completed", "failed"] as const),
		result: Opt(Type.String()),
	}),
	Type.Object({
		type: Type.Literal("skill-draft"),
		draft: SkillDraftSchema,
		state: Lit(["draft", "saved", "discarded"] as const),
		outside: Opt(
			Type.Boolean({
				description: "The bot wrote it while outside text was in its run: the owner reads the steps before it is kept.",
			}),
		),
		proposed: Opt(
			Type.Object(
				{ why: Type.String(), updates: Opt(Id), updatesName: Opt(Type.String()) },
				{
					description:
						"Proposed from the bot's recent work (its \"Suggest skills\" setting): why, and the bot's own skill it improves (saving then changes that skill rather than adding one).",
				},
			),
		),
	}),
	Type.Object(
		{ type: Type.Literal("routine"), routineId: Id, botId: Id, name: Type.String() },
		{ description: "A routine the bot scheduled: the chat shows its live state with Edit, Pause or Resume, and Undo." },
	),
	Type.Object({
		type: Type.Literal("settings-change"),
		field: Type.String(),
		before: Type.String(),
		after: Type.String(),
		undone: Type.Boolean(),
		change: Type.Optional(Type.Integer()),
	}),
	Type.Object({
		type: Type.Literal("secret-request"),
		name: Type.String(),
		origin: Type.String(),
		kind: Lit(["api", "login", "env", "code"] as const, {
			description: "`login`: a sign-in form (username and password); `code`: a one-time code the site sent the owner.",
		}),
		state: Lit(["open", "saved", "once", "dismissed", "chosen", "myself"] as const, {
			description:
				"`once`: kept for the task it was asked for, then deleted; `chosen`: the owner picked a login already saved; `myself`: the owner signs in on the bot's screen by hand.",
		}),
		saved: Opt(
			Type.Array(Type.Object({ id: Id, name: Type.String() }), {
				description: "Logins already saved for the site (names only), which the owner may pick instead of typing one.",
			}),
		),
		chose: Opt(Type.String({ description: "The saved login the owner picked." })),
	}),
	Type.Object({ type: Type.Literal("run-setup"), skill: Type.String() }),
	Type.Object(
		{
			type: Type.Literal("connect-app"),
			appId: Id,
			name: Type.String(),
			description: Type.String(),
			verified: Opt(Type.Boolean()),
			footnote: Opt(Type.String()),
		},
		{ description: "An offer to connect an app, with a one-line promise under it." },
	),
	Type.Object(
		{
			type: Type.Literal("app-panel"),
			appId: Id,
			title: Type.String(),
			tool: Type.String(),
			resource: Type.String(),
			input: Opt(Type.String()),
			result: Opt(Type.String()),
		},
		{
			description:
				"An interactive panel from an MCP server (MCP Apps), drawn under the tool call that made it and served from the sandbox origin; its address comes from `getPanelUrl`. `input` and `result` are the call's arguments and `CallToolResult` as JSON text, sent to the panel; left out when too large.",
		},
	),
	Type.Object(
		{
			type: Type.Literal("page"),
			pageId: Id,
			title: Type.String(),
			icon: Opt(Type.String()),
			version: Type.Number(),
		},
		{ description: "A page the bot made or changed: a live preview that opens the page." },
	),
]);

export type Card = Static<typeof CardSchema>;

/** What started a routine's run: its schedule, a reminder's time, an event of one kind, or the owner's Test run. */
export const ROUTINE_RUN_SOURCES = [
	"schedule",
	"reminder",
	"email",
	"webhook",
	"slack",
	"github",
	"app",
	"test",
] as const;

export type RoutineRunSource = (typeof ROUTINE_RUN_SOURCES)[number];

export const EntrySchema = Type.Union(
	[
		Type.Object({
			kind: Type.Literal("message"),
			id: Id,
			role: Lit(["user", "assistant"] as const),
			from: Opt(
				Type.String({
					description:
						'Who wrote a `user` message when it was not the owner, ready to show: "Email from ada@example.com", "Someone on Slack". Its text is outside text, never the owner\'s words.',
				}),
			),
			botId: Opt(Type.With(Id, { description: "The speaking bot, in group chats." })),
			sentAs: Opt(
				Type.String({
					description: "The request id the owner's message was sent with, so the app that sent it knows it arrived.",
				}),
			),
			text: Type.String(),
			createdAt: Time,
			streaming: Opt(Type.Boolean()),
			attachments: Opt(Type.Array(FileRefSchema)),
			replyTo: Opt(Id),
			replyText: Opt(
				Type.String({
					description: "The beginning of the message it answers, which may be older than the messages given here.",
				}),
			),
			quote: Opt(Type.String()),
			reactions: Opt(Type.Array(ReactionSchema)),
			tools: Opt(
				Type.Array(Type.String(), {
					description: 'Present only when the bot\'s "Show tools used" setting is on.',
				}),
			),
			requestId: Opt(
				Type.String({
					description:
						'The model provider\'s id for the response that wrote this reply ("Copy request ID"), when it gave one.',
				}),
			),
			routineId: Opt(
				Type.With(Id, {
					description:
						"Written in this routine's conversation (or the bot's answer there): it shows there, not in the chat.",
				}),
			),
		}),
		Type.Object({ kind: Type.Literal("card"), id: Id, botId: Opt(Id), createdAt: Time, card: CardSchema }),
		Type.Object(
			{
				kind: Type.Literal("bot-message"),
				id: Id,
				direction: Lit(["to", "from"] as const),
				peerBotId: Id,
				intent: Lit(["request", "question", "status", "result"] as const),
				text: Type.String(),
				createdAt: Time,
			},
			{ description: '"Messaged <bot>" or "Message from <bot>"; opening it shows the exchange read-only.' },
		),
		Type.Object(
			{
				kind: Type.Literal("turn"),
				id: Id,
				botId: Id,
				outcome: Lit(["pass", "timeout"] as const),
				createdAt: Time,
			},
			{ description: "A group turn a bot passed on." },
		),
		Type.Object({
			kind: Type.Literal("event"),
			id: Id,
			text: Type.String(),
			createdAt: Time,
			retry: Opt(
				Type.Boolean({
					description:
						"The run this note ends failed, and the owner may try it again: offered while the note is the chat's latest.",
				}),
			),
			unread: Opt(
				Type.Array(Type.String(), {
					description:
						"The request ids of the owner's messages that a Stop dropped before the bot read them, so the app that sent them can put them back in the box.",
				}),
			),
		}),
		Type.Object(
			{
				kind: Type.Literal("routine-run"),
				id: Id,
				createdAt: Time,
				routineId: Opt(
					Type.With(Id, {
						description: "Absent in a view saved before runs carried their routine; such a run links to no routine.",
					}),
				),
				name: Type.String(),
				source: Lit(ROUTINE_RUN_SOURCES),
				appId: Opt(Type.String({ description: "The app whose event started it (its logo), for an app event." })),
				title: Type.String({
					description: 'What started it, in a few words: "Received an email from ada@example.com".',
				}),
				label: Opt(
					Type.String({
						description: 'What the run does, in the bot\'s own few words ("Reviewing PR #13"): its first status.',
					}),
				),
				prompt: Type.String({ description: "The routine's instruction as it ran." }),
				event: Opt(
					Type.String({
						description: "The event as it arrived (outside text): the email, the webhook's body, the post.",
					}),
				),
				status: Lit(["running", "done", "quiet", "failed", "stopped"] as const),
				joined: Opt(
					Type.Boolean({
						description: "Handed to the work under way: that turn's answer, in the chat, is its answer too.",
					}),
				),
				messages: Type.Array(
					Type.Object({
						id: Id,
						text: Type.String(),
						createdAt: Time,
						streaming: Opt(Type.Boolean()),
					}),
					{ description: "The bot's words during the run, in order." },
				),
			},
			{
				description:
					"A routine's run: what started it and the bot's words in it. Nobody typed it, so the chat shows one row (\"Inbox triage · Received an email from …\") that opens to the run, never a bubble of the owner's.",
			},
		),
	],
	{ description: "One visible row of a thread. Internal runs and tool lifecycle are not entries." },
);

export type Entry = Static<typeof EntrySchema>;
export type Reaction = Static<typeof ReactionSchema>;

export type RoutineRunEntry = Extract<Entry, { kind: "routine-run" }>;

export const ConversationViewSchema = Type.Object(
	{
		entries: Type.Array(EntrySchema),
		running: Type.Boolean(),
		activity: Opt(
			Type.String({
				description:
					'What the bot is doing right now, in a few words ("Searching the web for Rust"); absent when nothing specific.',
			}),
		),
		hasEarlier: Type.Boolean({
			description: "Entries before the first one here exist and are paged through the history route.",
		}),
		from: Opt(
			Type.With(Id, {
				description:
					"With `hasEarlier`: where the page of history before this one ends (the route's `before`). In a live view it is also the first entry of the unbroken stretch: the entries above it are cards of older days, with messages missing between them.",
			}),
		),
	},
	{ description: "The live state of one thread: what `view` frames carry and `ops` frames patch." },
);

export type ConversationView = Static<typeof ConversationViewSchema>;

export const SearchHitSchema = Type.Object({
	kind: Lit(["bot", "group", "message", "page", "skill"] as const),
	id: Id,
	botId: Opt(Id),
	groupId: Opt(Id),
	title: Type.String(),
	snippet: Opt(Type.String()),
	at: Opt(Type.With(Time, { description: "When a message was written." })),
	routineId: Opt(Type.With(Id, { description: "The routine's conversation the message is shown in." })),
});

export type SearchHit = Static<typeof SearchHitSchema>;

/** A reminder: only one-off schedule triggers, so the routine ends after its run. */
export const isReminder = (triggers: readonly Trigger[]): boolean =>
	triggers.length > 0 && triggers.every((t) => t.kind === "schedule" && !t.cron && t.at !== undefined);

export const hasReminded = ({
	triggers,
	lastRunAt = 0,
	endsAt = Infinity,
}: {
	triggers: readonly Trigger[];
	lastRunAt?: number;
	endsAt?: number;
}): boolean => {
	const times = triggers.flatMap((t) => (t.kind === "schedule" && t.at! < endsAt ? [t.at!] : []));
	return isReminder(triggers) && times.length > 0 && Math.max(...times) <= lastRunAt;
};

/** The GitHub events a routine can listen for: the API's event names, with the label the editor shows. */
export const GITHUB_EVENTS: readonly (readonly [string, string])[] = [
	["pr.opened", "PR opened"],
	["pr.pushed", "PR pushed"],
	["pr.merged", "PR merged"],
	["pr.closed", "PR closed"],
	["pr.review_requested", "Review requested"],
	["pr.approved", "Review approved"],
	["pr.changes_requested", "Changes requested"],
	["pr.reviewed", "Review commented"],
	["pr.comment", "PR comment"],
	["pr.inline_comment", "Inline review comment"],
	["pr.thread_resolved", "Review thread resolved"],
	["pr.thread_unresolved", "Review thread unresolved"],
	["issue.opened", "Issue opened"],
	["issue.assigned", "Issue assigned"],
	["issue.comment", "Issue comment"],
	["ci.passed", "CI passed"],
	["ci.failed", "CI failed"],
];
