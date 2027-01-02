import { botModel, type ModelsConfig, restingText, SettingsStore } from "@heygofer/core/bots";
import { countedModels } from "./counted-models.ts";
import {
	addressees,
	GROUP_EVENT,
	GROUP_TURN_BUDGET,
	groupEntries,
	groupOf,
	GroupTurns,
	handoffTarget,
	namedIn,
	pageOf,
	ROUTE_CONTEXT,
	type RouteMember,
	routedMember,
	routePrompt,
	splitHandoff,
	type TurnAnswer,
} from "@heygofer/core/groups";
import { reachedCap } from "@heygofer/core/billing";
import { modelHelper } from "@heygofer/core/memory";
import { AccountState, readDoc } from "@heygofer/core/account";
import { isQuiet, ownerLines, type Reactions, typedPart } from "@heygofer/core/threads";
import {
	appendAccountEvent,
	assertLeaseHeld,
	type HeldLease,
	LeaseHeldError,
	LeaseLostError,
	publish,
	topics,
	withLease,
} from "@heygofer/db";
import type { ConversationView } from "@heygofer/protocol";
import type { Database } from "@heygofer/ports";
import type pg from "pg";

export interface BotGroupsConfig {
	pool: pg.Pool;
	database: Database;
	models: ModelsConfig;
	kek: CryptoKey;
}

const TURN_MS = 120_000;
const ROUTE_MS = 15_000;
const GROUP_LEASE_MS = 60_000;
const STOP_CHECK_MS = 1_000;

const leaseKey = (groupId: string) => `group:${groupId}`;

export async function groupRunning(pool: pg.Pool, groupId: string): Promise<boolean> {
	const { rows } = await pool.query("SELECT 1 FROM leases WHERE key = $1 AND expires_at > now()", [leaseKey(groupId)]);
	return rows.length > 0;
}

export const GROUP_REACTIONS = "group-reactions";

export async function groupView(
	config: BotGroupsConfig,
	accountId: string,
	groupId: string,
	before?: string,
	limit = 50,
): Promise<ConversationView> {
	const entries = await config.database.account(accountId, async (sql) =>
		groupEntries(
			sql,
			groupId,
			(await readDoc<Record<string, Reactions>>(sql, accountId, GROUP_REACTIONS, () => ({})))[groupId] ?? {},
		),
	);
	return pageOf(entries, await groupRunning(config.pool, groupId), before, limit);
}

export async function groupChanged(config: BotGroupsConfig, accountId: string, groupId: string): Promise<void> {
	await publish(config.pool, { topic: topics.group(groupId) });
	const group = await config.database.account(accountId, (sql) => groupOf(sql, accountId, groupId));
	if (group) await appendAccountEvent(config.pool, accountId, { kind: "group", group });
}

export async function postToGroup(
	config: BotGroupsConfig,
	accountId: string,
	groupId: string,
	text: string,
	requestId: string,
): Promise<void> {
	await new GroupTurns(config.database, accountId).ask(groupId, text, requestId);
	await groupChanged(config, accountId, groupId).catch((error: unknown) =>
		console.error(`group ${groupId}: a stored message was not announced`, error),
	);
}

export async function stopGroup(config: BotGroupsConfig, accountId: string, groupId: string): Promise<void> {
	await new GroupTurns(config.database, accountId).stop(groupId, leaseKey(groupId), "You stopped the group.");
	await groupChanged(config, accountId, groupId);
}

export async function answerGroup(config: BotGroupsConfig, accountId: string, groupId: string): Promise<void> {
	const turns = new GroupTurns(config.database, accountId);
	while (await turns.waiting(groupId)) {
		try {
			await withLease(config.pool, leaseKey(groupId), { ttlMs: GROUP_LEASE_MS }, async (lease) => {
				const stopped = new AbortController();
				const watching = setInterval(
					() =>
						void assertLeaseHeld(config.pool, lease).catch(
							(error: unknown) => error instanceof LeaseLostError && stopped.abort(error),
						),
					STOP_CHECK_MS,
				);
				try {
					const signal = AbortSignal.any([lease.signal, stopped.signal]);
					await takeTurns(config, accountId, groupId, lease, signal);
				} finally {
					clearInterval(watching);
				}
			});
		} catch (error) {
			if (error instanceof LeaseHeldError) return;
			if (!(error instanceof LeaseLostError)) throw error;
		}
		await groupChanged(config, accountId, groupId);
	}
}

