import type { Models } from "@knightcode/ai";
import {
	type Approval,
	type ApprovalSettings,
	type ApprovalWhy,
	asStored,
	type Grant,
	type ModelRef,
} from "@heygofer/protocol";
import type { Database, Sql } from "@heygofer/ports";
import {
	type ActionIntent,
	type ActionRecord,
	type DeliveryResult,
	type ActionState,
	approvedSince,
	dispatch,
	getAction,
	giveUp,
	markApproved,
	recordAction,
	STOPPED_UNSENT,
	type WriteAdapter,
} from "../actions/actions.ts";
import type { GateResult } from "../actions/action-tools.ts";
import { ownerTexts, ownerWords } from "../bots/bots.ts";
import { ownerNow } from "../bots/current-time.ts";
import { readAccount } from "../account/account.ts";
import { NOTE_REVIEW_INSTRUCTIONS, noteReviewInput, quoteFound } from "./note-review.ts";
import type { NoteCheck } from "../memory/tools.ts";
import { type BotSettings, SettingsStore } from "../bots/settings.ts";
import { APPROVAL_TTL_MS } from "../inbox/inbox.ts";
import { cardsEnded } from "../channels/replies.ts";
import {
	type ConsumeResult,
	clientApproval,
	consumeApproval,
	createApproval,
	denyApproval,
	digestOf,
	getApproval,
	pendingApprovalFor,
} from "./approvals.ts";
import {
	actsOnOwnersComputer,
	COMPUTER_CHECK_INSTRUCTIONS,
	computerActionShown,
	decideComputerAction,
	ONLY_TELLS_REFUSAL,
} from "./computer-check.ts";
import { decideWhy, modelReviewer, modelRulesCheck, reviewerCall, ruleMatches, sendConfirmed } from "./policy.ts";
import { decideSite, modelSiteReview } from "./site-check.ts";
import { siteRuleRefusal } from "./site-rules.ts";
import type { Refused } from "../web/own-words.ts";
import { approvalSettings, LIST_RULES_MAX, updateApprovalSettings } from "./settings.ts";

export interface GateContext {
	database: Database;
	accountId: string;
	botId: string;
	outside(): Promise<boolean>;
	runGrant(): Promise<{ grant: Grant; since: number; tellOnly?: boolean; unsure?: boolean } | undefined>;
	reviewer?(): Promise<{ models: Models; model: ModelRef } | undefined>;
	adapterFor(tool: string): WriteAdapter | undefined;
	waiting(title: string, approval: Approval, actionId: string): Promise<void>;
	tell?(sql: Sql, ended: ActionRecord, unheard?: Unheard): Promise<boolean>;
	told?(): void;
	queueDelivery?(actionId: string, failures?: number, backOff?: boolean): Promise<void>;
	settled?(actionId: string): Promise<void>;
	callStopped?(): boolean;
	atReturn?(check: () => Promise<void>): void;
}

export async function policyVersion(
	settings: Pick<BotSettings, "approvals" | "computerAccess" | "disabledTools">,
	rules: ApprovalSettings,
): Promise<number> {
	const policy = JSON.stringify({
		approvals: settings.approvals,
		computerAccess: settings.computerAccess,
		disabledTools: [...(settings.disabledTools ?? [])].sort(),
		mode: rules.mode,
		allow: rules.allow,
		ask: rules.ask ?? [],
		block: rules.block,
		rules: rules.rules?.trim() ?? "",
	});
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(policy)));
	return new DataView(digest.buffer).getUint32(0) >>> 1;
}

export async function currentPolicyVersion(sql: Sql, accountId: string, botId: string): Promise<number> {
	return policyVersion(await new SettingsStore(sql, accountId, botId).read(), await approvalSettings(sql, accountId));
}

export type Unheard = "cut off" | "stopped";

export type AlwaysAsk = boolean | "app";

