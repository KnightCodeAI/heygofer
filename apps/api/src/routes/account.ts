import { beginPasskey, finishPasskey } from "@heygofer/adapters";
import { SettingsStore } from "@heygofer/core/bots";
import { PageStore } from "@heygofer/core/pages";
import { SkillLibrary } from "@heygofer/core/skills";
import { viewOfFrames } from "@heygofer/core/threads";
import { framesSince } from "@heygofer/db";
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
	search: async (deps, principal, { q }) => {
		const accountId = principal.accountId;
		const needle = q.toLowerCase();
		const hits: SearchHit[] = [];
		const bots = await deps.database.account(accountId, async (sql) => {
			const ids = (await sql.query<{ id: string }>("SELECT id FROM bots ORDER BY created_at")).rows.map((row) => row.id);
			const read = [];
			for (const id of ids) read.push({ id, settings: await new SettingsStore(sql, accountId, id).read() });
			return read;
		});
		for (const { id, settings } of bots) {
			if (settings.name.toLowerCase().includes(needle))
				hits.push({ kind: "bot", id, botId: id, title: settings.name, snippet: settings.purpose });
			for (const entry of viewOfFrames(await framesSince(deps.pool, accountId, id, undefined)).entries)
				if (entry.kind === "message" && entry.text.toLowerCase().includes(needle))
					hits.push({ kind: "message", id: entry.id, botId: id, title: settings.name, snippet: entry.text.slice(0, 140) });
		}
		await deps.database.account(accountId, async (sql) => {
			for (const page of await new PageStore(sql, accountId).list(needle)) hits.push({ kind: "page", id: page.id, title: page.title });
			for (const skill of await new SkillLibrary(sql, accountId).list({ q: needle }))
				hits.push({ kind: "skill", id: skill.id, title: skill.name, snippet: skill.description });
		});
		return { hits };
	},
};
