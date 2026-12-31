import {
	answerCardsAsText,
	type Bot,
	type Section,
	SITE_RULES_MAX,
	type SiteRules,
	siteName,
} from "@heygofer/protocol";
import { capLimits } from "../account/cap-limits.ts";
import type { Sql } from "@heygofer/ports";
import { markOnboarding, readAccount } from "../account/account.ts";
import { AccountState, type BotFlags, type Sidebar } from "../account/state.ts";
import { botWaits } from "../inbox/inbox.ts";
import { type BotSettings, SettingsStore } from "./settings.ts";

export class BotError extends Error {
	readonly status: number;
	readonly code: string;

	constructor(status: number, code: string, message: string) {
		super(message);
		this.name = "BotError";
		this.status = status;
		this.code = code;
	}
}

const notFound = (what: string) => new BotError(404, "not_found", `no ${what}`);

const slug = (name: string) =>
	name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "") || "bot";

export async function meta(sql: Sql, botId: string, key: string): Promise<string | undefined> {
	const { rows } = await sql.query<{ value: string }>("SELECT value FROM bot_meta WHERE bot_id = $1 AND key = $2", [
		botId,
		key,
	]);
	return rows[0]?.value;
}

export async function setMeta(sql: Sql, accountId: string, botId: string, key: string, value: string): Promise<void> {
	await sql.query(
		"INSERT INTO bot_meta (account_id, bot_id, key, value) VALUES ($1, $2, $3, $4) ON CONFLICT (bot_id, key) DO UPDATE SET value = excluded.value",
		[accountId, botId, key, value],
	);
}

export async function ownedBot(sql: Sql, botId: string): Promise<string> {
	const { rows } = await sql.query<{ id: string }>("SELECT id FROM bots WHERE id = $1", [botId]);
	if (!rows[0]) throw notFound(`bot ${botId}`);
	return rows[0].id;
}

export function checkedName(name: string): string {
	const trimmed = name.trim();
	if (!trimmed) throw new BotError(400, "name_required", "Give the bot a name.");
	return trimmed;
}

export async function nameTaken(sql: Sql, name: string, exceptId = ""): Promise<boolean> {
	const { rows } = await sql.query(
		"SELECT id FROM bots WHERE lower(trim(name)) = lower(trim($1)) AND id <> $2 LIMIT 1",
		[name, exceptId],
	);
	return rows.length > 0;
}

export async function botModel(sql: Sql, botId: string): Promise<{ provider: string; modelId: string } | undefined> {
	const settings = await new SettingsStore(sql, "", botId).read();
	if (settings.model) return settings.model;
	const created = await meta(sql, botId, "model");
	return created ? (JSON.parse(created) as { provider: string; modelId: string }) : undefined;
}

export const TAB_RECORDING_KEY = "tab_recording";

async function recordingSince(sql: Sql, botId: string): Promise<{ recordingSince?: number }> {
	const since = Number((await meta(sql, botId, TAB_RECORDING_KEY)) ?? 0);
	return since > 0 ? { recordingSince: since } : {};
}

