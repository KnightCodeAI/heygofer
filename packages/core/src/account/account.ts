import { type Account, KEPT_OUT_MAX, keptOutAppName, type Onboarding } from "@heygofer/protocol";
import type { Sql } from "@heygofer/ports";
import { capLimits } from "./cap-limits.ts";
import { readDoc, updateDoc } from "./docs.ts";
import { AccountState, type Profile } from "./state.ts";

export const ONBOARDING = ["providers", "bot", "app", "approvals", "chat-app"] as const;

export async function readAccount(sql: Sql, accountId: string): Promise<Account> {
	const { rows } = await sql.query<{
		id: string;
		name: string | null;
		email: string | null;
		workspace_id: string | null;
		created_at: string;
	}>("SELECT id, name, email, workspace_id, created_at FROM accounts WHERE id = $1", [accountId]);
	const row = rows[0];
	const handle = (await sql.query<{ handle: string }>("SELECT handle FROM handles WHERE account_id = $1", [accountId]))
		.rows[0];
	const profile = await new AccountState(sql, accountId).profile();
	const plan = await readDoc<string>(sql, accountId, "plan", () => "none");
	return {
		id: accountId,
		workspaceId: row?.workspace_id ?? accountId,
		name: profile.name ?? row?.name ?? "",
		...(row?.email ? { email: row.email } : {}),
		...(handle ? { handle: handle.handle } : {}),
		timeZone: profile.timeZone,
		plan: (plan === "trialing" ? "trial" : plan) as Account["plan"],
		...(profile.defaultModel ? { defaultModel: profile.defaultModel } : {}),
		helperModels: profile.helperModels,
		favoriteModels: profile.favoriteModels ?? [],
		...(profile.keptOutApps?.length ? { keptOutApps: profile.keptOutApps } : {}),
		...(profile.usageCaps ? { usageCaps: profile.usageCaps } : {}),
		...(profile.talkingStyle ? { talkingStyle: profile.talkingStyle } : {}),
		...(profile.quickUpdates !== undefined ? { quickUpdates: profile.quickUpdates } : {}),
		...(profile.routinesInChat !== undefined ? { routinesInChat: profile.routinesInChat } : {}),
		createdAt: Number(row?.created_at ?? 0),
	};
}

export async function updateAccount(
	sql: Sql,
	accountId: string,
	patch: Partial<
		Pick<
			Account,
			| "name"
			| "timeZone"
			| "defaultModel"
			| "helperModels"
			| "favoriteModels"
			| "keptOutApps"
			| "usageCaps"
			| "talkingStyle"
			| "quickUpdates"
			| "routinesInChat"
		>
	>,
): Promise<Account> {
	const { favoriteModels, keptOutApps, usageCaps, ...rest } = patch;
	const seen = new Set<string>();
	const unique = favoriteModels?.filter(({ provider, modelId }) => {
		const key = JSON.stringify([provider, modelId]);
		return !seen.has(key) && Boolean(seen.add(key));
	});
	const change: Partial<Profile> = {
		...rest,
		...(unique ? { favoriteModels: unique.map(({ provider, modelId }) => ({ provider, modelId })) } : {}),
		...(keptOutApps ? { keptOutApps: keptOutList(keptOutApps) } : {}),
		...(usageCaps
			? {
					usageCaps: {
						account: capLimits(usageCaps.account),
						...(usageCaps.stops === "everything" ? { stops: "everything" as const } : {}),
					},
				}
			: {}),
	};
	await new AccountState(sql, accountId).updateProfile(change);
	return readAccount(sql, accountId);
}

export function keptOutList(names: readonly string[]): string[] {
	const kept = names.map(keptOutAppName).filter((name): name is string => name !== undefined);
	return [...new Set(kept)].slice(0, KEPT_OUT_MAX);
}

export async function onboarding(sql: Sql, accountId: string): Promise<Onboarding> {
	const done = await readDoc(sql, accountId, "onboarding", () => ({}) as Record<string, boolean>);
	return { items: ONBOARDING.map((id) => ({ id, done: done[id] === true })) };
}

export async function markOnboarding(sql: Sql, accountId: string, id: (typeof ONBOARDING)[number]): Promise<void> {
	await updateDoc(
		sql,
		accountId,
		"onboarding",
		() => ({}) as Record<string, boolean>,
		(done) => {
			done[id] = true;
		},
	);
}

export const caughtUpAt = (sql: Sql, accountId: string): Promise<number | undefined> =>
	readDoc<number | undefined>(sql, accountId, "last_activity", () => undefined);

export async function markCaughtUp(sql: Sql, accountId: string, until: number): Promise<void> {
	await updateDoc(
		sql,
		accountId,
		"last_activity",
		() => 0,
		(seen) => Math.max(seen, Math.min(until, Date.now())),
	);
}