export async function gate(
	context: GateContext,
	given: ActionIntent,
	options: { alwaysAsk?: AlwaysAsk; reason?: string; read?: boolean; unmarked?: boolean } = {},
): Promise<GateResult> {
	const intent = asStored(given);
	const { database, accountId, botId } = context;
	const { rules, mode, bot, words, timeZone, version } = await database.account(accountId, async (sql) => {
		const settings = await new SettingsStore(sql, accountId, botId).read();
		const rules = await approvalSettings(sql, accountId);
		const mode = settings.approvals === "default" ? rules.mode : settings.approvals;
		return {
			rules,
			mode,
			version: await policyVersion(settings, rules),
			bot: { name: settings.name, ...(settings.purpose ? { purpose: settings.purpose } : {}) },
			words: mode === "auto" ? await ownerWords(sql, botId) : { earlier: [] },
			timeZone: mode === "auto" ? (await readAccount(sql, accountId)).timeZone : undefined,
		};
	});
	const run = await context.runGrant();
	const ownerRules = rules.rules?.trim() || undefined;
	const checked = !options.alwaysAsk;
	const reviewer = checked && (mode === "auto" || ownerRules) ? await context.reviewer?.() : undefined;
	const outsideRun = options.read ? false : await context.outside();
	const decided = await decideWhy({
		action: intent,
		mode,
		allow: rules.allow,
		...(rules.ask ? { ask: rules.ask } : {}),
		block: rules.block,
		botId,
		outside: outsideRun,
		...(mode === "auto" && sendConfirmed(words) ? { confirmed: true } : {}),
		...(run ? { grant: run.grant, used: await grantUse(context, intent.tool, run.since) } : {}),
		...(reviewer && mode === "auto"
			? {
					reviewer: modelReviewer(
						reviewer.models,
						rules.reviewer ?? reviewer.model,
						{
							...words,
							bot,
							...(ownerRules ? { rules: ownerRules } : {}),
							...(timeZone ? { now: ownerNow(new Date(), timeZone) } : {}),
						},
						rules.reviewerBackup ?? undefined,
					),
				}
			: {}),
		...(ownerRules && checked
			? {
					rules: reviewer
						? modelRulesCheck(
								reviewer.models,
								rules.reviewer ?? reviewer.model,
								ownerRules,
								rules.reviewerBackup ?? undefined,
							)
						: async () => {
								throw new Error("no reviewer model");
							},
				}
			: {}),
	});
	if (decided.decision === "refuse") return { decision: "refuse", reason: "a block rule covers this action." };
	const allowed = decided.decision === "run" && rules.allow.some((rule) => ruleMatches(rule, intent, botId));
	const mustShow = options.alwaysAsk === true || (options.alwaysAsk === "app" && !allowed) || run?.tellOnly === true;
	if (decided.decision === "ask" || mustShow) {
		const why: ApprovalWhy = intent.spend
			? { kind: "spend" }
			: run?.tellOnly
				? { kind: run.unsure ? "always" : "tell" }
				: decided.decision === "ask" && (!mustShow || decided.why.kind === "outside" || decided.why.kind === "list")
					? decided.why
					: options.alwaysAsk === "app"
						? { kind: "app", ...(options.reason ? { reason: options.reason } : {}) }
						: { kind: "always" };
		const approval = await database.account(accountId, async (sql) => {
			const waiting = await pendingApprovalFor(sql, botId, intent, version);
			if (waiting) return (await getApproval(sql, waiting))!;
			const record = await recordAction(sql, accountId, botId, intent);
			return createApproval(sql, {
				accountId,
				botId,
				actionId: record.id,
				action: intent,
				policyVersion: version,
				ttlMs: APPROVAL_TTL_MS,
				why,
			});
		});
		await context.waiting(intent.title, clientApproval(approval), approval.actionId);
		return { decision: "ask", approvalId: approval.id };
	}
	const allowedBy =
		outsideRun && run
			? "the routine's grant"
			: allowed
				? "your Always allow rule"
				: mode === "never"
					? "Never ask"
					: `Auto-Review, against your words${words.request ? `: "${words.request.replace(/\s+/g, " ").slice(0, 200)}"` : ""}`;
	const id = `act_${crypto.randomUUID()}`;
	await context.queueDelivery?.(id);
	await database.account(accountId, async (sql) => {
		await recordAction(sql, accountId, botId, intent, { id });
		await markApproved(sql, id, allowedBy);
	});
	const state = await deliverAction(context, id, { answersCall: true, read: options.read || options.unmarked });
	if (state !== "failed" && state !== "unknown") return { decision: "run", actionId: id, state };
	const error = (await database.account(accountId, (sql) => getAction(sql, id)))?.error;
	return { decision: "run", actionId: id, state, ...(error ? { error } : {}) };
}

export type Explained =
	| { outcome: "runs" | "refused"; because: string }
	| { outcome: "asks"; because: string }
	| { outcome: "decided then"; because: string };

