import type { ConversationView, Entry, Group } from "@heygofer/protocol";
import type { Sql } from "@heygofer/ports";
import { AccountState, type GroupFlags } from "../account/state.ts";
import { splitAttachments, splitReplyContext, withReplyContext } from "../threads/reply-context.ts";
import { GROUP_EVENT } from "./turns.ts";

const ownText = (text: string) => splitReplyContext(splitAttachments(text).text).text;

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
	...(flags.unreadRev ? { unreadRev: flags.unreadRev } : {}),
	needsYou: flags.needsYou ?? false,
	createdAt: Number(row.created_at),
	...(row.preview && ownText(row.preview) ? { preview: ownText(row.preview) } : {}),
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

export async function createGroup(
	sql: Sql,
	accountId: string,
	fields: { name: string; memberIds: string[]; leadId: string },
): Promise<string> {
	const base =
		fields.name
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-|-$/g, "") || "group";
	const id = `${base}-${crypto.randomUUID().slice(0, 6)}`;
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

export async function groupMessage(
	sql: Sql,
	groupId: string,
	written: { text: string; replyTo?: string; quote?: string },
): Promise<string> {
	const { text, replyTo, quote } = written;
	type Said = { author: string; name: string | null; text: string };
	const said =
		"SELECT m.author, b.name, m.text FROM group_messages m LEFT JOIN bots b ON b.id = m.author WHERE m.group_id = $1";
	const ofOwner = (row: Said) => row.author === "user";
	const wordsOf = (row: Said) => (ofOwner(row) ? ownText(row.text) : row.text);
	const { rows: replies } = replyTo
		? await sql.query<Said>(`${said} AND m.group_id || '-' || m.seq = $2`, [groupId, replyTo])
		: { rows: [] };
	const replied = replies[0];
	const flat = (words: string) => words.replace(/\s+/g, " ").trim();
	const holding = quote?.trim()
		? await sql.query<Said>(
				`${said} AND m.author <> $2 AND strpos(regexp_replace(m.text, '\\s+', ' ', 'g'), $3) > 0 ORDER BY m.seq DESC LIMIT 20`,
				[groupId, GROUP_EVENT, flat(quote)],
			)
		: { rows: [] };
	const holds = (row: Said) => flat(wordsOf(row)).includes(flat(quote ?? ""));
	const [source, ...others] = replies.some(holds) ? replies : holding.rows.filter(holds);
	const sure = others.every((row) => row.author === source!.author);
	const nameOf = (row: Said | undefined) => (row && !ofOwner(row) ? (row.name ?? "a bot that left") : undefined);
	const replyFrom = nameOf(replied);
	const quoteFrom = quote === undefined || !sure ? undefined : nameOf(source);
	return withReplyContext(text, {
		...(replyTo && replied ? { replyTo, replyText: wordsOf(replied), ...(replyFrom ? { replyFrom } : {}) } : {}),
		...(quote === undefined ? {} : { quote, ...(quoteFrom ? { quoteFrom } : {}) }),
	});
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
			const written = row.author === "user" ? splitAttachments(row.text) : { text: row.text };
			const { text, replyTo, quote } =
				row.author === "user" ? splitReplyContext(written.text) : { ...written, replyTo: undefined, quote: undefined };
			return {
				kind: "message",
				id,
				role: row.author === "user" ? "user" : "assistant",
				...(row.author === "user" ? {} : { botId: row.author }),
				...(row.request_id ? { sentAs: row.request_id } : {}),
				text,
				...(replyTo ? { replyTo } : {}),
				...(quote === undefined ? {} : { quote }),
				...(written.files?.length ? { attachments: written.files } : {}),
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
