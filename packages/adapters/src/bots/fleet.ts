import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import type { WriteAdapter } from "@heygofer/core/actions";
import { gate, isOutside } from "@heygofer/core/approvals";
import {
	botEntity,
	botModel,
	checkManaged,
	createBot,
	managerUpdate,
	meta,
	nameTaken,
	SettingsStore,
} from "@heygofer/core/bots";
import {
	createGroup,
	FLEET_TOOL_NAMES,
	type FleetDeps,
	groupOf,
	INSTRUCTIONS_MAX,
	listGroups,
	MAX_MEMBERS,
	MIN_MEMBERS,
	updateGroup,
} from "@heygofer/core/groups";
import { indexRoutine, RoutineStore } from "@heygofer/core/routines";
import { addHostEntry } from "@heygofer/core/threads";
import { AccountState } from "@heygofer/core/account";
import { appendAccountEvent, publish, topics } from "@heygofer/db";
import type { Sql } from "@heygofer/ports";
import { AgentDoc, type ToolRegistration } from "@knightcode/durable";
import type { RunningBot } from "../runs/runner.ts";
import { type BotInput, queueInput } from "../runs/wake.ts";
import { type BotActionsConfig, cardsChanged, gateContext } from "./actions.ts";
import { RUN_KEY } from "../channels/turn-marks.ts";
import { botCreated } from "./nudges.ts";
import { rearmBot, routinesChanged } from "./routines.ts";

const context = BACKGROUND_CONTEXT;

export const FLEET_ACTIONS = ["fleet.replace_instructions", "fleet.set_model"] as const;