export async function explainAction(
	context: Pick<GateContext, "database" | "accountId" | "botId" | "outside" | "runGrant">,
	given: ActionIntent,
	options: { alwaysAsk?: AlwaysAsk; read?: boolean } = {},
): Promise<Explained> {
	const intent = asStored(given);
	const { database, accountId, botId } = context;
	const { rules, mode } = await database.account(accountId, async (sql) => {
		const settings = await new SettingsStore(sql, accountId, botId).read();
		const rules = await approvalSettings(sql, accountId);
		return { rules, mode: settings.approvals === "default" ? rules.mode : settings.approvals };
	});
	const run = await context.runGrant();
	const ownerRules = rules.rules?.trim() || undefined;
	const checked = !options.alwaysAsk;
	let consulted: "review" | "rules" | undefined;
	const decided = await decideWhy({
		action: intent,
		mode,
		allow: rules.allow,
		...(rules.ask ? { ask: rules.ask } : {}),
		block: rules.block,
		botId,
		outside: options.read ? false : await context.outside(),
		...(run ? { grant: run.grant, used: await grantUse(context, intent.tool, run.since) } : {}),
		...(checked && mode === "auto"
			? {
					reviewer: async () => {
						consulted = "review";
						return { decision: "pass" as const };
					},
				}
			: {}),
		...(checked && ownerRules
			? {
					rules: async () => {
						consulted ??= "rules";
						return { decision: "pass" as const };
					},
				}
			: {}),
	});
	if (decided.decision === "refuse") return { outcome: "refused", because: "a Block rule covers it" };
	if (intent.spend) return { outcome: "asks", because: "a purchase always needs your passkey" };
	const allowed = decided.decision === "run" && rules.allow.some((rule) => ruleMatches(rule, intent, botId));
	const mustShow = options.alwaysAsk === true || (options.alwaysAsk === "app" && !allowed) || run?.tellOnly === true;
	if (decided.decision === "ask") {
		const because = {
			mode: "your approval mode is Ask, which asks before any change",
			list: "it is on your Always ask list",
			outside:
				"this run read outside text (a page, an email, another bot), so it asks unless a routine's grant covers it",
			rule: "your written rules ask first",
			review: "Auto-Review asked",
		} as Record<string, string>;
		return { outcome: "asks", because: because[decided.why.kind] ?? "your approval settings ask" };
	}
	if (mustShow)
		return {
			outcome: "asks",
			because: run?.tellOnly
				? run.unsure
					? "the limits of this work were not found"
					: "this routine only tells you what it finds"
				: options.alwaysAsk === "app"
					? "this app's settings ask before this kind of tool, and no Always allow rule covers it"
					: "this kind of change always shows you the whole change",
		};
	if (consulted === "review")
		return {
			outcome: "decided then",
			because:
				"your mode is Auto-Review: it passes when the action fits what you asked in the chat at the time, and asks you otherwise",
		};
	if (consulted === "rules")
		return {
			outcome: "decided then",
			because: "it runs unless your written rules say to ask first, checked at the time",
		};
	return {
		outcome: "runs",
		because: allowed
			? "an Always allow rule covers it"
			: mode === "never"
				? "your approval mode is Never ask"
				: "nothing asks first",
	};
}

async function grantUse(
	context: Pick<GateContext, "database" | "accountId" | "botId">,
	tool: string,
	runSince: number,
): Promise<{ day: number; run: number }> {
	const dayStart = new Date().setUTCHours(0, 0, 0, 0);
	return context.database.account(context.accountId, async (sql) => ({
		day: await approvedSince(sql, context.botId, tool, dayStart),
		run: await approvedSince(sql, context.botId, tool, runSince),
	}));
}

export async function answerApproval(
	context: GateContext,
	approvalId: string,
	decision: "allow" | "deny",
): Promise<ConsumeResult> {
	const { database, accountId } = context;
	const found = await database.account(accountId, async (sql) => {
		const approval = await getApproval(sql, approvalId);
		const record = approval && (await getAction(sql, approval.actionId));
		return approval && record ? { approval, record } : undefined;
	});
	if (!found || found.approval.botId !== context.botId) return "revoked";
	if (decision === "deny") {
		await database.account(accountId, async (sql) => {
			if ((await denyApproval(sql, approvalId)) && found.record.intent.tool !== "computer.use")
				await cardsEnded(sql, context.botId, [approvalId]);
		});
		return "revoked";
	}
	if (found.record.intent.spend) return "revoked";
	const digest = await digestOf(found.record.intent);
	await context.queueDelivery?.(found.record.id);
	const result = await database.account(accountId, async (sql) => {
		const consumed = await consumeApproval(
			sql,
			approvalId,
			digest,
			await currentPolicyVersion(sql, accountId, context.botId),
		);
		if (consumed === "ok") await markApproved(sql, found.record.id);
		if (consumed === "expired" || consumed === "revoked") await cardsEnded(sql, context.botId, [approvalId]);
		return consumed;
	});
	if (result === "ok") {
		await deliverAction(context, found.record.id).catch((error: unknown) =>
			console.error(`action ${found.record.id}`, error),
		);
	}
	return result;
}

