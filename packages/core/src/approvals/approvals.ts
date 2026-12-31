import { type Approval, type ApprovalWhy, asStored, jsonbText } from "@heygofer/protocol";
import type { Sql } from "@heygofer/ports";
import type { ActionIntent } from "../actions/actions.ts";

export type ConsumeResult = "ok" | "used" | "changed" | "expired" | "revoked";

function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (value && typeof value === "object")
		return `{${Object.keys(value)
			.sort()
			.filter((key) => (value as Record<string, unknown>)[key] !== undefined)
			.map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
			.join(",")}}`;
	return JSON.stringify(value) ?? "null";
}

export async function digestOf(action: ActionIntent): Promise<string> {
	const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical(asStored(action))));
	return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

type Row = {
	id: string;
	bot_id: string;
	action_id: string;
	digest: string;
	action: ActionIntent;
	policy_version: number;
	expires_at: string;
	state: Approval["state"];
	why: ApprovalWhy | null;
	created_at: string;
	action_state?: "pending" | "sent" | "confirmed" | "unknown" | "failed" | null;
};

const WITH_STATE =
	"SELECT approvals.*, CASE WHEN actions.state = 'unknown' AND actions.sending_until > EXTRACT(EPOCH FROM now()) * 1000 THEN 'pending' ELSE actions.state END AS action_state FROM approvals LEFT JOIN actions ON actions.id = approvals.action_id";

const OUTCOMES = { pending: "sending", sent: "done", confirmed: "done", failed: "failed", unknown: "unknown" } as const;

const DETAILS_MAX = 12;
const DETAIL_TEXT = 600;
const HIDDEN_ARG = /password|secret|token|api_?key|credential|^files?$|^__/i;

const FIRST = /^(to|cc|bcc|recipients?|channel|subject|title|name|summary)$/i;
const LAST = /^(body|text|content|message|description|html|markdown|notes?)$/i;

const labelOf = (key: string) => {
	const words = key
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/[_-]+/g, " ")
		.trim()
		.toLowerCase();
	return words.charAt(0).toUpperCase() + words.slice(1);
};

export function detailsOf(action: ActionIntent): { details?: { label: string; value: string }[] } {
	if (action.change || action.spend) return {};
	const args = action.args;
	if (!args || typeof args !== "object" || Array.isArray(args)) return {};
	const details: { label: string; value: string }[] = [];
	const rank = (key: string) => (FIRST.test(key) ? 0 : LAST.test(key) ? 2 : 1);
	const entries = Object.entries(args as Record<string, unknown>).sort(([a], [b]) => rank(a) - rank(b));
	for (const [key, value] of entries) {
		if (details.length >= DETAILS_MAX) break;
		if (HIDDEN_ARG.test(key) || value === undefined || value === null || value === "") continue;
		const text =
			typeof value === "string"
				? value
				: typeof value === "number" || typeof value === "boolean"
					? String(value)
					: Array.isArray(value) && value.every((item) => ["string", "number", "boolean"].includes(typeof item))
						? value.join(", ")
						: JSON.stringify(value);
		if (!text) continue;
		details.push({ label: labelOf(key), value: text.length > DETAIL_TEXT ? `${text.slice(0, DETAIL_TEXT)}…` : text });
	}
	return details.length > 0 ? { details } : {};
}

export type StoredApproval = Approval & { actionId: string; createdAt: number };

const toApproval = (row: Row): StoredApproval => {
	const action = row.action;
	const expiresAt = Number(row.expires_at);
	return {
		id: row.id,
		botId: row.bot_id,
		actionId: row.action_id,
		digest: row.digest,
		action: {
			tool: action.tool,
			title: action.title,
			...(action.target ? { target: action.target } : {}),
			...(action.spend ? { spend: action.spend } : {}),
			...(action.change ? { change: action.change } : {}),
			...detailsOf(action),
		},
		expiresAt,
		state: expiresAt <= Date.now() && row.state === "pending" ? "expired" : row.state,
		...(row.why ? { why: row.why } : {}),
		...(row.state === "allowed" && row.action_state ? { outcome: OUTCOMES[row.action_state] } : {}),
		createdAt: Number(row.created_at),
	};
};