export function fleetDeps(config: BotActionsConfig, accountId: string, botId: string): FleetDeps {
	const { pool, database } = config;
	const inAccount = <T>(work: (sql: Sql) => Promise<T>) => database.account(accountId, work);
	const allowed = async () => {
		if (await inAccount((sql) => isOutside(sql, botId, RUN_KEY)))
			throw new Error(
				"You read outside text in this run, so the management tools are off until the owner starts a new run.",
			);
	};
	const name = () => inAccount(async (sql) => (await new SettingsStore(sql, accountId, botId).read()).name);
	const announceBot = async (id: string) =>
		appendAccountEvent(pool, accountId, { kind: "bot", bot: await inAccount((sql) => botEntity(sql, accountId, id)) });
	const accountBots = () =>
		inAccount(async (sql) => {
			const { rows } = await sql.query<{ id: string; name: string; purpose: string; managed_by: string | null }>(
				"SELECT id, name, purpose, managed_by FROM bots WHERE id <> $1 ORDER BY sort_order, created_at",
				[botId],
			);
			return rows;
		});
	const propose = (intent: Parameters<typeof gate>[1]) =>
		gate(gateContext(config, accountId, botId), intent, { alwaysAsk: true });
	return {
		listBots: async () => {
			const bots = await accountBots();
			return inAccount(async (sql) => {
				const listed = [];
				for (const bot of bots) {
					const mine = bot.managed_by === botId;
					const settings = mine ? await new SettingsStore(sql, accountId, bot.id).read() : undefined;
					listed.push({
						id: bot.id,
						name: bot.name,
						purpose: bot.purpose,
						managed: mine,
						...(settings
							? { instructions: settings.instructions, instructionsVersion: settings.instructionsVersion }
							: {}),
					});
				}
				return listed;
			});
		},
		listGroups: async () =>
			(await inAccount((sql) => listGroups(sql, accountId))).map((group) => ({
				id: group.id,
				name: group.name,
				members: group.memberIds,
			})),
		createBot: async (input) => {
			await allowed();
			const created = await inAccount(async (sql) => {
				if (await nameTaken(sql, input.name))
					throw new Error(`The owner already has a bot called ${input.name.trim()}; choose another name.`);
				const model = await botModel(sql, botId);
				return createBot(
					sql,
					accountId,
					{ name: input.name, purpose: input.purpose, instructions: input.instructions, ...(model ? { model } : {}) },
					botId,
				);
			});
			await botCreated(config, { accountId, id: created.id, preparation: created.preparation });
			await appendAccountEvent(pool, accountId, { kind: "bot", bot: created });
			return { id: created.id, name: input.name };
		},
		manageGroup: async (input) => {
			await allowed();
			if (input.members.length < MIN_MEMBERS || input.members.length > MAX_MEMBERS)
				throw new Error("A group has 2 to 10 bots.");
			const me = await name();
			const owned = [...(await accountBots()), { id: botId, name: me }];
			const resolve = (ref: string) =>
				owned.find((bot) => bot.id === ref)?.id ??
				owned.find((bot) => bot.name.toLowerCase() === ref.trim().toLowerCase())?.id;
			const unknown = [...input.members, ...(input.lead ? [input.lead] : [])].filter((ref) => !resolve(ref));
			if (unknown.length)
				throw new Error(
					`Groups hold only the owner's bots; not found: ${unknown.join(", ")}. You are ${me} (${botId}).`,
				);
			const members = [...new Set(input.members.map((ref) => resolve(ref)!))];
			if (members.length < MIN_MEMBERS) throw new Error("A group has 2 to 10 bots.");
			const leadId = input.lead ? resolve(input.lead)! : members[0]!;
			const group = await inAccount(async (sql) => {
				const existing = input.groupId ? await groupOf(sql, accountId, input.groupId) : undefined;
				if (input.groupId && !existing) throw new Error(`No group ${input.groupId}.`);
				const id = existing
					? (await updateGroup(sql, existing, { name: input.name, leadId, memberIds: members }), existing.id)
					: await createGroup(sql, accountId, { name: input.name, memberIds: members, leadId });
				return (await groupOf(sql, accountId, id))!;
			});
			await appendAccountEvent(pool, accountId, { kind: "group", group });
			return { id: group.id };
		},
		organize: async (order) => {
			await allowed();
			await inAccount(async (sql) => {
				for (const [index, id] of order.entries())
					await sql.query("UPDATE bots SET sort_order = $1 WHERE id = $2", [index, id]);
			});
		},
		editProfile: async (managed, patch) => {
			await allowed();
			await inAccount(async (sql) => {
				await checkManaged(sql, botId, managed);
				if (patch.name !== undefined && (await nameTaken(sql, patch.name, managed)))
					throw new Error(`The owner already has a bot called ${patch.name.trim()}; choose another name.`);
				await managerUpdate(sql, accountId, botId, managed, patch);
			});
			await announceBot(managed);
		},
		proposeInstructions: async (managed, instructions, readVersion) => {
			await allowed();
			if (instructions.length > INSTRUCTIONS_MAX)
				throw new Error(
					`Those instructions are ${instructions.length} characters; bots keep at most ${INSTRUCTIONS_MAX}, so the owner could not approve them whole. Shorten them.`,
				);
			const current = await inAccount(async (sql) => {
				await checkManaged(sql, botId, managed);
				return new SettingsStore(sql, accountId, managed).read();
			});
			return propose({
				tool: "fleet.replace_instructions",
				title: `Replace ${current.name}'s instructions`,
				target: managed,
				args: { botId: managed, instructions, readVersion },
				change: { before: current.instructions, after: instructions },
			});
		},
		proposeModel: async (managed, model) => {
			await allowed();
			const current = await inAccount(async (sql) => {
				await checkManaged(sql, botId, managed);
				return {
					name: (await new SettingsStore(sql, accountId, managed).read()).name,
					model: await botModel(sql, managed),
				};
			});
			const [provider, ...rest] = model.split("/");
			if (!provider || rest.length === 0) throw new Error("Give the model as provider/modelId.");
			return propose({
				tool: "fleet.set_model",
				title: `Change ${current.name}'s model`,
				target: managed,
				args: { botId: managed, model: { provider, modelId: rest.join("/") } },
				change: {
					before: current.model ? `${current.model.provider}/${current.model.modelId}` : "(as created)",
					after: model,
				},
			});
		},
		scheduleRoutine: async (managed, input) => {
			await allowed();
			const routine = await inAccount(async (sql) => {
				await checkManaged(sql, botId, managed);
				const created = await new RoutineStore(sql, accountId, managed).create({
					name: input.name,
					prompt: input.prompt,
					triggers: [{ kind: "schedule", cron: input.cron, timeZone: input.timeZone }],
					grant: { actions: [], targets: [], limits: {} },
				});
				await indexRoutine(sql, created, accountId);
				return created;
			});
			await rearmBot(config, accountId, managed);
			await cardsChanged(pool, managed);
			await routinesChanged(pool, accountId, managed);
			return { id: routine.id };
		},
		archiveBot: async (managed, archived) => {
			await allowed();
			await inAccount(async (sql) => {
				await checkManaged(sql, botId, managed);
				const targetName = (await new SettingsStore(sql, accountId, managed).read()).name;
				await new AccountState(sql, accountId).setBotFlags(
					managed,
					archived ? { archived: true, pinned: false } : { archived: false },
				);
				await addHostEntry(sql, accountId, botId, {
					kind: "event",
					id: `event-${crypto.randomUUID()}`,
					text: `${archived ? "Archived" : "Restored"} ${targetName}`,
					createdAt: Date.now(),
				});
			});
			await announceBot(managed);
			await cardsChanged(pool, botId);
		},
	};
}