export async function botEntity(sql: Sql, accountId: string, botId: string, sidebar?: Sidebar): Promise<Bot> {
	const settings = await new SettingsStore(sql, accountId, botId).read();
	const model = settings.model ?? (await botModel(sql, botId)) ?? { provider: "", modelId: "" };
	const created = Number((await meta(sql, botId, "created_at")) ?? 0);
	const last = await meta(sql, botId, "last_activity");
	const preview = await meta(sql, botId, "last_preview");
	const flags: BotFlags = (sidebar ?? (await new AccountState(sql, accountId).sidebar())).bots[botId] ?? {};
	return {
		id: botId,
		name: settings.name,
		purpose: settings.purpose,
		instructions: settings.instructions,
		instructionsVersion: settings.instructionsVersion,
		model: {
			provider: model.provider,
			modelId: model.modelId,
			...(settings.thinking ? { thinking: settings.thinking } : {}),
		},
		avatar: (settings.avatar ?? { shape: "blob", color: "blue" }) as Bot["avatar"],
		approvals: settings.approvals,
		computerAccess: settings.computerAccess,
		notify: settings.notify ?? "input",
		preparation: settings.preparation ?? true,
		showTools: settings.showTools ?? false,
		appIds: settings.appIds ?? [],
		...(settings.disabledTools?.length ? { disabledTools: settings.disabledTools } : {}),
		...(settings.privateComputer ? { privateComputer: true } : {}),
		...(settings.sites && (settings.sites.only || settings.sites.never?.length) ? { sites: settings.sites } : {}),
		...(settings.caps && Object.keys(settings.caps).length ? { caps: settings.caps } : {}),
		...(settings.suggestSkills !== false ? { suggestSkills: true } : {}),
		finishCheck: settings.finishCheck !== false,
		...(settings.starters?.length ? { starters: settings.starters } : {}),
		...(await recordingSince(sql, botId)),
		status: ((await meta(sql, botId, "status")) ?? "idle") as Bot["status"],
		...(settings.manager ? { manager: true } : {}),
		...(last ? { lastActivityAt: Number(last) } : {}),
		...(preview ? { preview } : {}),
		createdAt: created,
		pinned: flags.pinned ?? false,
		archived: flags.archived ?? false,
		...(flags.paused ? { paused: true } : {}),
		unread: flags.unread ?? 0,
		needsYou: (flags.needsYou ?? false) || (await botWaits(sql, botId)),
		...(flags.sectionId ? { sectionId: flags.sectionId } : {}),
		...(flags.main ? { main: true } : {}),
	};
}

export async function connectedApps(sql: Sql, accountId: string): Promise<string[]> {
	const { rows } = await sql.query<{ value: Record<string, { status?: string }> }>(
		"SELECT value FROM account_docs WHERE account_id = $1 AND key = 'connections'",
		[accountId],
	);
	return Object.entries(rows[0]?.value ?? {})
		.filter(([, connection]) => connection.status === "connected")
		.map(([id]) => id);
}

export function appsOffAfter(
	before: Pick<BotSettings, "appIds" | "appsOff">,
	appIds: readonly string[],
	connected: readonly string[],
): string[] {
	const had = new Set(before.appIds ?? []);
	const now = new Set(appIds);
	const off = new Set((before.appsOff ?? []).filter((id) => !now.has(id)));
	for (const id of had) if (!now.has(id) && connected.includes(id)) off.add(id);
	return [...off];
}

export async function giveAppToBots(sql: Sql, accountId: string, appId: string): Promise<string[]> {
	const given: string[] = [];
	for (const botId of await accountBotIds(sql)) {
		await sql.query("SELECT 1 FROM bot_settings WHERE bot_id = $1 FOR UPDATE", [botId]);
		const store = new SettingsStore(sql, accountId, botId);
		const settings = await store.read();
		if ((settings.appIds ?? []).includes(appId) || (settings.appsOff ?? []).includes(appId)) continue;
		await store.write({ ...settings, appIds: [...(settings.appIds ?? []), appId] });
		given.push(botId);
	}
	return given;
}

export async function accountBotIds(sql: Sql): Promise<string[]> {
	const { rows } = await sql.query<{ id: string }>("SELECT id FROM bots ORDER BY sort_order, created_at");
	return rows.map((row) => row.id);
}

export async function listBots(
	sql: Sql,
	accountId: string,
	archived = false,
): Promise<{ bots: Bot[]; sections: Section[]; pins: string[] }> {
	const sidebar = await new AccountState(sql, accountId).sidebar();
	const bots: Bot[] = [];
	for (const id of await accountBotIds(sql)) bots.push(await botEntity(sql, accountId, id, sidebar));
	return {
		bots: bots.filter((bot) => bot.archived === archived),
		sections: sidebar.sections,
		pins: sidebar.pins ?? [],
	};
}

