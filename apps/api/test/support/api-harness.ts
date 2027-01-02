import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { applyImmutable, type Op } from "@knightcode/chord/delta";
import { type ConversationView, matchRoute, wrongAnswer } from "@heygofer/protocol";
import { openDatabase, openFanout, type Fanout } from "@heygofer/db";
import { createTestDatabase, type TestDatabase } from "@heygofer/db/testing";
import { jobQueueTemplateVariant, migrateJobQueue, openJobAdder, type JobAdder } from "@heygofer/adapters/providers/jobs/graphile";
import { memoryObjectStorage } from "@heygofer/adapters/testing";
import { hmacHex } from "@heygofer/core/auth";
import { importKek } from "@heygofer/core/vault";
import type { WriteAdapter } from "@heygofer/core/actions";
import type { Signups } from "@heygofer/core/auth";
import { createEmulator, type Emulator } from "emulate";
import pg from "pg";
import { expect, onTestFinished, TestRunner } from "vitest";
import { WebSocket } from "ws";
import { type ChannelSettings, type ConnectorSettings, connectorSettingsFrom, type EventSettings, publicOnlyFetch, type PushKeys } from "@heygofer/adapters";
import type { ApiComposition } from "../../src/composition.ts";
import { type ApiServer, startApi } from "../../src/server.ts";
import { FAKE_MODELS, type Reply, startFakeModelServer } from "./fake-model-server.ts";

export const GITHUB = { clientId: "kb-node-github", clientSecret: "kb-node-github-secret" };
const SECRET = "slice-session-secret";
const TEST_ENCRYPTION_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

type Query = (...args: unknown[]) => unknown;

const overlapping: string[] = [];
const askOne = pg.Client.prototype.query as Query;
const open = new WeakMap<object, number>();

pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
	const answer = askOne.apply(this, args);
	if (!(answer instanceof Promise)) return answer;
	const before = open.get(this) ?? 0;
	if (before > 0) overlapping.push(String(new Error(JSON.stringify(args[0])).stack));
	open.set(this, before + 1);
	const done = () => void open.set(this, open.get(this)! - 1);
	answer.then(done, done);
	return answer;
} as never;

export function expectOneQueryAtATime(): void {
	const found = overlapping.splice(0);
	if (found.length > 0)
		throw new Error(`A database connection got a query before its last one was answered (${found.length} times). Await each query of one \`sql\` in turn, not in Promise.all. The first:\n${found[0]}`);
}

export type FakeModels = Awaited<ReturnType<typeof startFakeModelServer>>;

export interface ApiHarness {
	database: TestDatabase & {
		query<R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values?: unknown[]): Promise<pg.QueryResult<R>>;
	};
	github: Emulator;
	models: FakeModels;
	storage: ReturnType<typeof memoryObjectStorage>;
	origin: string;
	processes: { api: ApiServer; composition: ApiComposition }[];
	start(options?: {
		idleMs?: number;
		leaseTtlMs?: number;
		sessionRecheckMs?: number;
		imessageAnswerMs?: number;
		modelUrl?: string;
		vision?: boolean;
		modelCost?: { input: number; output: number };
		devVaultOrigins?: string[];
		adapters?: ReadonlyMap<string, WriteAdapter>;
		connectors?: Partial<ConnectorSettings>;
		channels?: Partial<ChannelSettings>;
		events?: EventSettings;
		push?: PushKeys;
		stripe?: ApiComposition["stripe"];
		computerProvider?: ApiComposition["computerProvider"];
		signups?: Signups;
		oauthFetch?: typeof fetch;
		transcribeUrl?: string;
	}): Promise<{ api: ApiServer; composition: ApiComposition; base: string }>;
	script(replies: Reply[], url?: string, reset?: boolean): Promise<Response>;
	close(): Promise<void>;
}

