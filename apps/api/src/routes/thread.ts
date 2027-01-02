import { noteInput, publicOnlyFetch, queueInput, releaseTakeover, resolveInboxItem, undoOwnSettings, wakeBot } from "@heygofer/adapters";
import { AccountState } from "@heygofer/core/account";
import { expireApprovals } from "@heygofer/core/approvals";
import type { Principal } from "@heygofer/core/auth";
import { botEntity, meta, ownedBot, setMeta } from "@heygofer/core/bots";
import { cardsEnded } from "@heygofer/core/channels";
import { metaSavedSteps, readSavedSteps, savedStepsEntity } from "@heygofer/core/computers";
import { guardedFetch } from "@heygofer/core/web";
import { SkillLibrary, Teaching } from "@heygofer/core/skills";
import {
	cardAnswerNote,
	decodeEntities,
	hostEntries,
	hostEntry,
	patchCard,
	toggleReaction,
} from "@heygofer/core/threads";
import { forgetAllTaskSecrets, keepForTask, vaultList, vaultPut } from "@heygofer/core/vault";
import { appendAccountEvent, publish, topics } from "@heygofer/db";
import { type Card, type PinnedMessage, PINS_MAX, previewLine } from "@heygofer/protocol";
import type { Sql } from "@heygofer/ports";
import { type Handlers, HttpError, type RouteDependencies } from "./index.ts";

async function readPins(sql: Sql, botId: string): Promise<PinnedMessage[]> {
	try {
		const pins = JSON.parse((await meta(sql, botId, "pins")) || "[]") as unknown;
		return Array.isArray(pins) ? (pins as PinnedMessage[]) : [];
	} catch {
		return [];
	}
}