function fromClient(patch: Partial<Bot>): Partial<BotSettings> {
	const out: Partial<BotSettings> = {};
	if (patch.name !== undefined) out.name = patch.name;
	if (patch.purpose !== undefined) out.purpose = patch.purpose;
	if (patch.instructions !== undefined) out.instructions = patch.instructions;
	if (patch.approvals !== undefined) out.approvals = patch.approvals;
	if (patch.computerAccess !== undefined) out.computerAccess = patch.computerAccess;
	if (patch.notify !== undefined) out.notify = patch.notify;
	if (patch.preparation !== undefined) out.preparation = patch.preparation;
	if (patch.showTools !== undefined) out.showTools = patch.showTools;
	if (patch.appIds !== undefined) out.appIds = patch.appIds;
	if (patch.disabledTools !== undefined) out.disabledTools = [...new Set(patch.disabledTools)].slice(0, 200);
	if (patch.privateComputer !== undefined) out.privateComputer = patch.privateComputer;
	if (patch.sites !== undefined) out.sites = siteRules(patch.sites);
	if (patch.caps !== undefined) out.caps = capLimits(patch.caps);
	if (patch.suggestSkills !== undefined) out.suggestSkills = patch.suggestSkills;
	if (patch.finishCheck !== undefined) out.finishCheck = patch.finishCheck;
	if (patch.starters !== undefined) out.starters = starters(patch.starters);
	if (patch.avatar !== undefined) out.avatar = patch.avatar;
	if (patch.model !== undefined) {
		out.model = { provider: patch.model.provider, modelId: patch.model.modelId };
		if (patch.model.thinking !== undefined) out.thinking = patch.model.thinking;
	}
	return out;
}

function starters(tasks: readonly string[]): string[] {
	const lines = tasks.map((task) => task.replace(/\s+/g, " ").trim().slice(0, 200)).filter(Boolean);
	return [...new Set(lines)].slice(0, 3);
}

function siteRules(rules: SiteRules): NonNullable<BotSettings["sites"]> {
	const clean = (sites: readonly string[]) =>
		[...new Set(sites.map(siteName).filter((site): site is string => site !== undefined))].slice(0, SITE_RULES_MAX);
	const never = clean(rules.never ?? []);
	return { ...(rules.only ? { only: clean(rules.only) } : {}), ...(never.length ? { never } : {}) };
}

async function register(sql: Sql, accountId: string, botId: string): Promise<void> {
	const settings = await new SettingsStore(sql, accountId, botId).read();
	await sql.query(
		`INSERT INTO bots (id, account_id, name, purpose, created_at) VALUES ($1, $2, $3, $4, $5)
		 ON CONFLICT (id) DO UPDATE SET name = excluded.name, purpose = excluded.purpose`,
		[botId, accountId, settings.name, settings.purpose, Date.now()],
	);
}

type NewBot = Partial<Bot> & { name: string; model?: Bot["model"] };

const newBotId = (name: string, requestId: string) => `${slug(name)}-${requestId.slice(0, 6)}`;

export async function botFromRequest(sql: Sql, name: string, requestId: string): Promise<string | undefined> {
	const { rows } = await sql.query<{ id: string }>("SELECT id FROM bots WHERE id = $1", [
		newBotId(checkedName(name), requestId),
	]);
	return rows[0]?.id;
}

export function createBot(
	sql: Sql,
	accountId: string,
	given: NewBot,
	managedBy?: string,
	requestId: string = crypto.randomUUID(),
): Promise<Bot> {
	return insertBot(sql, accountId, given, (name) => newBotId(name, requestId), managedBy);
}

export function seedBot(sql: Sql, accountId: string, botId: string, given: NewBot): Promise<Bot> {
	return insertBot(sql, accountId, given, () => botId);
}