export async function openApiHarness(): Promise<ApiHarness> {
	const created = await createTestDatabase({
		variant: jobQueueTemplateVariant(),
		prepare: (url) => migrateJobQueue(url, "bots_app"),
	});
	const owner = new pg.Pool({ connectionString: created.ownerUrl, max: 2 });
	const database: ApiHarness["database"] = {
		...created,
		query: (text, values) => owner.query(text, values),
		drop: async () => {
			owner.on("error", () => undefined);
			await owner.end();
			await created.drop();
		},
	};
	const models = await startFakeModelServer();
	const probe = createServer();
	await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
	const origin = `http://127.0.0.1:${(probe.address() as AddressInfo).port}`;
	await new Promise((resolve) => probe.close(resolve));
	const github = await createEmulator({
		service: "github",
		port: 0,
		seed: {
			github: {
				users: [{ login: "ada-test", name: "Ada Test", email: "ada@example.com" }],
				oauth_apps: [{ client_id: GITHUB.clientId, client_secret: GITHUB.clientSecret, name: "HeyGofer", redirect_uris: [`${origin}/auth/github/callback`] }],
			},
		},
	});
	const storage = memoryObjectStorage();
	const kek = await importKek(TEST_ENCRYPTION_KEY);
	const processes: ApiHarness["processes"] = [];
	const end = async ({ api, composition }: ApiHarness["processes"][number]) => {
		await api.stop().catch(() => undefined);
		await composition.close().catch(() => undefined);
	};

	return {
		database,
		github,
		models,
		storage,
		origin,
		processes,
		async start(options = {}) {
			const opened = openDatabase(database.runtimeUrl, { applicationName: "api-test", poolMax: 8 });
			const fanout: Fanout = await openFanout({ connectionString: database.runtimeUrl });
			const jobs: JobAdder = await openJobAdder(database.runtimeUrl);
			const composition: ApiComposition = {
				port: 0,
				database: opened,
				fanout,
				jobs,
				expectedMigrations: [],
				sessionSecret: SECRET,
				appOrigin: origin,
				desktopOrigin: "app://desktop",
				oauth: { appOrigin: origin, github: GITHUB, google: { clientId: "", clientSecret: "" }, emulateGithubUrl: github.url, ...(options.signups ? { signups: options.signups } : {}), ...(options.oauthFetch ? { fetch: options.oauthFetch } : {}) },
				models: { devModel: { url: options.modelUrl ?? models.url, ids: FAKE_MODELS, ...(options.vision ? { vision: true } : {}), ...(options.modelCost ? { cost: options.modelCost } : {}) } },
				storage,
				kek,
				devRoutes: true,
				devVaultOrigins: options.devVaultOrigins ?? [],
				...(options.adapters ? { adapters: options.adapters } : {}),
				connectors: {
					...connectorSettingsFrom({ SANDBOX_ORIGIN: "http://sandbox.test" }, origin),
					...(options.connectors?.allowPrivate ? { transport: publicOnlyFetch(options.connectors.allowPrivate) } : {}),
					...options.connectors,
				},
				channels: { mailDomain: "bots.knightcode.dev", slack: {}, ...options.channels },
				events: options.events ?? {},
				...(options.transcribeUrl ? { transcribeUrl: options.transcribeUrl } : {}),
				...(options.push ? { push: options.push } : {}),
				stripe: options.stripe ?? {},
				computers: { provider: "e2b", e2b: { template: "knightcode-computer" } },
				...(options.computerProvider ? { computerProvider: options.computerProvider } : {}),
				async close() {
					await jobs.close();
					await fanout.close();
					await opened.close();
				},
			};
			const api = await startApi(composition, {
				...(options.idleMs ? { idleMs: options.idleMs } : {}),
				...(options.leaseTtlMs ? { leaseTtlMs: options.leaseTtlMs } : {}),
				...(options.sessionRecheckMs ? { sessionRecheckMs: options.sessionRecheckMs } : {}),
				...(options.imessageAnswerMs ? { imessageAnswerMs: options.imessageAnswerMs } : {}),
			});
			const started = { api, composition };
			processes.push(started);
			if (TestRunner.getCurrentTest())
				onTestFinished(async () => {
					if (!processes.includes(started)) return;
					processes.splice(processes.indexOf(started), 1);
					await end(started);
				});
			return { api, composition, base: `http://127.0.0.1:${api.port}` };
		},
		script: (replies, url = models.url, reset = false) =>
			fetch(`${url.replace(/\/v1$/, "")}/__script`, { method: "POST", body: JSON.stringify({ replies, ...(reset ? { reset: true } : {}) }) }),
		async close() {
			for (const started of processes.splice(0)) await end(started);
			await github.close();
			await models.close();
			await database.drop();
			expectOneQueryAtATime();
		},
	};
}