async function presentMembers(config: BotGroupsConfig, accountId: string, groupId: string) {
	return config.database.account(accountId, async (sql) => {
		const group = await groupOf(sql, accountId, groupId);
		if (!group) return undefined;
		const { rows } = await sql.query<{ id: string; name: string }>(
			"SELECT id, name FROM bots WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb))",
			[JSON.stringify(group.memberIds)],
		);
		const names = new Map(rows.map((row) => [row.id, row.name] as const));
		const members: { id: string; name: string }[] = [];
		for (const id of group.memberIds)
			if (!(await restingText(sql, accountId, id)) && !(await reachedCap(sql, accountId, id, true)))
				members.push({ id, name: names.get(id) ?? id });
		return { group, names, members };
	});
}

async function takeTurns(
	config: BotGroupsConfig,
	accountId: string,
	groupId: string,
	lease: HeldLease,
	signal: AbortSignal,
): Promise<void> {
	const turns = new GroupTurns(config.database, accountId, Date.now, (sql) => assertLeaseHeld(sql, lease));
	const say = (text: string) => turns.post(groupId, GROUP_EVENT, text);
	const queue: string[] = [];
	const addressed = new Set<string>();
	let present: Awaited<ReturnType<typeof presentMembers>>;
	let spent = 0;
	for (;;) {
		signal.throwIfAborted();
		for (const asked of await turns.take(groupId)) {
			present = await presentMembers(config, accountId, groupId);
			if (!present) return;
			await groupChanged(config, accountId, groupId);
			const { group, names, members } = present;
			const text = typedPart(asked.text);
			let called = addressees(text, members, group.leadId);
			if (called.length === 0)
				await say("Nobody here can answer now: each bot is paused, archived or at its usage cap.");
			if (/@/.test(text)) for (const id of called) addressed.add(id);
			if (group.autoAnswer && namedIn(text, members).length === 0 && members.length > 1) {
				const picked = await pickAnswerer(config, accountId, groupId, group.leadId, members, names, {
					text,
					seq: asked.seq,
					signal,
				});
				if (picked) {
					called = [picked];
					addressed.add(picked);
					await say(`Auto answer picked ${names.get(picked) ?? picked}`);
					await groupChanged(config, accountId, groupId);
				}
			}
			queue.push(...called.filter((id) => !queue.includes(id)));
			spent = 0;
		}
		const member = queue.shift();
		if (!member || !present || spent >= GROUP_TURN_BUDGET) return;
		const { group, names, members } = present;
		const windingDown = spent++ >= GROUP_TURN_BUDGET - 2;
		const byName = addressed.delete(member);
		const turn = await turns.requestTurn(
			groupId,
			member,
			{
				since: 0,
				peers: group.memberIds.filter((id) => id !== member).map((id) => names.get(id) ?? id),
				deadline: Date.now() + TURN_MS,
				windingDown,
				signal,
			},
			(asked, request) =>
				groupTurn(config, accountId, asked, {
					group: group.name,
					peers: request.peers,
					since: request.since.map((message) => ({
						author: message.author === "user" ? "Owner" : (names.get(message.author) ?? message.author),
						text: message.text,
					})),
					left: request.left,
					windingDown: request.windingDown,
					addressed: byName,
					signal: request.signal,
				}).catch((error: unknown) => {
					if (!request.signal?.aborted) console.error(`group ${groupId}: ${asked} failed`, error);
					throw error;
				}),
		);
		if (turn.outcome === "sent")
			await config.database
				.account(accountId, (sql) => new AccountState(sql, accountId).raiseUnread("groups", groupId))
				.catch((error: unknown) => console.error(`group ${groupId}: its unread mark was not raised`, error));
		if (turn.outcome === "error")
			await say(`${names.get(member) ?? member} could not answer. Try again, or choose another model in its settings.`);
		const next = turn.handoff ? handoffTarget(turn.handoff, member, members) : undefined;
		if (next && !windingDown) {
			await say(`${names.get(member) ?? member} handed the next step to ${names.get(next) ?? next}`);
			addressed.add(next);
			queue.unshift(next);
		}
		await groupChanged(config, accountId, groupId);
	}
}