async function insertBot(
	sql: Sql,
	accountId: string,
	given: NewBot,
	idFor: (name: string) => string,
	managedBy?: string,
): Promise<Bot> {
	const fields = { ...given, name: checkedName(given.name) };
	if (await nameTaken(sql, fields.name))
		throw new BotError(409, "name_taken", `You already have a bot called ${fields.name}. Give this one another name.`);
	const account = await readAccount(sql, accountId);
	const model = fields.model ?? account.defaultModel;
	if (!model) throw new BotError(400, "model_required", "choose a model for this bot");
	const botId = idFor(fields.name);
	await sql.query(
		"INSERT INTO bots (id, account_id, name, purpose, managed_by, created_at) VALUES ($1, $2, $3, $4, $5, $6)",
		[botId, accountId, fields.name, fields.purpose ?? "", managedBy ?? null, Date.now()],
	);
	await setMeta(sql, accountId, botId, "owner", accountId);
	await setMeta(sql, accountId, botId, "model", JSON.stringify({ provider: model.provider, modelId: model.modelId }));
	await setMeta(sql, accountId, botId, "created_at", String(Date.now()));
	const store = new SettingsStore(sql, accountId, botId);
	const given_ = fromClient({ ...fields, model });
	await store.create({
		...(await store.read()),
		...given_,
		appIds: [...new Set([...(given_.appIds ?? []), ...(await connectedApps(sql, accountId))])],
		...(managedBy ? { updatedBy: managedBy } : {}),
	});
	await register(sql, accountId, botId);
	await markOnboarding(sql, accountId, "bot");
	const state = new AccountState(sql, accountId);
	if (!Object.values((await state.sidebar()).bots).some((flags) => flags.main))
		await state.setBotFlags(botId, { main: true });
	return botEntity(sql, accountId, botId);
}

export async function updateBot(sql: Sql, accountId: string, botId: string, patch: Partial<Bot>): Promise<Bot> {
	await ownedBot(sql, botId);
	const { pinned, archived, sectionId, unread, needsYou, ...given } = defined(patch);
	const settings = given.name === undefined ? given : { ...given, name: checkedName(given.name) };
	if (settings.name !== undefined && (await nameTaken(sql, settings.name, botId)))
		throw new BotError(
			409,
			"name_taken",
			`You already have a bot called ${settings.name.trim()}. Give this one another name.`,
		);
	const state = new AccountState(sql, accountId);
	if (sectionId !== undefined && !(await state.sidebar()).sections.some((section) => section.id === sectionId))
		throw new BotError(404, "not_found", "That section does not exist.");
	const changes = fromClient(settings);
	if (Object.keys(changes).length > 0) {
		const store = new SettingsStore(sql, accountId, botId);
		const before = await store.read();
		const next: BotSettings = { ...before, ...changes };
		if (changes.appIds !== undefined)
			next.appsOff = appsOffAfter(before, changes.appIds, await connectedApps(sql, accountId));
		delete next.updatedBy;
		if (changes.instructions !== undefined && changes.instructions !== before.instructions)
			next.instructionsVersion = before.instructionsVersion + 1;
		await store.write(next);
		await register(sql, accountId, botId);
	}
	const flags = defined({ pinned, archived, sectionId, unread, needsYou });
	if (Object.keys(flags).length > 0) await state.setBotFlags(botId, flags);
	return botEntity(sql, accountId, botId);
}

export async function checkManaged(sql: Sql, managerId: string, botId: string): Promise<void> {
	const { rows } = await sql.query<{ managed_by: string | null }>("SELECT managed_by FROM bots WHERE id = $1", [botId]);
	if (rows[0]?.managed_by !== managerId)
		throw new Error("You manage only bots you created or the owner assigned to you.");
}

export async function managerUpdate(
	sql: Sql,
	accountId: string,
	managerId: string,
	botId: string,
	patch: { name?: string; purpose?: string; instructions?: string; readVersion?: number; model?: Bot["model"] },
): Promise<{ before: BotSettings; next: BotSettings }> {
	await checkManaged(sql, managerId, botId);
	const store = new SettingsStore(sql, accountId, botId);
	const before = await store.read();
	if (patch.instructions !== undefined && patch.readVersion !== before.instructionsVersion)
		throw new Error("The instructions changed since they were read; read them again.");
	const next: BotSettings = { ...before, updatedBy: managerId };
	if (patch.name !== undefined) next.name = patch.name.trim().slice(0, 60) || before.name;
	if (patch.purpose !== undefined) next.purpose = patch.purpose.trim().slice(0, 200);
	if (patch.instructions !== undefined) {
		next.instructions = patch.instructions.slice(0, 20_000);
		next.instructionsVersion = before.instructionsVersion + 1;
	}
	if (patch.model !== undefined) next.model = { provider: patch.model.provider, modelId: patch.model.modelId };
	await store.write(next);
	await register(sql, accountId, botId);
	return { before, next };
}