async function checked(method: string, path: string, response: Response): Promise<Response> {
	const { pathname } = new URL(path, "http://api.test");
	if (!response.ok || !matchRoute(method, pathname)) return response;
	if (!response.headers.get("content-type")?.includes("json"))
		throw new Error(`The API's answer does not match its contract. ${method} ${pathname} answered ${response.status} without JSON.`);
	const wrong = wrongAnswer(method, pathname, await response.clone().json());
	if (wrong) throw new Error(`The API's answer does not match its contract. ${wrong}`);
	return response;
}

export function browser(base: string) {
	const jar = new Map<string, string>();
	const keep = (response: Response) => {
		for (const header of response.headers.getSetCookie()) {
			const [pair] = header.split(";");
			const [name, ...value] = pair!.split("=");
			if (value.join("=") === "") jar.delete(name!);
			else jar.set(name!, value.join("="));
		}
		return response;
	};
	const cookie = () => [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
	const send = async (method: string, path: string, body: unknown) =>
		checked(
			method,
			path,
			keep(
				await fetch(`${base}${path}`, {
					method,
					headers: { cookie: cookie(), "content-type": "application/json", origin: base },
					...(body === undefined ? {} : { body: JSON.stringify(body) }),
				}),
			),
		);
	return {
		cookie,
		async get(path: string) {
			return checked("GET", path, keep(await fetch(`${base}${path}`, { headers: { cookie: cookie() }, redirect: "manual" })));
		},
		post: (path: string, body: unknown) => send("POST", path, body),
		async submit(path: string) {
			return keep(await fetch(`${base}${path}`, { method: "POST", headers: { cookie: cookie(), origin: base }, redirect: "manual" }));
		},
		patch: (path: string, body: unknown) => send("PATCH", path, body),
		put: (path: string, body: unknown) => send("PUT", path, body),
		delete: (path: string, body?: unknown) => send("DELETE", path, body),
		keep,
	};
}

export type Browser = ReturnType<typeof browser>;

export async function signInWithGitHub(client: Browser, next = "/"): Promise<string> {
	return throughGitHub(client, await client.get(`/auth/github?next=${encodeURIComponent(next)}`));
}

export async function linkGitHub(client: Browser, next = "/settings/account"): Promise<string> {
	return throughGitHub(client, await client.submit(`/auth/github/link?next=${encodeURIComponent(next)}`), 303);
}

export async function consentAtGitHub(start: Response): Promise<URL> {
	const page = await fetch(start.headers.get("location")!);
	const html = await page.text();
	const form = /<form[^>]*action="([^"]+)"[^>]*>([\s\S]*?)<\/form>/.exec(html);
	if (!form) throw new Error(`no consent form (status ${page.status})`);
	const fields = new URLSearchParams();
	for (const input of form[2]!.matchAll(/<input[^>]*name="([^"]+)"[^>]*value="([^"]*)"[^>]*>/g)) fields.set(input[1]!, input[2]!.replace(/&amp;/g, "&"));
	const consent = await fetch(new URL(form[1]!, page.url), { method: "POST", body: fields, redirect: "manual" });
	return new URL(consent.headers.get("location")!);
}

async function throughGitHub(client: Browser, start: Response, status = 302): Promise<string> {
	expect(start.status).toBe(status);
	const back = await consentAtGitHub(start);
	const done = await client.get(`${back.pathname}${back.search}`);
	expect(done.status).toBe(302);
	return done.headers.get("location")!;
}