export const THREAD_HANDLERS: Handlers = {
	listPins: async (deps, principal, { botId }) => ({ pins: await inBot(deps, principal, botId, (sql) => readPins(sql, botId)) }),
	listSavedSteps: async (deps, principal, { botId }) => ({
		savedSteps: (await inBot(deps, principal, botId, (sql) => readSavedSteps(sql, botId))).map(savedStepsEntity),
	}),
	pointOnScreen: async (deps, principal, { botId, x, y }) => {
		await inBot(deps, principal, botId, async () => undefined);
		const found = await deps.pointAt(principal.accountId, botId, x, y);
		return {
			...(found.url ? { url: found.url } : {}),
			...(found.title ? { title: found.title } : {}),
			...(found.element ? { element: found.element } : {}),
			...(found.error || !found.element ? { reason: found.error ?? "Nothing on the page is there." } : {}),
		};
	},
	stopTabRecording: async (deps, principal, { botId }) => {
		await inBot(deps, principal, botId, async () => undefined);
		await deps.finishRecording(principal.accountId, botId);
		return { ok: true };
	},
	deleteSavedSteps: async (deps, principal, { botId, id }) => {
		const gone = await inBot(deps, principal, botId, (sql) =>
			metaSavedSteps((work) => work(sql), principal.accountId, botId).forget(id),
		);
		if (!gone) throw new HttpError(404, "not_found", "Those saved steps are gone.");
		return { ok: true };
	},
	pinMessage: async (deps, principal, { botId, entryId, text, mine, from, at }) => ({
		pins: await inBot(deps, principal, botId, async (sql) => {
			const pin: PinnedMessage = { entryId, text: previewLine(text, 300), mine, ...(from ? { from } : {}), at, pinnedAt: Date.now() };
			const pins = [pin, ...(await readPins(sql, botId)).filter((entry) => entry.entryId !== entryId)].slice(0, PINS_MAX);
			await setMeta(sql, principal.accountId, botId, "pins", JSON.stringify(pins));
			return pins;
		}),
	}),
	unpinMessage: async (deps, principal, { botId, entryId }) => ({
		pins: await inBot(deps, principal, botId, async (sql) => {
			const pins = (await readPins(sql, botId)).filter((entry) => entry.entryId !== entryId);
			await setMeta(sql, principal.accountId, botId, "pins", JSON.stringify(pins));
			return pins;
		}),
	}),
	react: async (deps, principal, { botId, entryId, emoji }) => {
		await inBot(deps, principal, botId, async (sql) => {
			const reactions = JSON.parse((await meta(sql, botId, "reactions")) || "{}");
			await setMeta(sql, principal.accountId, botId, "reactions", JSON.stringify(toggleReaction(reactions, entryId, emoji)));
		});
		await deps.cardsChanged(principal.accountId, botId);
		return { ok: true };
	},
	clearConversation: async (deps, principal, { botId }) => {
		const { approvals, cards } = await inBot(deps, principal, botId, async (sql) => {
			if ((await meta(sql, botId, "status")) === "working")
				throw new HttpError(409, "busy", "The bot is working. Stop it first, then clear the chat.");
			const approvals = await expireApprovals(sql, botId, "now");
			const cards = (await hostEntries(sql, botId)).filter((entry) => entry.kind === "card").map((entry) => entry.id);
			await cardsEnded(sql, botId, [...approvals, ...cards]);
			await forgetAllTaskSecrets(sql, principal.accountId, botId);
			await setMeta(sql, principal.accountId, botId, "cleared_at", String(Date.now()));
			await setMeta(sql, principal.accountId, botId, "last_preview", "");
			await new AccountState(sql, principal.accountId).setBotFlags(botId, { unread: 0 });
			await setMeta(sql, principal.accountId, botId, "pins", "[]");
			await queueInput(sql, principal.accountId, botId, { kind: "clear", requestId: `clear:${crypto.randomUUID()}` });
			return { approvals, cards };
		});
		for (const approvalId of approvals) await resolveInboxItem(deps.inbox, principal.accountId, { approvalId });
		for (const entryId of cards) await resolveInboxItem(deps.inbox, principal.accountId, { entryId });
		await releaseTakeover(deps.computerRoutes.config, deps.database, principal.accountId, botId);
		await publish(deps.pool, { topic: topics.botWork(botId) });
		await deps.cardsChanged(principal.accountId, botId);
		await botChanged(deps, principal, botId);
		return { ok: true };
	},
	discardSkillDraft: async (deps, principal, { botId, entryId }) => {
		await answerCard(deps, principal, botId, entryId, (card) => {
			if (card.type !== "skill-draft") return undefined;
			if (card.state === "saved") throw new HttpError(409, "conflict", "This draft was already saved.");
			return { ...card, state: "discarded" };
		});
		await inBot(deps, principal, botId, (sql) => new Teaching(sql, principal.accountId, botId).forgetDrafted());
		return { ok: true };
	},
	saveSkillDraft: async (deps, principal, { botId, entryId, ...draft }) => {
		const skill = await inBot(deps, principal, botId, async (sql) => {
			const card = await cardOf(sql, botId, entryId);
			if (card.type !== "skill-draft") throw new HttpError(400, "invalid", "that card is not a skill draft");
			if (card.state !== "draft") throw new HttpError(409, "conflict", `This draft was already ${card.state}.`);
			const library = new SkillLibrary(sql, principal.accountId);
			const target = card.proposed?.updates ? await library.get(card.proposed.updates) : undefined;
			const saved =
				target?.scope === "bot" && target.botId === botId
					? await library.update(target.id, draft)
					: await library.add({ ...draft, scope: "bot", botId });
			await patchCard(sql, botId, entryId, () => ({ ...card, state: "saved" }));
			await new Teaching(sql, principal.accountId, botId).forgetDrafted();
			return saved;
		});
		await deps.cardsChanged(principal.accountId, botId);
		return skill;
	},
	answerSecretRequest: async (deps, principal, { botId, entryId, value, username, once, savedId, myself }) => {
		const tell = (sql: Sql, note: string) => queueInput(sql, principal.accountId, botId, noteInput(cardAnswerNote(note), `secret:${entryId}`));
		const answered = await inBot(deps, principal, botId, async (sql) => {
			const card = await cardOf(sql, botId, entryId);
			if (card.type !== "secret-request") throw new HttpError(400, "invalid", "that card does not request a secret");
			if (card.state !== "open") {
				if (!value) return false;
				throw new HttpError(409, "conflict", `This was already answered.${card.state === "saved" ? " Your first answer counts. If it was wrong, change it in Settings, Vault." : ""}`);
			}
			if (myself) {
				await patchCard(sql, botId, entryId, () => ({ ...card, state: "myself" }));
				await tell(sql, `The owner will sign in to ${card.origin} on your screen themselves. Ask them to take control with request_takeover now, saying the sign-in is theirs to do, and go on once they hand it back.`);
				return true;
			}
			if (savedId) {
				const login = card.saved?.find((offered) => offered.id === savedId);
				const item = login && (await vaultList(sql)).find((candidate) => candidate.id === savedId && candidate.kind === "login");
				if (!login || !item) throw new HttpError(400, "invalid", "that login is not offered here");
				await patchCard(sql, botId, entryId, () => ({ ...card, state: "chosen", chose: item.name }));
				await tell(
					sql,
					`The owner chose the saved login "${item.name}" for ${card.origin}: vault item ${item.id}${item.fields ? `, fields ${item.fields.join(", ")}` : ""}. Fill it with browser_act (vaultItem and field); you never see its values.`,
				);
				return true;
			}
			const forTask = once || card.kind === "code";
			let saved: { id: string } | undefined;
			if (value) {
				const kind = card.kind === "code" ? "login" : card.kind;
				const sealed =
					card.kind === "login" ? JSON.stringify({ username: username ?? "", password: value }) : card.kind === "code" ? JSON.stringify({ code: value }) : value;
				saved = await vaultPut(sql, deps.kek, principal.accountId, {
					kind,
					name: card.name,
					origin: card.origin,
					value: sealed,
				} as Parameters<typeof vaultPut>[3], deps.devVaultOrigins);
				if (forTask) await keepForTask(sql, principal.accountId, botId, saved.id);
			}
			await patchCard(sql, botId, entryId, () => ({ ...card, state: !value ? "dismissed" : forTask ? "once" : "saved" }));
			const note = !value
				? `The owner chose not to add ${card.name}. Go on without it, or tell them what you could not do.`
				: card.kind === "code"
					? `The owner gave the code for ${card.origin}: fill it with browser_act, vaultItem ${saved!.id} and field "code" (you never see it). It is deleted when this task ends.`
					: card.kind === "login"
						? `The owner added the login ${card.name} for ${card.origin}: vault item ${saved!.id}, fields username and password${forTask ? ", for this task only" : ""}. Fill both with browser_act (vaultItem and field); you never see them.`
						: `The owner added ${card.name} (${card.kind}, ${card.origin}) to the vault${forTask ? "; it is for this task only and is deleted when the task ends" : ""}. Use it now.`;
			await tell(sql, note);
			return true;
		});
		if (!answered) {
			await deps.cardsChanged(principal.accountId, botId);
			return { ok: true };
		}
		await resolveInboxItem(deps.inbox, principal.accountId, { entryId });
		await deps.cardsChanged(principal.accountId, botId);
		wakeBot(deps.pool, deps.routineRoutes.config.runner(), principal.accountId, botId);
		return { ok: true };
	},
	undoSettingsChange: async (deps, principal, { botId, entryId }) => {
		await undoOwnSettings(
			{ pool: deps.pool, database: deps.database, models: deps.models, kek: deps.kek },
			principal.accountId,
			botId,
			async (sql) => {
				await ownedBot(sql, botId);
				const card = await cardOf(sql, botId, entryId);
				if (card.type !== "settings-change") throw new HttpError(400, "invalid", "that card is not a settings change");
				if (card.undone) return undefined;
				if (card.change === undefined) throw new HttpError(409, "conflict", "This card is from before an update of HeyGofer, so it cannot undo. Change it in the bot's settings.");
				await patchCard(sql, botId, entryId, () => ({ ...card, undone: true }));
				return card.change;
			},
		);
		await deps.cardsChanged(principal.accountId, botId);
		return deps.database.account(principal.accountId, (sql) => botEntity(sql, principal.accountId, botId));
	},
	linkPreview: async (_deps, _principal, { url }) => {
		let host: string;
		try {
			host = new URL(url).host;
		} catch {
			throw new HttpError(400, "invalid", "not a URL");
		}
		try {
			const response = await guardedFetch(url, { headers: { accept: "text/html" } }, { allowPrivate: [], fetch: publicOnlyFetch() });
			const html = (await response.text()).slice(0, 200_000);
			const metaTag = (name: string) =>
				new RegExp(`<meta[^>]+(?:property|name)=["']${name}["'][^>]+content=["']([^"']*)["']`, "i").exec(html)?.[1];
			const rawTitle = metaTag("og:title") ?? /<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1]?.trim();
			const rawDescription = metaTag("og:description") ?? metaTag("description");
			const title = rawTitle && decodeEntities(rawTitle);
			const description = rawDescription && decodeEntities(rawDescription);
			return { ...(title ? { title } : {}), site: host, ...(description ? { description } : {}) };
		} catch {
			return { site: host };
		}
	},
};