export async function managedBotIds(sql: Sql, managerId: string): Promise<string[]> {
	const { rows } = await sql.query<{ id: string }>(
		"SELECT id FROM bots WHERE managed_by = $1 ORDER BY sort_order, created_at",
		[managerId],
	);
	return rows.map((row) => row.id);
}

export async function setManagedBots(sql: Sql, managerId: string, botIds: readonly string[]): Promise<void> {
	await ownedBot(sql, managerId);
	for (const id of botIds) await ownedBot(sql, id);
	await sql.query("UPDATE bots SET managed_by = NULL WHERE managed_by = $1", [managerId]);
	for (const id of botIds) await sql.query("UPDATE bots SET managed_by = $1 WHERE id = $2", [managerId, id]);
}

type Author = { kind: "user" } | { kind: "bot"; botId: string };

export async function instructionVersions(
	sql: Sql,
	accountId: string,
	botId: string,
): Promise<{ version: number; text: string; createdAt: number; author: Author }[]> {
	const authorOf = (settings: BotSettings): Author =>
		settings.updatedBy ? { kind: "bot", botId: settings.updatedBy } : { kind: "user" };
	const versions: { version: number; text: string; createdAt: number; author: Author }[] = [];
	for (const entry of await new SettingsStore(sql, accountId, botId).history()) {
		if (versions.at(-1)?.version === entry.settings.instructionsVersion) continue;
		versions.push({
			version: entry.settings.instructionsVersion,
			text: entry.settings.instructions,
			createdAt: entry.at,
			author: authorOf(entry.settings),
		});
	}
	return versions;
}

export async function setBotFlags(sql: Sql, accountId: string, botId: string, flags: BotFlags): Promise<Bot> {
	await ownedBot(sql, botId);
	await new AccountState(sql, accountId).setBotFlags(botId, flags);
	return botEntity(sql, accountId, botId);
}

export async function isPaused(sql: Sql, accountId: string, botId: string): Promise<boolean> {
	return (await new AccountState(sql, accountId).sidebar()).bots[botId]?.paused === true;
}

export async function isArchived(sql: Sql, accountId: string, botId: string): Promise<boolean> {
	return (await new AccountState(sql, accountId).sidebar()).bots[botId]?.archived === true;
}

export const pausedText = (name: string) => `${name} is paused. Resume it to give it work.`;

export async function restingText(sql: Sql, accountId: string, botId: string): Promise<string | undefined> {
	const archived = await isArchived(sql, accountId, botId);
	if (!archived && !(await isPaused(sql, accountId, botId))) return undefined;
	const { name } = await new SettingsStore(sql, accountId, botId).read();
	return archived ? `${name} is archived. Restore it in HeyGofer to give it work.` : pausedText(name);
}

export async function lockStatus(sql: Sql, botId: string): Promise<void> {
	await sql.query("SELECT 1 FROM bot_meta WHERE bot_id = $1 AND key = 'status' FOR UPDATE", [botId]);
}

export async function setBotStatus(
	sql: Sql,
	accountId: string,
	botId: string,
	status: Bot["status"],
	retrying = false,
): Promise<boolean> {
	await lockStatus(sql, botId);
	const since = await meta(sql, botId, "working_since");
	if (status === "working" && !since) await setMeta(sql, accountId, botId, "working_since", String(Date.now()));
	if (status === "idle" && since && !retrying) await setMeta(sql, accountId, botId, "working_since", "");
	if ((await meta(sql, botId, "status")) === status) return false;
	await setMeta(sql, accountId, botId, "status", status);
	return true;
}

export async function noteActivity(
	sql: Sql,
	accountId: string,
	botId: string,
	preview: string,
	at = Date.now(),
): Promise<void> {
	await setMeta(sql, accountId, botId, "last_activity", String(at));
	await setMeta(
		sql,
		accountId,
		botId,
		"last_preview",
		answerCardsAsText(preview).replace(/\s+/g, " ").trim().slice(0, 200),
	);
}