export function clientApproval(approval: StoredApproval): Approval {
	const { actionId: _action, createdAt: _created, ...plain } = approval;
	return plain;
}

export async function createApproval(
	sql: Sql,
	input: {
		accountId: string;
		botId: string;
		actionId: string;
		action: ActionIntent;
		policyVersion: number;
		ttlMs: number;
		why?: ApprovalWhy;
	},
): Promise<StoredApproval> {
	const id = `apr_${crypto.randomUUID()}`;
	const now = Date.now();
	await sql.query(
		"INSERT INTO approvals (id, account_id, bot_id, action_id, digest, action, policy_version, expires_at, state, created_at, why) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', $9, $10)",
		[
			id,
			input.accountId,
			input.botId,
			input.actionId,
			await digestOf(input.action),
			jsonbText(input.action),
			input.policyVersion,
			now + input.ttlMs,
			now,
			input.why ? jsonbText(input.why) : null,
		],
	);
	await sql.query("UPDATE actions SET approval_id = $1 WHERE id = $2", [id, input.actionId]);
	return (await getApproval(sql, id))!;
}

export async function pendingApprovalFor(
	sql: Sql,
	botId: string,
	action: ActionIntent,
	policyVersion: number,
): Promise<string | undefined> {
	const { rows } = await sql.query<{ id: string }>(
		"SELECT id FROM approvals WHERE bot_id = $1 AND digest = $2 AND state = 'pending' AND expires_at > $3 AND policy_version = $4 LIMIT 1",
		[botId, await digestOf(action), Date.now(), policyVersion],
	);
	return rows[0]?.id;
}

export async function getApproval(sql: Sql, id: string): Promise<StoredApproval | undefined> {
	const { rows } = await sql.query<Row>(`${WITH_STATE} WHERE approvals.id = $1`, [id]);
	return rows[0] && toApproval(rows[0]);
}

export async function botApprovals(sql: Sql, botId: string, only?: "pending"): Promise<StoredApproval[]> {
	const { rows } = await sql.query<Row>(
		`${WITH_STATE} WHERE approvals.bot_id = $1${only ? " AND approvals.state = 'pending' AND approvals.expires_at > $2" : ""} ORDER BY approvals.created_at DESC, approvals.id`,
		only ? [botId, Date.now()] : [botId],
	);
	return rows.map(toApproval);
}

export async function consumeApproval(
	sql: Sql,
	id: string,
	digest: string,
	policyVersion?: number,
): Promise<ConsumeResult> {
	const { rows } = await sql.query<Row>("SELECT * FROM approvals WHERE id = $1 FOR UPDATE", [id]);
	const row = rows[0];
	if (!row || row.state === "denied") return "revoked";
	if (row.state === "allowed") return "used";
	if (row.state === "expired" || Number(row.expires_at) <= Date.now()) {
		await sql.query("UPDATE approvals SET state = 'expired' WHERE id = $1", [id]);
		return "expired";
	}
	if (policyVersion !== undefined && policyVersion !== row.policy_version) {
		await sql.query("UPDATE approvals SET state = 'expired' WHERE id = $1", [id]);
		return "revoked";
	}
	if (digest !== row.digest) return "changed";
	await sql.query("UPDATE approvals SET state = 'allowed' WHERE id = $1 AND state = 'pending'", [id]);
	return "ok";
}

export async function denyApproval(sql: Sql, id: string): Promise<boolean> {
	const { rowCount } = await sql.query("UPDATE approvals SET state = 'denied' WHERE id = $1 AND state = 'pending'", [
		id,
	]);
	return rowCount === 1;
}

export async function expireApprovals(sql: Sql, botId: string, when: "due" | "now"): Promise<string[]> {
	const { rows } = await sql.query<{ id: string }>(
		"UPDATE approvals SET state = 'expired' WHERE bot_id = $1 AND state = 'pending' AND ($2::bigint IS NULL OR expires_at <= $2) RETURNING id",
		[botId, when === "due" ? Date.now() : null],
	);
	return rows.map((row) => row.id);
}
