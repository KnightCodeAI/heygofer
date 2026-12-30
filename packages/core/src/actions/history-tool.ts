import type { Sql } from "@heygofer/ports";
import { defineTool, type ToolRegistration } from "@knightcode/durable";
import { num, obj, opt } from "@knightcode/schema";

export type ActionOutcome = "done" | "sending" | "failed" | "unknown" | "waiting" | "declined" | "expired";

export interface RecentAction {
	at: number;
	title: string;
	outcome: ActionOutcome;
	error?: string;
	allowedBy?: string;
}

const OUTCOME_TEXT: Record<ActionOutcome, string> = {
	done: "done",
	sending: "being sent",
	failed: "failed",
	unknown: "cut off while sending; whether it went through is unknown",
	waiting: "waiting for the owner's answer",
	declined: "declined by the owner",
	expired: "expired unanswered",
};

export async function recentActions(sql: Sql, botId: string, since: number, limit = 50): Promise<RecentAction[]> {
	const { rows } = await sql.query<{
		created_at: string;
		intent: { title?: string };
		state: string;
		sending_until: string | null;
		error: string | null;
		approval_state: string | null;
		allowed_by: string | null;
	}>(
		`SELECT actions.created_at, actions.intent, actions.state, actions.sending_until, actions.error, actions.allowed_by, approvals.state AS approval_state
		   FROM actions LEFT JOIN approvals ON approvals.action_id = actions.id
		  WHERE actions.bot_id = $1 AND actions.created_at >= $2
		  ORDER BY actions.created_at DESC LIMIT $3`,
		[botId, since, limit],
	);
	return rows.map((row) => {
		const outcome: ActionOutcome =
			row.approval_state === "denied"
				? "declined"
				: row.approval_state === "expired"
					? "expired"
					: row.approval_state === "pending"
						? "waiting"
						: row.state === "sent" || row.state === "confirmed"
							? "done"
							: row.state === "failed"
								? "failed"
								: row.state === "unknown" && Number(row.sending_until) <= Date.now()
									? "unknown"
									: "sending";
		return {
			at: Number(row.created_at),
			title: (row.intent.title ?? "an action").slice(0, 200),
			outcome,
			...(row.error && outcome === "failed" ? { error: row.error.slice(0, 200) } : {}),
			...(row.approval_state === "allowed"
				? { allowedBy: "the owner, on its card" }
				: row.allowed_by
					? { allowedBy: row.allowed_by }
					: {}),
		};
	});
}

const DAY = 86_400_000;

export function actionsTool(read: (since: number) => Promise<RecentAction[]>): ToolRegistration {
	return defineTool({
		name: "my_actions",
		description:
			"What you did outside this chat lately (emails, app actions, comments, purchases, rule changes), newest first, each with when, how it went (done, waiting for the owner, declined, expired, failed or unknown) and what allowed it. Answer questions about what you sent or did, and why, from this record.",
		deferred: true,
		parameters: obj({ days: opt(num({ description: "How many days back, 1 to 90; 7 when left out" })) }),
		execute: async ({ days }) => {
			const span = Math.min(Math.max(Math.round(days ?? 7), 1), 90);
			const actions = await read(Date.now() - span * DAY);
			const text =
				actions.length === 0
					? `Nothing outside the chat in the last ${span === 1 ? "day" : `${span} days`}.`
					: [
							`Your actions in the last ${span === 1 ? "day" : `${span} days`} (newest first, UTC):`,
							...actions.map(
								(action) =>
									`- ${new Date(action.at).toISOString().slice(0, 16).replace("T", " ")} · ${action.title} · ${OUTCOME_TEXT[action.outcome]}${action.error ? ` (${action.error})` : ""}${action.allowedBy ? ` · allowed by ${action.allowedBy}` : ""}`,
							),
						].join("\n");
			return { output: [{ type: "text" as const, text }] };
		},
	}) as ToolRegistration;
}
