import { createPrivateKey } from "node:crypto";
import { OutcomeUnknown } from "@heygofer/core/actions";
import { neverConnected } from "@heygofer/core/web";

export interface GithubAppConfig {
	appId: string;
	privateKey: string;
	webhookSecret?: string;
	apiUrl?: string;
}

const b64url = (bytes: Uint8Array) =>
	btoa(String.fromCharCode(...bytes))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");

/**
 * The app's JWT (RS256), good for nine minutes. The private key may be PKCS#1, as GitHub hands it out ("BEGIN RSA
 * PRIVATE KEY"), or PKCS#8 ("BEGIN PRIVATE KEY"); Web Crypto takes only PKCS#8, so it is converted first.
 */
export async function appJwt(appId: string, privateKeyPem: string, now = Date.now()): Promise<string> {
	const der = new Uint8Array(createPrivateKey(privateKeyPem).export({ type: "pkcs8", format: "der" }));
	const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, [
		"sign",
	]);
	const seconds = Math.floor(now / 1000);
	const encode = (value: object) => b64url(new TextEncoder().encode(JSON.stringify(value)));
	const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iat: seconds - 60, exp: seconds + 540, iss: appId })}`;
	const signature = new Uint8Array(
		await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned)),
	);
	return `${unsigned}.${b64url(signature)}`;
}

export class GitHubRefused extends Error {
	constructor(message: string) {
		super(message);
		this.name = "GitHubRefused";
	}
}

export class GitHubBusy extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "GitHubBusy";
	}
}

const ANSWER_WAIT_MS = 30_000;

const reasonOf = (body: string): string => {
	try {
		const { message } = JSON.parse(body) as { message?: unknown };
		return typeof message === "string" ? message.slice(0, 300) : "";
	} catch {
		return "";
	}
};

const rateLimited = (response: Response, body: string) =>
	response.status === 429 ||
	(response.status === 403 &&
		(response.headers.has("retry-after") ||
			response.headers.get("x-ratelimit-remaining") === "0" ||
			/rate limit/i.test(reasonOf(body))));

const said = (response: Response, body: string) => `${response.status}${reasonOf(body) ? `: ${reasonOf(body)}` : ""}`;

async function askFirst(url: string, init: RequestInit): Promise<{ response: Response; body: string }> {
	try {
		const response = await fetch(url, { ...init, signal: AbortSignal.timeout(ANSWER_WAIT_MS) });
		const body = await response.text();
		if (response.status >= 500 || response.status === 408 || rateLimited(response, body))
			throw new GitHubBusy(`GitHub is busy (${said(response, body)}).`);
		return { response, body };
	} catch (error) {
		if (error instanceof GitHubBusy) throw error;
		throw new GitHubBusy("GitHub could not be reached.", { cause: error });
	}
}

export async function commentAsApp(
	app: GithubAppConfig,
	input: { repo: string; number: number; body: string },
	owns: (installationId: string) => Promise<boolean>,
): Promise<void> {
	const installation = await installationFor(app, input.repo, owns);
	const granted = await askFirst(`${apiOf(app)}/app/installations/${installation}/access_tokens`, {
		method: "POST",
		headers: await asApp(app),
	});
	if (!granted.response.ok)
		throw new GitHubRefused(`GitHub refused the installation token (${said(granted.response, granted.body)})`);
	const { token } = JSON.parse(granted.body) as { token: string };
	const post = (url: string | URL) =>
		fetch(url, {
			method: "POST",
			redirect: "manual",
			headers: { ...HEADERS, authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({ body: input.body }),
			signal: AbortSignal.timeout(ANSWER_WAIT_MS),
		}).catch((error: unknown) => {
			if (neverConnected(error)) throw new GitHubBusy("GitHub could not be reached.", { cause: error });
			throw new OutcomeUnknown("The connection to GitHub broke while the comment was being posted.", {
				cause: error,
			});
		});
	const first = `${apiOf(app)}/repos/${input.repo}/issues/${input.number}/comments`;
	let response = await post(first);
	const moved = () => response.status === 307 || response.status === 308;
	if (moved()) {
		await response.body?.cancel();
		const renamed = new URL(response.headers.get("location") ?? "", first);
		if (renamed.origin !== new URL(first).origin)
			throw new GitHubRefused(`GitHub pointed the comment to ${renamed.host}, so nothing was posted.`);
		response = await post(renamed);
		if (moved()) throw new GitHubRefused("GitHub redirected the comment twice, so nothing was posted.");
	}
	if (response.status === 201) return;
	if (response.status < 400)
		throw new OutcomeUnknown(`GitHub answered ${response.status} and did not say whether it posted the comment.`);
	const body = await response.text().catch(() => "");
	if (response.status >= 500 || response.status === 408)
		throw new OutcomeUnknown(`GitHub failed while posting the comment (${response.status})`);
	if (rateLimited(response, body)) throw new GitHubBusy(`GitHub is busy (${said(response, body)}).`);
	throw new GitHubRefused(`GitHub refused the comment (${said(response, body)})`);
}

const HEADERS = {
	accept: "application/vnd.github+json",
	"user-agent": "heygofer",
	"x-github-api-version": "2022-11-28",
};
const apiOf = (app: GithubAppConfig | undefined) => app?.apiUrl ?? "https://api.github.com";

async function asApp(app: GithubAppConfig | undefined): Promise<Record<string, string>> {
	if (!app) throw new GitHubRefused("The HeyGofer GitHub App is not set up on this server.");
	return { ...HEADERS, authorization: `Bearer ${await appJwt(app.appId, app.privateKey)}` };
}

let appPage: { at: number; url: string } | undefined;
export async function appUrl(app: GithubAppConfig | undefined): Promise<string | undefined> {
	if (!app) return undefined;
	if (appPage && Date.now() - appPage.at < 60 * 60_000) return appPage.url;
	const response = await fetch(`${apiOf(app)}/app`, { headers: await asApp(app) });
	if (!response.ok) return undefined;
	const { html_url } = (await response.json()) as { html_url: string };
	appPage = { at: Date.now(), url: html_url };
	return html_url;
}

export async function installationDetails(app: GithubAppConfig | undefined, id: string) {
	const response = await fetch(`${apiOf(app)}/app/installations/${id}`, { headers: await asApp(app) });
	if (!response.ok) return undefined;
	const body = (await response.json()) as {
		account?: { login?: string; type?: string };
		repository_selection?: string;
		html_url?: string;
	};
	const organization = body.account?.type === "Organization";
	const account = body.account?.login ?? "";
	return {
		id,
		account,
		organization,
		repositories: body.repository_selection === "all" ? ("all" as const) : ("selected" as const),
		manageUrl:
			body.html_url ??
			(organization
				? `https://github.com/organizations/${account}/settings/installations/${id}`
				: `https://github.com/settings/installations/${id}`),
	};
}