export async function answerClientApproval(
	context: GateContext,
	approvalId: string,
	decision: "allow" | "always" | "deny",
): Promise<{ result: ConsumeResult | "full"; approval: Approval }> {
	if (decision === "always") {
		const full = await context.database.account(context.accountId, async (sql) => {
			const approval = await getApproval(sql, approvalId);
			if (!approval || ["always", "list", "tell", "spend", "outside"].includes(approval.why?.kind ?? ""))
				return undefined;
			return (await approvalSettings(sql, context.accountId)).allow.length >= LIST_RULES_MAX ? approval : undefined;
		});
		if (full) return { result: "full", approval: clientApproval(full) };
	}
	const result = await answerApproval(context, approvalId, decision === "deny" ? "deny" : "allow");
	return context.database.account(context.accountId, async (sql) => {
		const approval = (await getApproval(sql, approvalId))!;
		if (
			decision === "always" &&
			result === "ok" &&
			!["always", "list", "tell", "spend", "outside"].includes(approval.why?.kind ?? "")
		) {
			const settings = await approvalSettings(sql, context.accountId);
			const target = approval.action.target?.trim();
			await updateApprovalSettings(sql, context.accountId, {
				allow: [
					...settings.allow,
					{
						id: `rule_${crypto.randomUUID()}`,
						kind: "tool",
						value: approval.action.tool,
						...(target ? { target } : {}),
						botId: approval.botId,
					},
				],
			});
		}
		return { result, approval: clientApproval(approval) };
	});
}

export async function deliverAction(
	context: GateContext,
	actionId: string,
	options: { answersCall?: true; read?: boolean | undefined } = {},
): Promise<ActionState> {
	const before = await context.database.account(context.accountId, (sql) => getAction(sql, actionId));
	if (!before) return "failed";
	const adapter = context.adapterFor(before.intent.tool);
	if (!adapter) {
		if (before.state !== "pending") await context.settled?.(actionId);
		return before.state;
	}
	let told = false;
	let answered: ActionRecord | undefined;
	const stopped = () => options.answersCall === true && context.callStopped?.() === true;
	const answerLost = (ended: ActionRecord) =>
		!options.read && ended.error !== STOPPED_UNSENT && context.callStopped?.() === true;
	const send = async (action: ActionRecord): Promise<DeliveryResult> => {
		if (stopped()) return { ok: false, error: STOPPED_UNSENT, retryable: false };
		const result = await adapter.send(action);
		return !result.ok && stopped() ? { ...result, retryable: false } : result;
	};
	const tellsDone = adapter.tellsDone || (adapter.answersCall && before.approvalId !== undefined);
	const state = await dispatch(
		context.database,
		context.accountId,
		actionId,
		{ ...adapter, send },
		async (sql, ended, afterCutOff) => {
			const byCall = options.answersCall || (!ended.approvalId && adapter.answersCall);
			const done = ended.state === "sent" || ended.state === "confirmed";
			const inCall =
				ended.state === "unknown"
					? options.answersCall
					: !afterCutOff && (done ? options.answersCall && !tellsDone : byCall);
			if (inCall) {
				answered = ended;
				if (!answerLost(ended)) return;
			}
			const unheard = inCall ? "stopped" : afterCutOff && !tellsDone ? "cut off" : undefined;
			told = (await context.tell?.(sql, ended, unheard)) ?? false;
		},
	);
	if (told) context.told?.();
	if (state === "pending" || state === "failed" || (state === "unknown" && adapter.kind === "neither")) {
		const error = (await context.database.account(context.accountId, (sql) => getAction(sql, actionId)))?.error;
		if (error)
			console.error(
				`action ${actionId} (${before.intent.tool}): ${state === "pending" ? "not sent yet" : state === "failed" ? "failed" : "outcome unknown"}: ${error}`,
			);
	}
	if (state !== "pending" && (state !== "unknown" || adapter.kind === "neither")) await context.settled?.(actionId);
	const tellLost = async () => {
		const lost = answered;
		if (!lost || told || !answerLost(lost)) return;
		told =
			(await context.database.account(context.accountId, async (sql) => context.tell?.(sql, lost, "stopped"))) ?? false;
		if (told) context.told?.();
	};
	await tellLost();
	context.atReturn?.(tellLost);
	return state;
}

