import type { Database } from "@heygofer/ports";
import { randomToken, sha256 } from "../auth/util.ts";

export interface AppSignIn {
	connectionId: string;
	accountId: string;
	appId: string;
	extra: boolean;
	approved: boolean;
}

export async function newAppSignIn(appOrigin: string): Promise<{ callbackUrl: string; stateHash: string }> {
	const state = randomToken();
	return { callbackUrl: `${appOrigin}/api/apps/callback/${state}`, stateHash: await sha256(state) };
}

export async function appSignIn(database: Database, state: string): Promise<AppSignIn | undefined> {
	const hash = await sha256(state);
	const { rows } = await database.system("app sign-in: read by state", (sql) =>
		sql.query<{ connected_account_id: string; account_id: string; app_id: string; extra: boolean; approved: boolean }>(
			"SELECT connected_account_id, account_id, app_id, extra, approved FROM integration_accounts WHERE state_hash = $1 AND state_until > now()",
			[hash],
		),
	);
	const row = rows[0];
	return (
		row && {
			connectionId: row.connected_account_id,
			accountId: row.account_id,
			appId: row.app_id,
			extra: row.extra,
			approved: row.approved,
		}
	);
}
