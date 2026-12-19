import { generateKeyPairSync } from "node:crypto";
import { createServer, type Server } from "node:http";
import { testServerUrl } from "@heygofer/db/testing";
import type { GitHubSettings } from "@heygofer/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ApiHarness, browser, linkGitHub, openApiHarness, signInWithGitHub } from "./support/api-harness.ts";

const json = async <T>(response: Response) => (await response.json()) as T;

describe.skipIf(!testServerUrl)("GitHub App installations", () => {
	let harness: ApiHarness;
	let appApi: Server;
	let base = "";
	const asked: string[] = [];
	let owner = "";
	let down = false;
	let others = false;

	const githubUserId = async () => {
		const probe = browser(base);
		await probe.post("/__dev/session", { email: `${crypto.randomUUID()}@example.com` });
		await harness.database.query("DELETE FROM identities WHERE provider = 'github'");
		await linkGitHub(probe);
		const { rows } = await harness.database.query<{ subject: string }>("SELECT subject FROM identities WHERE provider = 'github'");
		await harness.database.query("DELETE FROM identities WHERE provider = 'github'");
		await harness.database.query("DELETE FROM source_control_installations");
		return rows[0]!.subject;
	};

	beforeAll(async () => {
		harness = await openApiHarness();
		appApi = createServer((request, response) => {
			const answer = (body: unknown) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
			asked.push(request.url ?? "");
			if (down && request.url?.startsWith("/app/installations?")) return response.writeHead(502).end();
			if (others && request.url?.startsWith("/app/installations?") && request.url.endsWith("&page=1")) return answer(Array.from({ length: 100 }, (_, i) => ({ id: i + 1, account: { id: 1, type: "User" } })));
			if (request.url?.startsWith("/app/installations?")) return answer([{ id: 9001, account: { id: Number(owner), type: "User", login: "ada-test" } }, { id: 9002, account: { id: 1, type: "User" } }]);
			if (request.url === "/app/installations/9001") return answer({ id: 9001, account: { login: "ada-test", type: "User", avatar_url: "" }, repository_selection: "all", html_url: "https://github.com/settings/installations/9001" });
			if (request.url === "/app") return answer({ html_url: "https://github.com/apps/knightcode-bots" });
			answer({});
		});
		await new Promise<void>((resolve) => appApi.listen(0, "127.0.0.1", resolve));
		const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
		const apiUrl = `http://127.0.0.1:${(appApi.address() as { port: number }).port}`;
		base = (await harness.start({ events: { githubApp: { appId: "4242", privateKey, webhookSecret: "secret", apiUrl } } })).base;
	}, 180_000);

	afterAll(async () => {
		await harness?.close();
		await new Promise((resolve) => appApi?.close(resolve));
	});

	const installed = async (accountId: string) =>
		(await harness.database.query<{ installation_id: string }>("SELECT installation_id FROM source_control_installations WHERE account_id = $1 ORDER BY installation_id", [accountId])).rows.map((row) => row.installation_id);

	it("claims the owner's installations when they link GitHub, and reading the settings only reads", async () => {
		owner = await githubUserId();
		const client = browser(base);
		const { accountId } = await json<{ accountId: string }>(await client.post("/__dev/session", { email: `${crypto.randomUUID()}@example.com` }));
		expect(await linkGitHub(client)).toBe("/settings/account");
		expect(await installed(accountId)).toEqual(["9001"]);
		asked.length = 0;
		const settings = await json<GitHubSettings>(await client.get("/api/settings/github"));
		expect(settings).toMatchObject({ githubLinked: true, installations: [expect.objectContaining({ id: "9001" })] });
		expect(asked.filter((url) => url.startsWith("/app/installations?"))).toEqual([]);
		await harness.database.query("DELETE FROM source_control_installations WHERE account_id = $1", [accountId]);
		await client.get("/api/settings/github");
		expect(await installed(accountId)).toEqual([]);
	});

	it("claims them when a new account is made by signing in with GitHub", async () => {
		await harness.database.query("DELETE FROM identities WHERE provider = 'github'");
		await harness.database.query("DELETE FROM source_control_installations");
		const client = browser(base);
		expect(await signInWithGitHub(client)).toBe("/handle?next=%2F");
		const { id } = await json<{ id: string }>(await client.get("/api/account"));
		expect(await installed(id)).toEqual(["9001"]);
		await harness.database.query("DELETE FROM source_control_installations");
		expect(await signInWithGitHub(browser(base))).toBe("/handle?next=%2F");
		expect(await installed(id)).toEqual(["9001"]);
	});
	it("finds an installation past the first hundred, and claims it when a link whose list failed is made again", async () => {
		await harness.database.query("DELETE FROM identities WHERE provider = 'github'");
		await harness.database.query("DELETE FROM source_control_installations");
		const client = browser(base);
		const { accountId } = await json<{ accountId: string }>(await client.post("/__dev/session", { email: `${crypto.randomUUID()}@example.com` }));
		others = true;
		down = true;
		expect(await linkGitHub(client)).toBe("/settings/account");
		expect(await installed(accountId)).toEqual([]);
		down = false;
		expect(await linkGitHub(client)).toBe("/settings/account");
		expect(await installed(accountId)).toEqual(["9001"]);
	});
});