async function pickAnswerer(
	config: BotGroupsConfig,
	accountId: string,
	groupId: string,
	leadId: string,
	members: readonly { id: string; name: string }[],
	names: ReadonlyMap<string, string>,
	asked: { text: string; seq: number; signal: AbortSignal },
): Promise<string | undefined> {
	try {
		const { route, model, history } = await config.database.account(accountId, async (sql) => {
			const route: RouteMember[] = [];
			for (const member of members) {
				const settings = await new SettingsStore(sql, accountId, member.id).read();
				route.push({ id: member.id, name: member.name, ...(settings.purpose ? { purpose: settings.purpose } : {}) });
			}
			const judge = (await new AccountState(sql, accountId).profile()).helperModels.groupJudge;
			const { rows } = await sql.query<{ author: string; text: string }>(
				"SELECT author, text FROM group_messages WHERE group_id = $1 AND author <> $2 AND seq < $3 ORDER BY seq DESC LIMIT $4",
				[groupId, GROUP_EVENT, asked.seq, ROUTE_CONTEXT],
			);
			const history = rows.reverse().map((row) => ({ ...row, text: typedPart(row.text) }));
			return { route, model: judge ?? (await botModel(sql, leadId)), history };
		});
		if (!model) return undefined;
		const recent = history.map((row) => ({
			author: row.author === "user" ? "Owner" : (names.get(row.author) ?? row.author),
			text: row.text,
		}));
		const { system, user } = routePrompt(route, recent, asked.text);
		const helper = modelHelper(countedModels(config, accountId, leadId, { helper: true, routineId: null }), model);
		const signal = AbortSignal.any([asked.signal, AbortSignal.timeout(ROUTE_MS)]);
		return routedMember(await helper(system, user, signal), route);
	} catch {
		return undefined;
	}
}

export async function groupTurn(
	config: BotGroupsConfig,
	accountId: string,
	botId: string,
	input: {
		group: string;
		peers: string[];
		since: { author: string; text: string }[];
		left?: number;
		windingDown: boolean;
		addressed?: boolean;
		signal?: AbortSignal;
	},
): Promise<TurnAnswer> {
	const { settings, model } = await config.database.account(accountId, async (sql) => ({
		settings: await new SettingsStore(sql, accountId, botId).read(),
		model: await botModel(sql, botId),
	}));
	if (!model) throw new Error("this bot's model is unavailable");
	const helper = modelHelper(countedModels(config, accountId, botId, { routineId: null }), model);
	const system = [
		`You are ${settings.name}${settings.purpose ? `, ${settings.purpose}` : ""}.`,
		...(settings.instructions ? [settings.instructions] : []),
		`You are in the group chat "${input.group}" with ${input.peers.join(", ")} and the owner.`,
		`Your name is ${settings.name}. In the transcript, lines starting "${settings.name}:" are your own earlier messages and "Owner:" is the owner. A line in brackets above it says whose words the owner replies to or quotes: those are not the owner's own. Speak only as yourself: never take another member's name or answer for them, and do not start your message with a name label.`,
		input.windingDown ? "The group's turns are almost spent: wrap up briefly." : "",
		input.addressed
			? "The owner addressed you (by name, or everyone): reply to the group yourself; do not PASS."
			: "Reply with your message to the group, or with exactly PASS if you have nothing to add.",
		input.windingDown
			? ""
			: "When the next step is another member's job, end your message with a last line `HANDOFF: <their name>` and they get the next turn.",
	]
		.filter(Boolean)
		.join("\n\n");
	const left = input.left ? `(Earlier messages not shown: ${input.left}.)\n` : "";
	const transcript = `${left}${input.since.map(({ author, text }) => (author === "Owner" ? ownerLines(text) : `${author}: ${text}`)).join("\n")}\n\n(Your turn now, ${settings.name}.)`;
	const raw = (await helper(system, transcript, input.signal)).trim();
	const text = raw.toLowerCase().startsWith(`${settings.name.toLowerCase()}:`)
		? raw.slice(settings.name.length + 1).trim()
		: raw;
	if (!text || isQuiet(text) || /^pass\.?$/i.test(text)) return { pass: true };
	const { reply: said, handoff } = splitHandoff(text);
	return { reply: said || `Over to ${handoff}.`, ...(handoff ? { handoff } : {}) };
}
