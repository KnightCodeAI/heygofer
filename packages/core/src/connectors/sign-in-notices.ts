import type { InboxItem } from "@heygofer/protocol";
import type { Sql } from "@heygofer/ports";
import { lockDoc, readDoc, updateDoc } from "../account/docs.ts";
import { Inbox } from "../inbox/inbox.ts";
import { type Connection, connectionNow } from "./connection.ts";

export const CONNECTIONS = "connections";
export const MAIN_LABEL = "Main";

type App = { id: string; name: string };

const noticeOf = (appId: string, connectionId?: string) =>
	connectionId ? `app:${appId}:${connectionId}` : `app:${appId}`;

const eventNotice = (key: string) => `app-events:${key}`;

export class NoticeWork {
	readonly changed: InboxItem[] = [];
	readonly #sql: Sql;
	readonly #accountId: string;
	readonly #inbox: Inbox;

	constructor(sql: Sql, accountId: string) {
		this.#sql = sql;
		this.#accountId = accountId;
		this.#inbox = new Inbox(sql, accountId);
	}

	async close(appId: string, connectionId?: string): Promise<void> {
		this.changed.push(...(await this.#inbox.closeEntries([noticeOf(appId, connectionId)])));
	}

	async closeAll(appId: string): Promise<void> {
		const { rows } = await this.#sql.query<{ entry_id: string }>(
			"SELECT DISTINCT entry_id FROM inbox_items WHERE NOT done AND (entry_id = $1 OR starts_with(entry_id, $1 || ':'))",
			[noticeOf(appId)],
		);
		this.changed.push(...(await this.#inbox.closeEntries(rows.map((row) => row.entry_id))));
	}

	async #file(app: App, detail: string, account?: string, connectionId?: string): Promise<void> {
		const item = await this.#inbox.addOnce({
			kind: "review",
			botId: "account",
			title: account ? `Reconnect ${app.name}: ${account}` : `Reconnect ${app.name}`,
			detail,
			entryId: noticeOf(app.id, connectionId),
		});
		if (item) this.changed.push(item);
	}

	async eventOff(appId: string, slug: string | undefined, title: string): Promise<void> {
		const item = await this.#inbox.addOnce({
			kind: "review",
			botId: "account",
			title: `${title} was turned off`,
			detail:
				"Composio stopped sending this event, so routines that start on it will not run. Save one of those routines again to turn it back on.",
			entryId: eventNotice(slug ? `${appId.toLowerCase()}:${slug}` : appId.toLowerCase()),
		});
		if (item) this.changed.push(item);
	}

	async eventsOn(keys: readonly string[]): Promise<void> {
		if (keys.length === 0) return;
		const apps = keys.map((key) => key.split(":")[0]!);
		this.changed.push(...(await this.#inbox.closeEntries([...new Set([...keys, ...apps])].map(eventNotice))));
	}

	#connections(): Promise<Record<string, Connection>> {
		return readDoc(this.#sql, this.#accountId, CONNECTIONS, () => ({}) as Record<string, Connection>);
	}

	async serverRefused(appId: string, name: () => Promise<string>): Promise<void> {
		if ((await this.#connections())[appId]?.status === "connected")
			await this.#file({ id: appId, name: await name() }, `Its sign-in ended. ${UNTIL}`);
	}

	async appEnded(app: App, connectionId?: string): Promise<void> {
		await lockDoc(this.#sql, this.#accountId, CONNECTIONS);
		const { rows } = await this.#sql.query<{ id: string; extra: boolean; label: string | null; approved: boolean }>(
			"SELECT connected_account_id AS id, extra, label, approved FROM integration_accounts WHERE app_id = $1 ORDER BY seq FOR UPDATE",
			[app.id],
		);
		const extra = rows.find((row) => row.extra && row.id === connectionId);
		if (extra) {
			await this.#sql.query("UPDATE integration_accounts SET status = 'reconnect' WHERE connected_account_id = $1", [
				extra.id,
			]);
			const label = extra.label ?? "Another account";
			return this.#file(
				app,
				`The sign-in of the ${app.name} account "${label}" ended, so bots cannot use that account. Remove it and add it again. Your other ${app.name} accounts still work.`,
				label,
				extra.id,
			);
		}
		const main = rows.findLast((row) => !row.extra && row.approved);
		const status = (await this.#connections())[app.id]?.status;
		if (!main || !status || (connectionId ? main.id !== connectionId : status === "connected")) return;
		if (status === "connected")
			await updateDoc(
				this.#sql,
				this.#accountId,
				CONNECTIONS,
				() => ({}) as Record<string, Connection>,
				(connections) => {
					if (connections[app.id]) connections[app.id] = connectionNow(connections[app.id], "reconnect");
				},
			);
		const label = main.label ?? (rows.some((row) => row.extra) ? MAIN_LABEL : undefined);
		await this.#file(
			app,
			`${label ? `The sign-in of its main account "${label}" ended.` : "Its sign-in ended."} ${UNTIL}`,
			label,
		);
	}
}

export function tellInbox(
	onInbox: ((accountId: string, item: InboxItem) => Promise<void>) | undefined,
	accountId: string,
	{ changed }: NoticeWork,
): void {
	for (const item of changed)
		void onInbox?.(accountId, item).catch((error: unknown) =>
			console.error("app notices: an open Inbox was not refreshed", error),
		);
}

const UNTIL =
	"Until you connect it again, bots cannot use it, and routines that read it or start on its events miss their work.";