const inBot = <T>(deps: RouteDependencies, principal: Principal, botId: string, work: (sql: Sql) => Promise<T>) =>
	deps.database.account(principal.accountId, async (sql) => {
		await ownedBot(sql, botId);
		return work(sql);
	});

async function cardOf(sql: Sql, botId: string, entryId: string): Promise<Card> {
	const entry = await hostEntry(sql, botId, entryId, true);
	if (entry?.kind !== "card") throw new HttpError(404, "not_found", `no card ${entryId}`);
	return entry.card;
}

async function answerCard(
	deps: RouteDependencies,
	principal: Principal,
	botId: string,
	entryId: string,
	change: (card: Card) => Card | undefined,
): Promise<void> {
	await inBot(deps, principal, botId, async (sql) => {
		if (!change(await cardOf(sql, botId, entryId))) throw new HttpError(400, "invalid", "that card takes no such answer");
		await patchCard(sql, botId, entryId, change);
	});
	await deps.cardsChanged(principal.accountId, botId);
}

async function botChanged(deps: RouteDependencies, principal: Principal, botId: string): Promise<void> {
	const bot = await deps.database.account(principal.accountId, (sql) => botEntity(sql, principal.accountId, botId));
	await appendAccountEvent(deps.pool, principal.accountId, { kind: "bot", bot });
}