export function fleetAdapter(config: BotActionsConfig, accountId: string, botId: string, tool: string): WriteAdapter {
	return {
		id: tool,
		kind: "idempotent",
		send: async (action) => {
			const args = action.intent.args as {
				botId: string;
				instructions?: string;
				readVersion?: number;
				model?: { provider: string; modelId: string };
			};
			try {
				await config.database.account(accountId, async (sql) => {
					await managerUpdate(sql, accountId, botId, args.botId, {
						...(args.instructions !== undefined
							? { instructions: args.instructions, readVersion: args.readVersion }
							: {}),
						...(args.model ? { model: args.model } : {}),
					});
					if (args.model)
						await queueInput(sql, accountId, args.botId, {
							kind: "configure",
							requestId: `fleet-model:${action.id}`,
							change: { model: args.model },
						});
				});
			} catch (error) {
				return { ok: false, error: error instanceof Error ? error.message : String(error) };
			}
			if (args.model) await publish(config.pool, { topic: topics.botWork(args.botId) });
			await appendAccountEvent(config.pool, accountId, {
				kind: "bot",
				bot: await config.database.account(accountId, (sql) => botEntity(sql, accountId, args.botId)),
			});
			return { ok: true, confirmed: true };
		},
	};
}

export async function offerFleet(
	config: Pick<BotActionsConfig, "database">,
	bot: RunningBot,
	input: Extract<BotInput, { content: unknown }>,
): Promise<void> {
	const { accountId, botId, harness } = bot;
	const wanted = await config.database.account(accountId, async (sql) => {
		if (input.requestId.startsWith("routine:") || (await meta(sql, botId, "routine_input"))) return false;
		return !(await isOutside(sql, botId, RUN_KEY));
	});
	const root = await harness.root(context);
	const filter = (await harness.snapshot(AgentDoc, root.id, context))?.modelTools;
	if (Array.isArray(filter)) return;
	const remove = new Set(filter?.remove ?? []);
	for (const name of FLEET_TOOL_NAMES) {
		if (wanted) remove.delete(name);
		else remove.add(name);
	}
	if (FLEET_TOOL_NAMES.every((name) => (filter?.remove ?? []).includes(name) === !wanted)) return;
	const named = (names: Iterable<string>) => [...names].map((name) => ({ name }) as ToolRegistration);
	await root.configure({ modelTools: { remove: named(remove), add: named(filter?.add ?? []) } }, context);
}

export async function offeredToolNames(bot: RunningBot): Promise<string[]> {
	const root = await bot.harness.root(context);
	const filter = (await bot.harness.snapshot(AgentDoc, root.id, context))?.modelTools;
	const names = (await root.agent(context)).extensions.flatMap((extension) =>
		(extension.tools ?? []).map((tool) => tool.name),
	);
	if (Array.isArray(filter)) return names.filter((name) => filter.includes(name));
	const removed = new Set(filter?.remove ?? []);
	return names.filter((name) => !removed.has(name));
}