function defined<T extends object>(value: T): Partial<T> {
	return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as Partial<T>;
}

const OWNER_WORDS_KEPT = 5;
const OWNER_TEXT_MAX = 4000;
const ANSWERED_MAX = 1000;
export const OWNER_WORDS_WINDOW_MS = 2 * 60 * 60 * 1000;
export const EARLIER_SHOWN = 3;

interface OwnerWord {
	text: string;
	at: number;
	answered?: string;
}

export interface OwnerWords {
	request?: string;
	earlier: string[];
	answered?: string;
}

export const ownerSaid = async (sql: Sql, botId: string, text: string, answered?: string) => ({
	text: text.slice(0, OWNER_TEXT_MAX),
	answered: answered ?? (await meta(sql, botId, "bot_said")) ?? "",
});

export async function noteOwnerRequest(
	sql: Sql,
	accountId: string,
	botId: string,
	text: string,
	answered?: string,
): Promise<void> {
	const request = text.slice(0, OWNER_TEXT_MAX);
	await setMeta(sql, accountId, botId, "owner_request", request);
	await setMeta(sql, accountId, botId, "owner_request_source", "owner");
	if (await meta(sql, botId, "working_since"))
		await setMeta(sql, accountId, botId, "working_since", String(Date.now()));
	const said = answered ?? (await meta(sql, botId, "bot_said"));
	if (said) await setMeta(sql, accountId, botId, "bot_said", "");
	const words = [
		...ownerWordList(await meta(sql, botId, "owner_words")),
		{ text: request, at: Date.now(), ...(said ? { answered: said.slice(0, ANSWERED_MAX) } : {}) },
	].slice(-OWNER_WORDS_KEPT);
	await setMeta(sql, accountId, botId, "owner_words", JSON.stringify(words));
}

export async function noteRoutineRequest(sql: Sql, accountId: string, botId: string, text: string): Promise<void> {
	await setMeta(sql, accountId, botId, "owner_request", text.slice(0, OWNER_TEXT_MAX));
	await setMeta(sql, accountId, botId, "owner_request_source", "routine");
}

export async function noteBotSaid(sql: Sql, accountId: string, botId: string, text: string): Promise<void> {
	await setMeta(sql, accountId, botId, "bot_said", text.slice(0, ANSWERED_MAX));
}

export async function ownerWords(sql: Sql, botId: string, now = Date.now()): Promise<OwnerWords> {
	const request = await meta(sql, botId, "owner_request");
	if (!request) return { earlier: [] };
	if ((await meta(sql, botId, "owner_request_source")) !== "owner") return { request, earlier: [] };
	const words = ownerWordList(await meta(sql, botId, "owner_words"));
	const latest = words.at(-1);
	if (!latest) return { request, earlier: [] };
	const earlier = words
		.slice(0, -1)
		.filter((word) => now - word.at <= OWNER_WORDS_WINDOW_MS)
		.slice(-EARLIER_SHOWN)
		.map((word) => word.text);
	return { request, earlier, ...(latest.answered ? { answered: latest.answered } : {}) };
}

const QUOTE_WINDOW_MS = 24 * 60 * 60 * 1000;

export async function latestOwnerWords(sql: Sql, botId: string): Promise<string | undefined> {
	return ownerWordList(await meta(sql, botId, "owner_words")).at(-1)?.text;
}

export async function ownerTexts(sql: Sql, botId: string, now = Date.now()): Promise<string[]> {
	return ownerWordList(await meta(sql, botId, "owner_words"))
		.filter((word) => now - word.at <= QUOTE_WINDOW_MS)
		.map((word) => word.text);
}

export async function ownerSpokeAt(sql: Sql, botId: string): Promise<number | undefined> {
	return ownerWordList(await meta(sql, botId, "owner_words")).at(-1)?.at;
}

function ownerWordList(stored: string | undefined): OwnerWord[] {
	try {
		const parsed = JSON.parse(stored || "[]") as unknown;
		return Array.isArray(parsed)
			? parsed.filter((word): word is OwnerWord => typeof word?.text === "string" && typeof word?.at === "number")
			: [];
	} catch {
		return [];
	}
}
