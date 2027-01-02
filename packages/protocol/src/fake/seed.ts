import type {
	SignIn,
	Account,
	ApiKey,
	ApiTask,
	Approval,
	ApprovalSettings,
	Billing,
	Bot,
	CatalogEntry,
	CatchUp,
	Channels,
	ComputerState,
	ConversationView,
	Entry,
	FileRef,
	Group,
	HomeRouting,
	InboxItem,
	InstructionsVersion,
	ModelOption,
	Note,
	NotificationChoices,
	Onboarding,
	OpenWorkItem,
	Page,
	Passkey,
	PreparationSettings,
	PreparedWork,
	ProviderConnection,
	Routine,
	Run,
	Section,
	SignInMethod,
	SignedInDevice,
	Skill,
	Tailscale,
	Task,
	Template,
	UsageRow,
	VaultItem,
} from "../entities.ts";
import { bot, days, hours, message, minutes } from "./seed-helpers.ts";
import { seedSettings } from "./seed-settings.ts";
import { FAKE_EPOCH } from "./stream.ts";

export interface FakeSeed {
	account: Account;
	signIn: { methods: SignInMethod[]; passkeys: Passkey[] };
	devices: SignedInDevice[];
	apiKeys: ApiKey[];
	apiTasks: ApiTask[];
	providers: ProviderConnection[];
	models: ModelOption[];
	bots: Bot[];
	groups: Group[];
	sections: Section[];
	pins?: string[];
	threads: Record<string, ConversationView>;
	olderEntries?: Record<string, Entry[]>;
	messagesSearched?: ("part" | "none" | "all" | "cut")[];
	replies: Record<string, string>;
	instructionVersions: Record<string, InstructionsVersion[]>;
	managed: Record<string, string[]>;
	notes: Record<string, Note[]>;
	history?: Record<string, { role: "user" | "assistant"; text: string; at: number }[]>;
	sharedMemory: { notes: Note[]; summary: string };
	openWork: Record<string, OpenWorkItem[]>;
	files: FileRef[];
	approvals: Approval[];
	approvalSettings: ApprovalSettings;
	preparation: PreparationSettings;
	prepared: PreparedWork[];
	routines: Routine[];
	runs: Run[];
	usage: UsageRow[];
	catalog: CatalogEntry[];
	skills: Skill[];
	templates: Template[];
	pages: Page[];
	inbox: InboxItem[];
	tasks: Task[];
	catchUp: CatchUp | null;
	onboarding: Onboarding;
	computer: ComputerState;
	setupScript: string;
	signIns: Record<string, SignIn[]>;
	vault: VaultItem[];
	homeRouting: HomeRouting;
	notificationChoices: NotificationChoices;
	tailscale: Tailscale;
	channels: Channels;
	billing: Billing;
}

