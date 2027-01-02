import { beginPasskey, finishPasskey, searchChats } from "@heygofer/adapters";
import { SettingsStore } from "@heygofer/core/bots";
import { listGroups } from "@heygofer/core/groups";
import { PageStore } from "@heygofer/core/pages";
import { SkillLibrary } from "@heygofer/core/skills";
import type { SearchHit } from "@heygofer/protocol";
import { type Handlers, HttpError } from "./index.ts";

export const ACCOUNT_HANDLERS: Handlers = {
	beginPasskey: async (deps, principal) => ({ options: await beginPasskey(deps.database, deps.appOrigin, principal.accountId) }),
	addPasskey: async (deps, principal, { name, response }) => {
		const accountId = await finishPasskey(deps.database, deps.appOrigin, response);
		if (accountId !== principal.accountId) throw new HttpError(400, "passkey_refused", "the passkey could not be verified");
		const id = (response as { id: string }).id;
		const row = await deps.database.account(principal.accountId, async (sql) =>
			(
				await sql.query<{ id: string; created_at: string }>(
					"UPDATE passkeys SET name = $1 WHERE id = $2 RETURNING id, created_at",
					[name, id],
				)
			).rows[0],
		);
		if (!row) throw new HttpError(400, "passkey_refused", "the passkey belongs to another account");
		return { id: row.id, name, createdAt: Number(row.created_at) };
	},
	deletePasskey: async (deps, principal, { id }) => {
		await deps.database.account(principal.accountId, (sql) => sql.query("DELETE FROM passkeys WHERE id = $1", [id]));
		return { ok: true };
	},
	search: async (deps, principal, { q }, signal) => {
		const accountId = principal.accountId;
		const needle = q.toLowerCase();
		const hits: SearchHit[] = [];
		const bots = await deps.database.account(accountId, async (sql) => {
			const ids = (await sql.query<{ id: string }>("SELECT id FROM bots ORDER BY created_at")).rows.map((row) => row.id);
			return Promise.all(ids.map(async (id) => ({ id, settings: await new SettingsStore(sql, accountId, id).read() })));
		});
		for (const { id, settings } of bots)
			if (settings.name.toLowerCase().includes(needle))
				hits.push({ kind: "bot", id, botId: id, title: settings.name, snippet: settings.purpose });
		const groups = await deps.database.account(accountId, (sql) => listGroups(sql, accountId));
		for (const group of groups)
			if (group.name.toLowerCase().includes(needle)) hits.push({ kind: "group", id: group.id, groupId: group.id, title: group.name });
		await deps.database.account(accountId, async (sql) => {
			for (const page of await new PageStore(sql, accountId).list(needle)) hits.push({ kind: "page", id: page.id, title: page.title });
			for (const skill of await new SkillLibrary(sql, accountId).list({ q: needle }))
				hits.push({ kind: "skill", id: skill.id, title: skill.name, snippet: skill.description });
		});
		const said = await searchChats(deps.database, accountId, q, {
			bots: new Map(bots.map(({ id, settings }) => [id, settings.name])),
			groups: new Map(groups.map((group) => [group.id, group.name])),
		}, signal).catch((error: unknown) => {
			if (!signal?.aborted) console.error("search: messages", error);
			return undefined;
		});
		if (!said) return { hits, messagesSearched: "none" };
		return {
			hits: [...hits, ...said.hits],
			...(said.more ? { moreMessages: true } : {}),
			...(said.noWord ? { messagesSearched: "no-word" } : said.late ? { messagesSearched: "part" } : {}),
		};
	},
};