export async function userInstallations(app: GithubAppConfig | undefined, githubUserId: string): Promise<string[]> {
	if (!app) return [];
	const response = await fetch(`${apiOf(app)}/app/installations?per_page=100`, {
		headers: await asApp(app),
		signal: AbortSignal.timeout(10_000),
	});
	if (!response.ok) throw new Error(`GitHub did not list the installations (${response.status})`);
	const list = (await response.json()) as { id: number; account?: { id?: number; type?: string } }[];
	return list
		.filter((item) => item.account?.type === "User" && String(item.account.id) === githubUserId)
		.map((item) => String(item.id));
}

export async function installationFor(
	app: GithubAppConfig | undefined,
	repo: string,
	owns: (installationId: string) => Promise<boolean>,
): Promise<string> {
	const { response, body } = await askFirst(`${apiOf(app)}/repos/${repo}/installation`, { headers: await asApp(app) });
	const unreachable = new GitHubRefused(
		`This HeyGofer account has no GitHub App installation on ${repo}. The owner adds one in Settings > GitHub (Add GitHub App) and picks that repository. If it is there already, the person who installed it links their GitHub in Settings.`,
	);
	if (response.status === 404) throw unreachable;
	if (!response.ok) throw new GitHubRefused(`GitHub did not say who can reach ${repo} (${said(response, body)}).`);
	const { id } = JSON.parse(body) as { id: number };
	if (!(await owns(String(id)))) throw unreachable;
	return String(id);
}

export async function repoToken(
	app: GithubAppConfig | undefined,
	installationId: string,
	repo: string,
): Promise<string> {
	const response = await fetch(`${apiOf(app)}/app/installations/${installationId}/access_tokens`, {
		method: "POST",
		headers: { ...(await asApp(app)), "content-type": "application/json" },
		body: JSON.stringify({
			repositories: [repo.split("/")[1]],
			permissions: { contents: "write", pull_requests: "write", metadata: "read" },
		}),
	});
	if (response.status === 422)
		throw new GitHubRefused(
			"The HeyGofer GitHub App needs Contents and Pull requests write permission. The owner grants it in the app's settings.",
		);
	if (!response.ok) throw new GitHubRefused(`GitHub refused a token for ${repo} (${response.status}).`);
	return ((await response.json()) as { token: string }).token;
}

export async function defaultBranch(app: GithubAppConfig | undefined, token: string, repo: string): Promise<string> {
	const response = await fetch(`${apiOf(app)}/repos/${repo}`, {
		headers: { ...HEADERS, authorization: `Bearer ${token}` },
	});
	if (!response.ok) throw new GitHubRefused(`GitHub did not show ${repo} (${response.status}).`);
	return ((await response.json()) as { default_branch: string }).default_branch;
}

export async function openPullRequest(
	app: GithubAppConfig | undefined,
	token: string,
	repo: string,
	pull: { title: string; body: string; head: string; base: string },
): Promise<{ url: string; number: number }> {
	const response = await fetch(`${apiOf(app)}/repos/${repo}/pulls`, {
		method: "POST",
		headers: { ...HEADERS, authorization: `Bearer ${token}`, "content-type": "application/json" },
		body: JSON.stringify({ ...pull, maintainer_can_modify: true }),
	});
	if (!response.ok)
		throw new GitHubRefused(
			`GitHub refused the pull request (${response.status}): ${(await response.text()).slice(0, 300)}`,
		);
	const created = (await response.json()) as { html_url: string; number: number };
	return { url: created.html_url, number: created.number };
}