export function defaultSeed(): FakeSeed {
	const inboxApproval: Approval = {
		id: "appr-dana",
		botId: "inbox",
		digest: "sha256:6f1c0a1d3e",
		action: { tool: "send_email", title: "Send the reply to Dana Park", target: "dana@example.com" },
		expiresAt: FAKE_EPOCH + 24 * 3_600_000,
		state: "pending",
	};
	const bots: Bot[] = [
		bot({
			id: "reviewer",
			name: "Reviewer",
			purpose: "Reviews pull requests and flags risky changes",
			instructions:
				"Review every new pull request in knightcode/app. Comment on bugs, missing tests and risky migrations. Approve only small, safe changes.",
			avatar: { shape: "hex", color: "blue" },
			appIds: ["github", "linear"],
			main: true,
			pinned: true,
			unread: 2,
			status: "working",
			lastActivityAt: minutes(3),
		}),
		bot({
			id: "inbox",
			name: "Inbox",
			purpose: "Triages email and drafts replies for approval",
			instructions:
				"Read new mail every morning. Archive newsletters, label invoices, and draft replies to customers. Never send without approval.",
			avatar: { shape: "cloud", color: "orange" },
			appIds: ["gmail", "google-calendar"],
			needsYou: true,
			unread: 1,
			approvals: "ask",
			lastActivityAt: minutes(8),
		}),
		bot({
			id: "social",
			name: "Social",
			purpose: "Plans, writes and schedules social posts",
			instructions:
				"Keep a two-week posting calendar. Draft posts in our voice and schedule them through Buffer after I approve the week.",
			avatar: { shape: "flower", color: "magenta" },
			appIds: ["buffer", "notion"],
			status: "sleeping",
			lastActivityAt: hours(5),
		}),
		bot({
			id: "chief",
			name: "Chief of Staff",
			purpose: "Coordinates your other bots and writes the daily briefing",
			instructions:
				"Each weekday at 8am, tell me what every bot did, what waits on me and what is still open. Hand work to the right bot.",
			avatar: { shape: "shield", color: "green" },
			appIds: ["slack", "notion"],
			preparation: true,
			lastActivityAt: hours(1),
		}),
		bot({
			id: "researcher",
			name: "Researcher",
			purpose: "Researches competitors and gathers sources for the team",
			instructions: "Research questions using primary sources. Share concise findings and link every source.",
			avatar: { shape: "gem", color: "violet" },
			lastActivityAt: minutes(40),
		}),
		bot({
			id: "designer",
			name: "Designer",
			purpose: "Reviews interfaces and prepares launch visuals",
			instructions: "Review interfaces for clarity, accessibility and visual consistency. Prepare launch assets.",
			avatar: { shape: "star", color: "yellow" },
			lastActivityAt: minutes(35),
		}),
		bot({
			id: "analyst",
			name: "Analyst",
			purpose: "Tracks product metrics and reports changes to the team",
			instructions: "Track activation, retention and launch metrics. Explain changes with evidence and clear numbers.",
			avatar: { shape: "pebble", color: "cyan" },
			lastActivityAt: minutes(25),
		}),
	];
	const reviewerThread: Entry[] = [
		message("r1", "user", "Review PR 11 when it lands, and keep an eye on the migration.", hours(3)),
		message(
			"r2",
			"assistant",
			"PR 11 is in. Two things need a look before it merges:\n\n| File | Issue |\n| --- | --- |\n| `db/0007_accounts.sql` | Drops a column that `billing.ts` still reads |\n| `api/sessions.ts` | No test for the expired-session path |\n\nI left both as review comments.",
			hours(2.9),
		),
		{
			kind: "bot-message",
			id: "r3",
			direction: "from",
			peerBotId: "chief",
			intent: "request",
			text: "Can you summarise today's open PRs for the briefing?",
			createdAt: hours(1),
		},
		{
			kind: "bot-message",
			id: "r4",
			direction: "to",
			peerBotId: "chief",
			intent: "result",
			text: "Three open PRs: PR 11 needs two fixes before it merges, PR 12 is approved, PR 13 is blocked on CI.",
			createdAt: minutes(58),
		},
	];
	const inboxThread: Entry[] = [
		message(
			"i0",
			"user",
			"Subject: Renewal\n\nHi, your plan renews on Friday. Could you confirm the same plan for another year?\n\nDana",
			minutes(32),
			{ from: "Email from dana@example.com" },
		),
		message("i0a", "assistant", "Dana asks whether you keep the same plan; it renews on Friday.", minutes(31)),
		message("i1", "user", "Draft a reply to Dana about the renewal, keep it short.", minutes(20)),
		message(
			"i2",
			"assistant",
			"Here is a draft. I'll send it once you allow it.\n\n> Hi Dana, thanks for the reminder. We'll renew on the same plan this month.",
			minutes(9),
		),
		{ kind: "card", id: "i3", createdAt: minutes(8), card: { type: "approval", approval: inboxApproval } },
		{
			kind: "card",
			id: "i4",
			createdAt: minutes(7),
			card: {
				type: "question",
				question: "Which label should invoices get?",
				choices: ["Finance", "Receipts", "Leave unlabeled"],
				allowOther: true,
			},
		},
		{
			kind: "card",
			id: "i5",
			createdAt: minutes(6),
			card: {
				type: "question",
				question: "Which day suits the dentist?",
				choices: ["Tuesday", "Thursday"],
				allowOther: true,
				more: [{ question: "Morning or afternoon?", choices: ["Morning", "Afternoon"] }],
			},
		},
	];
	const socialThread: Entry[] = [
		message(
			"s1",
			"assistant",
			"LinkedIn signed me out. Can you sign in on my screen so I can schedule Thursday's post?",
			hours(5),
		),
		{
			kind: "card",
			id: "s2",
			createdAt: hours(5),
			card: { type: "takeover", reason: "Sign in to LinkedIn", state: "requested" },
		},
	];
	const chiefThread: Entry[] = [
		message(
			"c1",
			"assistant",
			"Morning briefing is ready: Reviewer cleared two PRs, Inbox has one reply waiting for you, Social needs a sign-in.",
			hours(1.2),
		),
		{
			kind: "bot-message",
			id: "c2",
			direction: "to",
			peerBotId: "reviewer",
			intent: "request",
			text: "Can you summarise today's open PRs for the briefing?",
			createdAt: hours(1),
		},
		{
			kind: "bot-message",
			id: "c2b",
			direction: "from",
			peerBotId: "reviewer",
			intent: "result",
			text: "Three open PRs: PR 11 needs two fixes before it merges, PR 12 is approved, PR 13 is blocked on CI.",
			createdAt: minutes(58),
		},
		{
			kind: "card",
			id: "c3",
			createdAt: minutes(50),
			card: {
				type: "nudge",
				matterId: "prep-invoices",
				title: "Chase three overdue invoices",
				summary: "Three invoices are 14 days overdue. I drafted a polite reminder to each client. Want to see them?",
				state: "offered",
			},
		},
	];
	const groupThread: Entry[] = [
		message("g1", "user", "@everyone launch is Thursday. What's left?", hours(2)),
		message("g2", "assistant", "Two PRs still open; both should merge tomorrow.", hours(1.9), { botId: "reviewer" }),
		{ kind: "turn", id: "g3", botId: "social", outcome: "pass", createdAt: hours(1.9) },
		message(
			"g4",
			"assistant",
			"I'll put the launch checklist on the Roadmap page and remind everyone Wednesday.",
			hours(1.8),
			{ botId: "chief" },
		),
	];
	const view = (entries: Entry[]): ConversationView => ({ entries, running: false, hasEarlier: false });
	const note = (
		name: string,
		description: string,
		body: string,
		ageDays: number,
		type: Note["type"] = "fact",
	): Note => ({
		name,
		description,
		type,
		body,
		updatedAt: days(ageDays),
		shared: false,
		outside: false,
	});
	const inboxItem = (
		id: string,
		kind: InboxItem["kind"],
		botId: string,
		title: string,
		at: number,
		extra: Partial<InboxItem> = {},
	): InboxItem => ({
		id,
		kind,
		botId,
		title,
		createdAt: at,
		pinned: false,
		done: false,
		read: false,
		...extra,
	});
	const inbox: InboxItem[] = [
		inboxItem("in-approval", "approval", "inbox", "Send the reply to Dana Park", minutes(8), {
			entryId: "i3",
			approvalId: inboxApproval.id,
		}),
		inboxItem("in-question", "question", "inbox", "Which label should invoices get?", minutes(7), { entryId: "i4" }),
		inboxItem("in-takeover", "takeover", "social", "Sign in to LinkedIn", hours(5), { entryId: "s2" }),
		inboxItem("in-review", "review", "reviewer", "PR 11 review is ready", hours(2.9), { entryId: "r2", read: true }),
		inboxItem("in-failure", "failure", "social", "Thursday's post failed to schedule", hours(4), {
			detail: "Buffer returned 401",
		}),
		inboxItem("in-task", "task", "chief", "Confirm the launch date with design", hours(6)),
		inboxItem("in-nudge", "nudge", "chief", "Chase three overdue invoices", minutes(50), { entryId: "c3" }),
	];
	const schedule = (cron: string) => ({ kind: "schedule" as const, cron, timeZone: "Asia/Kolkata" });
	const grant = (actions: string[], targets: string[], perDay?: number) => ({
		actions,
		targets,
		limits: perDay === undefined ? {} : { perDay },
	});
	const routines: Routine[] = [
		{
			id: "rt-pr",
			color: "blue",
			botId: "reviewer",
			name: "Review new pull requests",
			prompt: "Review the pull request in the event. Comment on bugs and missing tests.",
			triggers: [{ kind: "github", repo: "knightcode/app", events: ["pr.opened", "pr.pushed"] }],
			grant: grant(["github.comment"], ["knightcode/app"], 20),
			active: true,
			lastRunAt: hours(2.9),
		},
		{
			id: "rt-ci",
			color: "orange",
			botId: "reviewer",
			name: "Nightly CI digest",
			prompt: "Summarise last night's CI failures and who owns each.",
			triggers: [schedule("0 7 * * 1-5")],
			grant: grant([], []),
			active: true,
			nextRunAt: FAKE_EPOCH + 15 * 3_600_000,
		},
		{
			id: "rt-mail",
			color: "violet",
			botId: "inbox",
			name: "Answer new mail",
			prompt: "Triage the email in the event and draft a reply if it needs one.",
			triggers: [{ kind: "email", from: "*@example.com" }],
			grant: grant(["gmail.draft"], ["raghav@example.com"]),
			active: true,
		},
		{
			id: "rt-gmail",
			color: "green",
			botId: "inbox",
			name: "Label invoices",
			prompt: "Label invoices in the new Gmail message.",
			triggers: [{ kind: "composio", appId: "gmail", event: "new_message" }],
			grant: grant(["gmail.label"], ["raghav@example.com"]),
			active: false,
		},
		{
			id: "rt-pricing",
			color: "pink",
			botId: "inbox",
			name: "Watch the pricing page",
			prompt: "Tell me what changed on the competitor's pricing page.",
			triggers: [
				{
					kind: "watch",
					target: "command",
					source: "curl -s https://example.com/pricing",
					everyMinutes: 60,
					postNoChanges: false,
				},
			],
			grant: grant([], []),
			active: true,
		},
		{
			id: "rt-keyword",
			color: "teal",
			botId: "social",
			name: "Draft a post on #launch",
			prompt: "Draft a post about the Slack message in the event.",
			triggers: [{ kind: "slack", channel: "#launch", match: "keyword", keyword: "ship it" }],
			grant: grant(["buffer.draft"], ["@knightcode"]),
			active: true,
		},
		{
			id: "rt-incident",
			color: "yellow",
			botId: "chief",
			name: "Incident summary",
			prompt: "Summarise the incident in the webhook payload and tell the right bot.",
			triggers: [{ kind: "webhook", id: "wh-incident" }],
			grant: grant(["slack.post"], ["#incidents"], 10),
			active: true,
		},
		{
			id: "rt-briefing",
			color: "red",
			botId: "chief",
			name: "Daily briefing",
			prompt: "Write the daily briefing: what every bot did, what waits on me, what is open.",
			triggers: [schedule("0 8 * * 1-5")],
			grant: grant(["slack.post"], ["@raghav"]),
			active: true,
			lastRunAt: hours(8),
			nextRunAt: FAKE_EPOCH + 16 * 3_600_000,
		},
	];
	const run = (
		id: string,
		botId: string,
		title: string,
		status: Run["status"],
		startedAt: number,
		extra: Partial<Run> = {},
	): Run => ({
		id,
		botId,
		title,
		startedBy: "routine",
		status,
		startedAt,
		...extra,
	});
	return {
		...seedSettings(),
		bots,
		threads: {
			"bot:reviewer": view(reviewerThread),
			"bot:inbox": view(inboxThread),
			"bot:social": view(socialThread),
			"bot:chief": view(chiefThread),
			"bot:researcher": view([
				message(
					"research-1",
					"assistant",
					"The competitor review is ready. I'll share the findings in All Hands.",
					minutes(40),
				),
			]),
			"bot:designer": view([
				message(
					"design-1",
					"assistant",
					"Launch visuals are ready for review, including the mobile layouts.",
					minutes(35),
				),
			]),
			"bot:analyst": view([
				message(
					"analysis-1",
					"assistant",
					"The launch dashboard is ready with activation and retention baselines.",
					minutes(25),
				),
			]),
			"group:launch": view(groupThread),
			"group:operations": view([
				message("ops-1", "user", "@everyone what's on the operations checklist today?", hours(1)),
				message("ops-2", "assistant", "Two pull requests need a final review before release.", minutes(58), {
					botId: "reviewer",
				}),
				message("ops-3", "assistant", "Customer replies are drafted and waiting for approval.", minutes(56), {
					botId: "inbox",
				}),
				message("ops-4", "assistant", "The launch posts are drafted. I'll schedule them after approval.", minutes(54), {
					botId: "social",
				}),
				message(
					"ops-5",
					"assistant",
					"I'll track the remaining approvals and post a summary this afternoon.",
					minutes(52),
					{ botId: "chief" },
				),
			]),
			"group:all-hands": view([
				message("all-1", "user", "@everyone share a quick update for Thursday's launch.", minutes(45)),
				message(
					"all-2",
					"assistant",
					"The release checklist is up to date. Let's flag anything blocked here.",
					minutes(44),
					{ botId: "chief" },
				),
				message("all-3", "assistant", "The migration fix is reviewed; CI is green.", minutes(43), {
					botId: "reviewer",
				}),
				message("all-4", "assistant", "Launch-day customer replies are drafted.", minutes(42), { botId: "inbox" }),
				message("all-5", "assistant", "The announcement copy is ready for approval.", minutes(41), { botId: "social" }),
				message("all-6", "assistant", "The competitor review is complete. No pricing changes this week.", minutes(40), {
					botId: "researcher",
				}),
				message("all-7", "assistant", "Desktop and mobile launch visuals are ready for review.", minutes(35), {
					botId: "designer",
				}),
				message("all-8", "assistant", "The metrics dashboard is ready to track launch-day activation.", minutes(25), {
					botId: "analyst",
				}),
			]),
		},
		replies: {
			reviewer:
				"On it. I'll pull the branch, run the tests, and leave comments on anything risky. I'll post a summary here when the review is done, with the files that need a second look and the tests I added.",
			inbox: "Got it\n---\nI'll draft them and wait for your yes before anything goes out",
		},
		instructionVersions: Object.fromEntries(
			bots.map((bot) => [
				bot.id,
				[{ version: 1, text: bot.instructions, createdAt: bot.createdAt, author: { kind: "user" } }],
			]),
		),
		notes: {
			reviewer: [
				note(
					"migrations",
					"migrations need a rollback plan",
					"Raghav wants every migration PR to include a rollback plan.",
					47,
					"preference",
				),
				note("ci-owner", "who owns flaky CI", "Priya owns the flaky e2e job.", 3),
			],
			inbox: [note("dana", "Dana Park is the renewal contact", "Dana Park handles renewals at Acme.", 9)],
			social: [note("voice", "brand voice", "Short sentences, no hashtags, one link per post.", 20, "preference")],
			chief: [
				note(
					"briefing-time",
					"briefing at 8am IST",
					"Send the briefing at 8am India time on weekdays.",
					1,
					"preference",
				),
			],
		},
		sharedMemory: {
			notes: [{ ...note("name", "the user's name", "The user is Raghav.", 12), shared: true }],
			summary: "Raghav runs KnightCode. He prefers short, direct writing and wants approvals before anything is sent.",
		},
		openWork: {
			reviewer: [{ id: "ow-1", text: "Re-review PR 11 after the migration fix", done: false, createdAt: hours(2.8) }],
			inbox: [],
			social: [{ id: "ow-2", text: "Schedule Thursday's launch post", done: false, createdAt: hours(5) }],
			chief: [],
		},
		approvals: [inboxApproval],
		routines,
		runs: [
			run("run-1", "reviewer", "Review new pull requests", "succeeded", hours(2.95), {
				routineId: "rt-pr",
				endedAt: hours(2.9),
				summary: "Two comments on PR 11",
				costUsd: 0.04,
			}),
			run("run-2", "chief", "Daily briefing", "succeeded", hours(8), {
				routineId: "rt-briefing",
				endedAt: hours(7.95),
				costUsd: 0.003,
			}),
			run("run-3", "social", "Draft a post on #launch", "failed", hours(4), {
				routineId: "rt-keyword",
				endedAt: hours(4),
				summary: "Buffer returned 401",
			}),
			run("run-4", "inbox", "Draft a reply to Dana", "running", minutes(9), { startedBy: "user" }),
			run("run-7", "reviewer", "Nightly CI digest", "queued", minutes(1), { routineId: "rt-ci" }),
			run("run-5", "reviewer", "Nightly CI digest", "succeeded", days(1), {
				routineId: "rt-ci",
				endedAt: days(1),
				late: true,
			}),
			run("run-6", "chief", "Daily briefing", "stopped", days(1), {
				routineId: "rt-briefing",
				endedAt: days(1) + 4 * 60_000,
				summary: "Stopped from Telegram.",
			}),
		],
		pages: [
			{
				id: "weekly",
				title: "Weekly report",
				ownerBotId: "chief",
				pinned: true,
				updatedAt: hours(1),
				version: 4,
				blocks: [
					{
						type: "text",
						id: "w1",
						text: "## This week\nReviewer cleared **9** pull requests. Inbox answered 31 emails.",
					},
					{
						type: "chart",
						id: "w2",
						spec: {
							kind: "bar",
							title: "Pull requests reviewed",
							labels: ["Mon", "Tue", "Wed", "Thu", "Fri"],
							series: [{ name: "Reviewed", values: [2, 1, 3, 2, 1] }],
						},
					},
					{
						type: "table",
						id: "w3",
						columns: ["Bot", "Runs", "Failures"],
						rows: [
							["Reviewer", 14, 0],
							["Inbox", 9, 0],
							["Social", 3, 1],
						],
					},
					{
						type: "widget",
						id: "w4",
						title: "Open PRs",
						source: { kind: "connector", ref: "github.list_pull_requests" },
						view: "number",
						data: 3,
						refreshedAt: minutes(5),
					},
					{
						type: "button",
						id: "w5",
						label: "Post to #team",
						action: { kind: "connector", appId: "slack", tool: "post_message", args: { channel: "#team" } },
					},
				],
			},
			{
				id: "roadmap",
				title: "Roadmap",
				ownerBotId: "reviewer",
				pinned: false,
				updatedAt: days(1),
				version: 2,
				blocks: [
					{ type: "text", id: "m1", text: "Launch checklist for Thursday." },
					{
						type: "table",
						id: "m2",
						columns: ["Item", "Owner", "Status"],
						rows: [
							["Merge PR 11", "Reviewer", "Open"],
							["Launch post", "Social", "Draft"],
						],
					},
				],
			},
		],
		inbox,
		catchUp: {
			since: hours(5),
			summary:
				"Reviewer finished two reviews, Inbox has a reply waiting for your approval, and Social's scheduled post failed.",
			finished: [inbox[3]!],
			waiting: [inbox[0]!, inbox[1]!],
			failed: [inbox[4]!],
		},
		notificationChoices: {
			needsYou: true,
			replies: true,
			routines: true,
			prepared: true,
			problems: true,
			previews: false,
		},
	};
}

export function seedFrom(fields: Partial<FakeSeed>): FakeSeed {
	const defaults = defaultSeed();
	return {
		...defaults,
		...fields,
		...(fields.account ? { account: { ...defaults.account, ...fields.account } } : {}),
		...(fields.bots ? { bots: fields.bots.map((one) => bot(one)) } : {}),
	};
}