export async function giveUpDelivery(
	context: GateContext,
	actionId: string,
	failures: number,
	error?: unknown,
): Promise<void> {
	const { told, sending } = await context.database.account(context.accountId, async (sql) => {
		const ended = await giveUp(
			sql,
			actionId,
			error === undefined ? undefined : error instanceof Error ? error.message : String(error),
		);
		if (ended) return { told: (await context.tell?.(sql, ended)) ?? false, sending: false };
		return { told: false, sending: (await getAction(sql, actionId))?.state === "unknown" };
	});
	if (told) context.told?.();
	await (sending ? context.queueDelivery?.(actionId, failures) : context.settled?.(actionId));
}

export function siteChecker(
	context: GateContext,
): ((url: string) => Promise<Refused | undefined>) & { trust(urls: readonly string[]): void } {
	const passed = new Set<string>();
	const check = async (url: string) => {
		const { database, accountId, botId } = context;
		const refused = siteRuleRefusal(
			url,
			(await database.account(accountId, (sql) => new SettingsStore(sql, accountId, botId).read())).sites,
		);
		if (refused) return refused;
		const outside = await context.outside();
		if (!outside) return undefined;
		const reviewer = await context.reviewer?.();
		const rules = await database.account(accountId, (sql) => approvalSettings(sql, accountId));
		return decideSite(url, {
			outside,
			passed,
			words: () => database.account(accountId, (sql) => ownerWords(sql, botId)),
			...(reviewer
				? {
						review: modelSiteReview(
							reviewer.models,
							rules.reviewer ?? reviewer.model,
							rules.reviewerBackup ?? undefined,
						),
					}
				: {}),
		});
	};
	return Object.assign(check, { trust: (urls: readonly string[]) => urls.forEach((url) => passed.add(url)) });
}

export function computerChecker(
	context: GateContext,
): (tool: string, args: Record<string, unknown>, page?: string) => Promise<Refused | undefined> {
	const passed = new Set<string>();
	return async (tool, args, page) => {
		if (actsOnOwnersComputer(tool, args) && (await context.runGrant())?.tellOnly) return ONLY_TELLS_REFUSAL;
		if (!computerActionShown(tool, args)) return undefined;
		const outside = await context.outside();
		if (!outside) return undefined;
		const { database, accountId, botId } = context;
		const reviewer = await context.reviewer?.();
		const rules = await database.account(accountId, (sql) => approvalSettings(sql, accountId));
		return decideComputerAction(tool, args, {
			outside,
			passed,
			...(page ? { page } : {}),
			words: () => database.account(accountId, (sql) => ownerWords(sql, botId)),
			...(reviewer
				? {
						review: reviewerCall(
							reviewer.models,
							rules.reviewer ?? reviewer.model,
							rules.reviewerBackup ?? undefined,
							COMPUTER_CHECK_INSTRUCTIONS,
						),
					}
				: {}),
		});
	};
}

export function noteChecker(context: GateContext): NoteCheck {
	return async (note, outside) => {
		const { database, accountId, botId } = context;
		const { texts, words } = await database.account(accountId, async (sql) => ({
			texts: await ownerTexts(sql, botId),
			words: await ownerWords(sql, botId),
		}));
		const quote = quoteFound(note.quote, texts);
		if (!outside) return { ...(quote ? { quote } : {}), pending: false };
		const reviewer = await context.reviewer?.();
		if (!reviewer) return { ...(quote ? { quote } : {}), pending: true };
		const rules = await database.account(accountId, (sql) => approvalSettings(sql, accountId));
		const ask = reviewerCall(
			reviewer.models,
			rules.reviewer ?? reviewer.model,
			rules.reviewerBackup ?? undefined,
			NOTE_REVIEW_INSTRUCTIONS,
		);
		const verdict = await ask(noteReviewInput(note, words, quote)).catch(() => undefined);
		return { ...(quote ? { quote } : {}), pending: verdict?.decision !== "pass" };
	};
}
