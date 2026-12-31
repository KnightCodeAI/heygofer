import type { ConversationView, Entry, Group } from "@heygofer/protocol";
import type { Sql } from "@heygofer/ports";
import { idFromRequest, namedId } from "../account/named-id.ts";
import { AccountState, type GroupFlags } from "../account/state.ts";
import { splitAttachments } from "../threads/reply-context.ts";
import { GROUP_EVENT } from "./turns.ts";

type Row = {
	id: string;
	name: string;
	lead_bot: string;
	members: string[];
	turn_budget: number;
	created_at: string;
	preview: string | null;
};

const COLUMNS =
	"id, name, lead_bot, members, turn_budget, created_at, (SELECT text FROM group_messages m WHERE m.group_id = bot_groups.id ORDER BY seq DESC LIMIT 1) AS preview";

const TURN_BUDGET = 12;

const toGroup = (row: Row, flags: GroupFlags = {}): Group => ({
	id: row.id,
	name: row.name,
	memberIds: row.members,
	leadId: row.lead_bot,
	turnBudget: row.turn_budget,
	...(flags.autoAnswer ? { autoAnswer: true } : {}),
	pinned: flags.pinned ?? false,
	unread: flags.unread ?? 0,
	needsYou: flags.needsYou ?? false,
	createdAt: Number(row.created_at),
	...(row.preview && splitAttachments(row.preview).text ? { preview: splitAttachments(row.preview).text } : {}),
});

export async function listGroups(sql: Sql, accountId: string): Promise<Group[]> {
	const flags = (await new AccountState(sql, accountId).sidebar()).groups;
	const { rows } = await sql.query<Row>(`SELECT ${COLUMNS} FROM bot_groups ORDER BY created_at`);
	return rows.map((row) => toGroup(row, flags[row.id]));
}

export async function groupOf(sql: Sql, accountId: string, groupId: string): Promise<Group | undefined> {
	const { rows } = await sql.query<Row>(`SELECT ${COLUMNS} FROM bot_groups WHERE id = $1`, [groupId]);
	return rows[0] && toGroup(rows[0], (await new AccountState(sql, accountId).sidebar()).groups[groupId]);
}

export const groupFromRequest = (sql: Sql, requestId: string) => idFromRequest(sql, "bot_groups", requestId);

export async function createGroup(
	sql: Sql,
	accountId: string,
	fields: { name: string; memberIds: string[]; leadId: string },
	requestId?: string,
): Promise<string> {
	const id = namedId(fields.name, "group", requestId);
	await sql.query(
		"INSERT INTO bot_groups (id, account_id, name, lead_bot, members, turn_budget, created_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)",
		[id, accountId, fields.name, fields.leadId, JSON.stringify(fields.memberIds), TURN_BUDGET, Date.now()],
	);
	return id;
}

export async function updateGroup(
	sql: Sql,
	group: Group,
	patch: { name?: string; leadId?: string; memberIds?: string[]; turnBudget?: number },
): Promise<void> {
	await sql.query(
		"UPDATE bot_groups SET name = $1, lead_bot = $2, members = $3::jsonb, turn_budget = $4 WHERE id = $5",
		[
			patch.name ?? group.name,
			patch.leadId ?? group.leadId,
			JSON.stringify(patch.memberIds ?? group.memberIds),
			patch.turnBudget ?? group.turnBudget,
			group.id,
		],
	);
}

export async function deleteGroup(sql: Sql, groupId: string): Promise<void> {
	await sql.query("DELETE FROM bot_groups WHERE id = $1", [groupId]);
}

export async function groupEntries(
	sql: Sql,
	groupId: string,
	reactions: Record<string, { emoji: string; count: number; mine: boolean }[]> = {},
): Promise<Entry[]> {
	const messages = await sql.query<{
		seq: number;
		author: string;
		text: string;
		at: string;
		request_id: string | null;
	}>("SELECT seq, author, text, at, request_id FROM group_messages WHERE group_id = $1 ORDER BY seq", [groupId]);
	const turns = await sql.query<{ turn_id: string; member: string; state: string; issued_at: string }>(
		"SELECT turn_id, member, state, issued_at FROM group_turns WHERE group_id = $1 AND state IN ('passed', 'timed_out') ORDER BY issued_at",
		[groupId],
	);
	const entries: Entry[] = [
		...messages.rows.map((row): Entry => {
			const id = `${groupId}-${row.seq}`;
			if (row.author === GROUP_EVENT) return { kind: "event", id, text: row.text, createdAt: Number(row.at) };
			const { text, files } = row.author === "user" ? splitAttachments(row.text) : { text: row.text };
			return {
				kind: "message",
				id,
				role: row.author === "user" ? "user" : "assistant",
				...(row.author === "user" ? {} : { botId: row.author }),
				...(row.request_id ? { sentAs: row.request_id } : {}),
				text,
				...(files?.length ? { attachments: files } : {}),
				createdAt: Number(row.at),
				...(reactions[id]?.length ? { reactions: reactions[id] } : {}),
			};
		}),
		...turns.rows.map((row): Entry => ({
			kind: "turn",
			id: row.turn_id,
			botId: row.member,
			outcome: row.state === "passed" ? "pass" : "timeout",
			createdAt: Number(row.issued_at),
		})),
	];
	return entries.sort((a, b) => a.createdAt - b.createdAt);
}

export function pageOf(entries: Entry[], running: boolean, before?: string, limit = 50): ConversationView {
	const end = before ? entries.findIndex((entry) => entry.id === before) : entries.length;
	const stop = end < 0 ? entries.length : end;
	const start = Math.max(0, stop - limit);
	return { entries: entries.slice(start, stop), running, hasEarlier: start > 0 };
}
