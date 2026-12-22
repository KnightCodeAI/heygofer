import { appUrl, type GithubAppConfig, installationDetails, userInstallation } from "@heygofer/adapters/providers/source-control/github";
import type { Database } from "@heygofer/ports";
import type { Principal } from "@heygofer/core/auth";
import type { GitHubSettings } from "@heygofer/protocol";
import type { Handlers, RouteDependencies } from "./index.ts";

export interface GitHubRoutes {
	app?: GithubAppConfig;
}

async function githubSettings(deps: RouteDependencies, principal: Principal): Promise<GitHubSettings> {
	const { accountId } = principal;
	const app = deps.githubRoutes.app;
	const { subjects, installations } = await deps.database.account(accountId, async (sql) => ({
		subjects: (await sql.query<{ subject: string }>("SELECT subject FROM identities WHERE provider = 'github'")).rows.map((row) => row.subject),
		installations: (await sql.query<{ installation_id: string }>("SELECT installation_id FROM source_control_installations")).rows,
	}));
	const details = await Promise.all(installations.map((row) => installationDetails(app, row.installation_id).catch(() => undefined)));
	const page = await appUrl(app).catch(() => undefined);
	return {
		...(page ? { installUrl: `${page}/installations/new` } : {}),
		githubLinked: subjects.length > 0,
		installations: details.filter((item): item is NonNullable<typeof item> => item !== undefined),
	};
}

export const GITHUB_HANDLERS: Handlers = {
	getGitHubSettings: async (deps, principal) => githubSettings(deps, principal),
};

export async function claimInstallation(database: Database, app: GithubAppConfig | undefined, accountId: string, user: { id: string; login: string }): Promise<void> {
	if (!app) return;
	const id = await userInstallation(app, user);
	if (id === undefined) return;
	await database.account(accountId, async (sql) => {
		await sql.query("INSERT INTO source_control_installations (installation_id, account_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [id, accountId]);
	});
}