export async function uiSocket(base: string, ticket: string) {
	const ws = new WebSocket(`${base.replace("http", "ws")}/api/socket`);
	const views = new Map<string, { version: number; view: ConversationView }>();
	const groupViews = new Map<string, ConversationView>();
	const events: { kind: string }[] = [];
	const errors: string[] = [];
	const streamed = new Map<string, string[]>();
	ws.on("message", (data) => {
		const frame = JSON.parse(data.toString()) as {
			type: string;
			botId?: string;
			groupId?: string;
			version?: number;
			view?: ConversationView;
			ops?: Op[];
			event?: { kind: string };
			code?: string;
		};
		if (frame.type === "event") events.push(frame.event!);
		if (frame.type === "error") errors.push(frame.code!);
		if (frame.groupId && frame.type === "view") groupViews.set(frame.groupId, frame.view!);
		if (!frame.botId) return;
		const held = views.get(frame.botId);
		if (frame.type === "view") views.set(frame.botId, { version: frame.version!, view: frame.view! });
		else if (frame.type === "ops" && held && frame.version === held.version + 1)
			views.set(frame.botId, { version: frame.version, view: applyImmutable(held.view, frame.ops!) });
		const view = views.get(frame.botId)?.view;
		const streaming = view?.entries.find((entry) => entry.kind === "message" && entry.streaming);
		if (streaming?.kind === "message") streamed.set(frame.botId, [...(streamed.get(frame.botId) ?? []), streaming.text]);
	});
	await new Promise((resolve) => ws.once("open", resolve));
	ws.send(JSON.stringify({ type: "auth", ticket }));
	const ready = await new Promise<{ type: string }>((resolve) => ws.once("message", (data) => resolve(JSON.parse(data.toString()))));
	expect(ready.type).toBe("ready");
	return {
		ws,
		events,
		errors,
		streamed,
		view: (botId: string) => views.get(botId)?.view,
		groupView: (groupId: string) => groupViews.get(groupId),
		messages: (botId: string) =>
			(views.get(botId)?.view.entries ?? []).flatMap((entry) => (entry.kind === "message" && !entry.streaming ? [`${entry.role}: ${entry.text}`] : [])),
		send: (frame: unknown) => ws.send(JSON.stringify(frame)),
	};
}

export async function accountWithBot(base: string, name: string): Promise<{ client: Browser; accountId: string; bot: { id: string; name: string } }> {
	const client = browser(base);
	const { accountId } = (await (await client.post("/__dev/session", {})).json()) as { accountId: string };
	await client.patch("/api/account", { defaultModel: { provider: "fake", modelId: "fake-model" } });
	const bot = (await (await client.post("/api/bots", { name })).json()) as { id: string; name: string };
	return { client, accountId, bot };
}

export async function socketTicket(client: Browser): Promise<string> {
	return ((await (await client.post("/api/tickets", { scope: "socket" })).json()) as { ticket: string }).ticket;
}

export async function postMail(base: string, secret: string, mail: { from: string; to: string; raw: string }): Promise<Response> {
	const body = JSON.stringify(mail);
	const timestamp = String(Math.floor(Date.now() / 1000));
	return fetch(`${base}/hooks/email`, {
		method: "POST",
		headers: { "content-type": "application/json", "x-mail-timestamp": timestamp, "x-mail-signature": await hmacHex(secret, `${timestamp}.${body}`) },
		body,
	});
}

export function rawMail(mail: { subject: string; body: string; messageId?: string; references?: string; authenticated?: boolean }): string {
	return [
		`Subject: ${mail.subject}`,
		...(mail.messageId ? [`Message-ID: ${mail.messageId}`] : []),
		...(mail.references ? [`References: ${mail.references}`] : []),
		...(mail.authenticated ? ["Authentication-Results: mx.cloudflare.net; spf=pass smtp.mailfrom=dana@example.com", "From: Dana <dana@example.com>"] : []),
		"",
		mail.body,
	].join("\r\n");
}
