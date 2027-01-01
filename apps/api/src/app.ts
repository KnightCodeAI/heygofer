import { readFile } from "node:fs/promises";
import path from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { type FakeSeed, PAGE_CSP, pageDocument, parse, ProtocolError, type Route, ROUTES, type RouteName, type RouteRequest } from "@heygofer/protocol";
import { type DeletionReport, readAccount } from "@heygofer/core/account";
import {
	addInboxItem,
	applyStripeEvent,
	beginPasskey,
	finishPasskey,
	nudgeAppEvent,
	publicOnlyFetch,
} from "@heygofer/adapters";
import { stripeBillingFor } from "@heygofer/adapters/providers/payment-wallet/stripe";
import { billingChanges, type StripeEvent, verifyStripeSignature } from "@heygofer/core/billing";
import { BotError } from "@heygofer/core/bots";
import { isDeleted } from "@heygofer/core/auth";
import { appSignIn, isSandboxRequest, panelKey, panelResponse, readPanelToken } from "@heygofer/core/connectors";
import type { Database, ObjectStorage } from "@heygofer/ports";
import { guardedFetch } from "@heygofer/core/web";
import { getFile } from "@heygofer/core/files";
import { pageMarkdown, sharedPage } from "@heygofer/core/pages";
import {
	CLEAR_SESSION_COOKIE,
	sha256,
	randomToken,
	completeOAuth,
	spendCodes,
	createAccount,
	handleOf,
	AccountClosing,
	issueSession,
	type Principal,
	readSession,
	revokeSession,
	safeNext,
	SESSION_COOKIE,
	sendEmailCode,
	sessionCookie,
	STATE_COOKIE,
	startOAuth,
	type SendMail,
	SignupsClosed,
	TooManyCodes,
	TooManyTries,
	verifyEmailCode,
	verifyTicket,
} from "@heygofer/core/auth";
import {
	type ChannelRouting,
	type ChatAppMessage,
	type ChatAppRouting,
	chatAppMessages,
	type InboundMessage,
	receiveMail,
	slackChannelMessages,
	slackChannelPost,
	slackChoice,
	type SlackChoice,
	slackDirect,
	slackDirectMessages,
	StillHearing,
	type SlackDownload,
	telegramMessages,
	verifySlack,
	verifyInboundMail,
} from "@heygofer/core/channels";
import {
	appDelivery,
	asOutsideText,
	connectionOwner,
	githubDelivery,
	readableEvent,
	recordInstallation,
	slackEvent,
	feedAccount,
	routineFeed,
	RoutineStore,
	routesFor,
	type TriggerEvent,
	webhookEvent,
	webhookSkip,
} from "@heygofer/core/routines";
import type { AccountConnectors } from "@heygofer/core/connectors";
import { migrationsAtHead } from "@heygofer/db";
import type pg from "pg";
import { mountPublicApi } from "./public-api.ts";
import { sharedTeam } from "./team-links.ts";
import { claimInstallation } from "./routes/github.ts";
import { appToolsChanged, type Handler, HANDLERS, HttpError, type RouteDependencies } from "./routes/index.ts";
import { refusal } from "./routes/refusal.ts";

export interface AppDependencies {
	pool: Pick<pg.Pool, "query">;
	expectedMigrations: readonly string[];
	version?: string;
	routes?: RouteDependencies & {
		appOrigin: string;
		desktopOrigin: string;
		devRoutes: boolean;
		devSeed?: (accountId: string, seed: FakeSeed) => Promise<{ bots: number }>;
		webRoot?: string;
		deleteAccount(accountId: string, answerWithinMs?: number): Promise<DeletionReport | undefined>;
		panels: { storage: ObjectStorage; ancestors: readonly string[] };
		signedIn(accountId: string, text: string): Promise<void>;
		sendMail?: SendMail;
		routines: {
			dispatch(event: TriggerEvent, perAccount?: (accountId: string) => Promise<Record<string, string | undefined>>): Promise<{ fired: number; why?: string }>;
			slackFields(event: TriggerEvent): (accountId: string) => Promise<Record<string, string | undefined>>;
			github?: { webhookSecret: string | undefined; appId: string };
			appEventsSecret?: string;
			connectors(accountId: string): AccountConnectors;
		};
		channels: {
			routing: ChannelRouting;
			telegram?: { verify(request: Request): Promise<InboundMessage[] | undefined> };
			slackSigningSecret?: string;
			slackDownload?: SlackDownload;
			slackClearChoices?: (choice: SlackChoice) => Promise<void>;
			inboundMailSecret?: string;
			completeSlackInstall(query: { state?: string; code?: string; signedInAs?: string }): Promise<string>;
			chatApps: {
				routing: ChatAppRouting;
				whatsapp?: { challenge(query: URLSearchParams): string | undefined; verify(request: Request): Promise<ChatAppMessage[] | undefined> };
				teams?: { verify(request: Request): Promise<ChatAppMessage[] | undefined> };
				googleChat?: { verify(request: Request): Promise<ChatAppMessage[] | undefined> };
				imessage: { verify(accountId: string, secret: string, request: Request): Promise<ChatAppMessage[] | undefined> };
				imessageAnswerMs?: number;
				hearings: Set<Promise<unknown>>;
			};
		};
	};
}

export const REQUEST_BODY_MAX = 100 * 1024 * 1024;

export function createApp(dependencies: AppDependencies): Hono {
	const app = new Hono();
	const routes = dependencies.routes;
	app.use(
		"*",
		bodyLimit({
			maxSize: REQUEST_BODY_MAX,
			onError: (c) => c.json({ error: "too_large", message: "That is more than 100 MB; send something smaller." }, 413),
		}),
	);
	if (routes) app.use("*", async (c, next) => (isSandboxRequest(new URL(c.req.url), routes.connectorRoutes.sandboxOrigin) ? servePanel(c, routes) : next()));
	app.get("/healthz", (c) => c.json({ ok: true, version: dependencies.version ?? "dev" }));
	app.get("/readyz", async (c) => {
		const ready = await readiness(dependencies);
		return c.json(ready, ready.ok ? 200 : 503);
	});
	if (routes) {
		app.use("/api/*", async (c, next) => {
			const origin = c.req.header("origin");
			if (origin !== routes.desktopOrigin || c.req.header("upgrade")?.toLowerCase() === "websocket") return next();
			if (c.req.method === "OPTIONS")
				return c.body(null, 204, {
					"access-control-allow-origin": origin,
					"access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE",
					"access-control-allow-headers": "authorization, content-type",
					"access-control-max-age": "600",
					vary: "origin",
				});
			await next();
			c.res.headers.set("access-control-allow-origin", origin);
			c.res.headers.set("vary", "origin");
		});
		app.use("/api/*", async (c, next) => (crossOrigin(c, routes.appOrigin) ? c.json({ error: "forbidden_origin" }, 403) : next()));
		app.use("/auth/*", async (c, next) => (crossOrigin(c, routes.appOrigin) ? c.json({ error: "forbidden_origin" }, 403) : next()));
		mountAuth(app, routes);
		if (routes.devRoutes) mountDev(app, routes);
		mountHooks(app, routes);
		app.get("/api/favicon/:host{[a-zA-Z0-9.-]{1,253}}", (c) => siteIcon(c, routes, c.req.param("host").toLowerCase()));
		app.post("/api/account/delete", async (c) => {
			const principal = await readSession(routes.database, credentials(c));
			if (!principal) return c.json({ error: "unauthorized" }, 401);
			const { confirm } = (await c.req.json().catch(() => ({}))) as { confirm?: unknown };
			const handle = await routes.database.system("delete: handle", (sql) => handleOf(sql, principal.accountId));
			if (!handle || confirm !== handle) return c.json({ error: "confirm_mismatch", message: "type your handle to confirm" }, 400);
			await routes.deleteAccount(principal.accountId);
			c.header("set-cookie", CLEAR_SESSION_COOKIE);
			return c.json({ ok: true });
		});
		app.get("/api/computer/screen/:token", (c) => routes.computerRoutes.screens.page(c.req.param("token"), new URL(c.req.url)));
		app.get("/api/computer/screen/:token/assets/*", (c) => {
			const prefix = `/api/computer/screen/${c.req.param("token")}/assets/`;
			return routes.computerRoutes.screens.asset(c.req.param("token"), new URL(c.req.url).pathname.slice(prefix.length));
		});
		app.get("/api/files/:id/content", (c) => fileContent(c, routes));
		app.get("/api/mcp/callback", (c) => serverSignedIn(c, routes));
		app.get("/api/apps/callback/:state", (c) => appSignedIn(c, routes));
		for (const route of ROUTES) {
			const handler = HANDLERS[route.name] as Handler<RouteName> | undefined;
			if (handler) app.on(route.method, route.path, (c) => api(c, routes, route, handler));
		}
		app.all("/api/*", (c) => c.json({ error: "not_found" }, 404));
		mountPublicApi(app, { pool: routes.pool, database: routes.database, toBot: routes.channels.routing.toBot, appOrigin: routes.appOrigin });
		app.get("/p/:token{[A-Za-z0-9_-]{16,64}}", (c) => sharedPageResponse(c, routes));
		app.get("/t/:token{[A-Za-z0-9_-]{16,64}}", async (c) => {
			const team = await sharedTeam(routes, c.req.param("token") ?? "");
			if (!team) return c.json({ error: "not_found", message: "No team is shared at this link any more." }, 404);
			return c.json(team, 200, { "cache-control": "no-store", "access-control-allow-origin": "*", "x-content-type-options": "nosniff" });
		});
		if (routes.webRoot) mountWeb(app, routes.webRoot);
	}
	app.notFound((c) => c.json({ error: "not_found" }, 404));
	return app;
}

type Routes = NonNullable<AppDependencies["routes"]>;

const cookieOf = (c: Context, name: string) => {
	for (const part of (c.req.header("cookie") ?? "").split(";")) {
		const [key, ...value] = part.trim().split("=");
		if (key === name) return value.join("=");
	}
	return undefined;
};

const credentials = (c: Context) => ({ cookie: cookieOf(c, SESSION_COOKIE), authorization: c.req.header("authorization") });

function crossOrigin(c: Context, appOrigin: string): boolean {
	if (c.req.header("upgrade")?.toLowerCase() === "websocket") return false;
	if (["GET", "HEAD", "OPTIONS"].includes(c.req.method)) return false;
	if (c.req.header("authorization")) return false;
	if (new URL(c.req.url).pathname === "/auth/desktop/exchange") return false;
	const origin = c.req.header("origin");
	return origin !== new URL(c.req.url).origin && origin !== appOrigin;
}

function mountAuth(app: Hono, routes: Routes): void {
	for (const provider of ["github", "google"] as const) {
		app.get(`/auth/${provider}`, async (c) => redirect(c, await startOAuth(routes.database, routes.oauth, provider, c.req.query("next") ?? "/")));
		app.post(`/auth/${provider}/link`, async (c) => {
			const principal = await readSession(routes.database, credentials(c));
			if (!principal) return c.redirect(`/signin?next=${encodeURIComponent(safeNext(c.req.query("next") ?? "/settings/account"))}`, 303);
			return redirect(c, await startOAuth(routes.database, routes.oauth, provider, c.req.query("next") ?? "/settings/account", principal.accountId), 303);
		});
		app.get(`/auth/${provider}/callback`, async (c) => {
			const session = await readSession(routes.database, credentials(c));
			return redirect(
				c,
				await completeOAuth(
					routes.database,
					routes.oauth,
					{
						provider,
						states: c.req.queries("state") ?? [],
						codes: c.req.queries("code") ?? [],
						error: c.req.query("error"),
						stateCookie: cookieOf(c, STATE_COOKIE),
						sessionAccountId: session?.accountId,
						userAgent: c.req.header("user-agent"),
					},
					(accountId, signedInWith, linked) => {
						const name = signedInWith === "github" ? "GitHub" : "Google";
						return routes.signedIn(accountId, linked ? `Linked ${name} sign-in to your account` : `Signed in on the web with ${name}`);
					},
					(accountId, { subject, login }, signedInWith) =>
						signedInWith === "github" && login ? claimInstallation(routes.database, routes.githubRoutes.app, accountId, { id: subject, login }) : Promise.resolve(),
				),
			);
		});
	}
	app.get("/auth/options", (c) =>
		c.json({
			github: Boolean(routes.oauth.github.clientId),
			google: Boolean(routes.oauth.google.clientId),
			mail: Boolean(routes.sendMail),
			...(routes.channelRoutes.mailDomain ? { mailDomain: routes.channelRoutes.mailDomain } : {}),
		}),
	);
	const tooManyTries = (c: Context, { retryAt }: TooManyTries) => c.json({ error: "too_many_tries", retryAt }, 429);
	app.post("/auth/email", async (c) => {
		const { email } = (await c.req.json().catch(() => ({}))) as { email?: unknown };
		if (typeof email !== "string") return c.json({ error: "bad_request" }, 400);
		try {
			await sendEmailCode(routes.database, routes.sessionSecret, routes.sendMail ?? codeToLog, email, routes.oauth.signups);
		} catch (error) {
			if (error instanceof TooManyTries) return tooManyTries(c, error);
			if (error instanceof TooManyCodes) return c.json({ error: "too_many_codes" }, 429);
			if (error instanceof SignupsClosed) return c.json({ error: "signups_closed" }, 403);
			return c.json({ error: "email_unavailable" }, 400);
		}
		return c.json({ ok: true });
	});
	app.get("/auth/desktop", async (c) => {
		const state = c.req.query("state") ?? "";
		if (!/^[A-Za-z0-9_-]{16,128}$/.test(state)) return c.json({ error: "bad_request" }, 400);
		const principal = await readSession(routes.database, credentials(c));
		if (!principal)
			return c.redirect(new URL(`/signin?next=${encodeURIComponent(`/auth/desktop?state=${state}`)}`, routes.appOrigin).href, 302);
		const { handle } = await routes.database.account(principal.accountId, (sql) => readAccount(sql, principal.accountId));
		if (!handle) return c.redirect(new URL(`/handle?next=${encodeURIComponent(`/auth/desktop?state=${state}`)}`, routes.appOrigin).href, 302);
		const code = randomToken(24);
		await routes.database.account(principal.accountId, async (sql) =>
			sql.query("INSERT INTO desktop_codes (code_hash, account_id, state, expires_at) VALUES ($1, $2, $3, $4)", [
				await sha256(code),
				principal.accountId,
				state,
				Date.now() + 5 * 60_000,
			]),
		);
		return new Response(null, { status: 302, headers: { location: `heygofer://signin?code=${code}&state=${state}` } });
	});
	app.post("/auth/desktop/exchange", async (c) => {
		const { code, state } = (await c.req.json().catch(() => ({}))) as { code?: unknown; state?: unknown };
		if (typeof code !== "string" || typeof state !== "string") return c.json({ error: "bad_request" }, 400);
		const hash = await sha256(code);
		const row = await routes.database.system("desktop: exchange", async (sql) =>
			(
				await sql.query<{ account_id: string; state: string; expires_at: string }>(
					"DELETE FROM desktop_codes WHERE code_hash = $1 RETURNING account_id, state, expires_at",
					[hash],
				)
			).rows[0],
		);
		if (!row || row.state !== state || Number(row.expires_at) <= Date.now()) return c.json({ error: "invalid_code" }, 401);
		const token = await sessionFor(routes, c, row.account_id, "desktop");
		if (!token) return c.json({ error: "closing" }, 409);
		await routes.signedIn(row.account_id, "Signed in on the desktop app");
		return c.json({ token, accountId: row.account_id });
	});
	app.post("/auth/passkey/options", async (c) => {
		const principal = await readSession(routes.database, credentials(c));
		return c.json(await beginPasskey(routes.database, routes.appOrigin, principal?.accountId));
	});
	app.post("/auth/passkey", async (c) => {
		const accountId = await finishPasskey(routes.database, routes.appOrigin, await c.req.json().catch(() => undefined));
		if (!accountId) return c.json({ error: "invalid_passkey" }, 401);
		const token = await sessionFor(routes, c, accountId);
		if (!token) return c.json({ error: "closing" }, 409);
		await routes.signedIn(accountId, "Signed in on the web with a passkey");
		c.header("set-cookie", sessionCookie(token));
		return c.json({ ok: true });
	});
	app.post("/auth/email/verify", async (c) => {
		const { email, code, next } = (await c.req.json().catch(() => ({}))) as { email?: unknown; code?: unknown; next?: unknown };
		if (typeof email !== "string" || typeof code !== "string") return c.json({ error: "invalid_code" }, 401);
		let accountId: string | undefined;
		try {
			accountId = await verifyEmailCode(routes.database, routes.sessionSecret, email, code, routes.oauth.signups);
		} catch (error) {
			if (error instanceof TooManyTries) return tooManyTries(c, error);
			throw error;
		}
		if (!accountId) return c.json({ error: "invalid_code" }, 401);
		const token = await sessionFor(routes, c, accountId);
		if (!token) return c.json({ error: "closing" }, 409);
		await routes.signedIn(accountId, "Signed in on the web");
		c.header("set-cookie", sessionCookie(token));
		return c.json({ ok: true, next: safeNext(typeof next === "string" ? next : "/") });
	});
	app.get("/auth/slack/callback", async (c) => {
		const settled = (outcome: string) => c.redirect(new URL(`/settings/channels?slack=${outcome}`, routes.appOrigin).href, 302);
		if (c.req.query("error") === "access_denied" && !c.req.query("code")) return settled("cancelled");
		const principal = await readSession(routes.database, credentials(c));
		const outcome = await routes.channels.completeSlackInstall({ state: c.req.query("state") ?? "", code: c.req.query("code") ?? "", ...(principal ? { signedInAs: principal.accountId } : {}) });
		if (outcome === "signed_out")
			return c.redirect(new URL(`/signin?next=${encodeURIComponent("/settings/channels?slack=signed_out")}`, routes.appOrigin).href, 302);
		return settled(outcome);
	});
	app.post("/auth/sign-out", async (c) => {
		const bearer = /^Bearer (\S+)$/.exec(c.req.header("authorization") ?? "")?.[1];
		await revokeSession(routes.database, bearer ?? cookieOf(c, SESSION_COOKIE));
		c.header("set-cookie", CLEAR_SESSION_COOKIE);
		return c.json({ ok: true });
	});
	app.all("/auth/*", async (c) => {
		await spendCodes(routes.database, c.req.queries("code") ?? []);
		return c.json({ error: "not_found" }, 404);
	});
}

function mountHooks(app: Hono, routes: Routes): void {
	const { channels } = routes;
	app.post("/hooks/telegram", async (c) => {
		const messages = await channels.telegram?.verify(c.req.raw);
		if (messages === undefined) return c.json({ error: "unauthorized" }, 401);
		return heardOrBusy(c, async () => {
			await telegramMessages(channels.routing, messages);
			return c.json({ ok: true });
		});
	});
	app.post("/hooks/slack", async (c) => {
		const since = Date.now();
		const acknowledged = () => Date.now() - since > SLACK_WAITS_MS;
		const body = await verifySlack(c.req.raw, channels.slackSigningSecret);
		if (body === undefined) return c.json({ error: "unauthorized" }, 401);
		if (body.startsWith("payload=")) {
			const tapped = slackChoice(body);
			return heardOrBusy(c, async () => {
				if (tapped) {
					await channels.slackClearChoices?.(tapped);
					await slackDirect(channels.routing, [{ ...tapped.message, acknowledged: () => true }]);
				}
				return c.json({ ok: true });
			});
		}
		const parsed = JSON.parse(body) as { type?: string; challenge?: string };
		if (parsed.type === "url_verification") return c.json({ challenge: parsed.challenge });
		// Slack resends an event it did not hear back about within 3 s; the first delivery is still being handled.
		if (c.req.header("x-slack-retry-reason") === "http_timeout") return c.json({ ok: true, fired: 0 });
		return heardOrBusy(c, async () => {
			await slackDirect(
				channels.routing,
				slackDirectMessages(body, channels.slackDownload).map((message) => ({ ...message, acknowledged })),
			);
			for (const message of slackChannelMessages(body, channels.slackDownload)) await slackChannelPost(channels.routing, { ...message, acknowledged });
			const event = slackEvent(body);
			return c.json({ ok: true, fired: event ? (await routes.routines.dispatch(event, routes.routines.slackFields(event))).fired : 0 });
		});
	});
	app.post("/hooks/github", async (c) => {
		const github = routes.routines.github;
		const delivery = github
			? await githubDelivery({ event: c.req.header("x-github-event") ?? "", signature: c.req.header("x-hub-signature-256") ?? "", raw: await c.req.text() }, github)
			: undefined;
		if (!delivery) return c.json({ error: "unauthorized" }, 401);
		if (delivery.kind === "installation") await routes.database.system("github: installation", (sql) => recordInstallation(sql, delivery));
		return c.json({ ok: true, fired: delivery.kind === "event" ? (await routes.routines.dispatch(delivery.event)).fired : 0 });
	});
	app.post("/hooks/composio", async (c) => {
		const delivery = await appDelivery(
			{ id: c.req.header("webhook-id") ?? "", timestamp: c.req.header("webhook-timestamp") ?? "", signature: c.req.header("webhook-signature") ?? "", raw: await c.req.text() },
			routes.routines.appEventsSecret,
		);
		if (!delivery) return c.json({ error: "unauthorized" }, 401);
		if (delivery.kind === "none") return c.json({ ok: true, fired: 0 });
		const owner = await routes.database.system("app event: owner", (sql) => connectionOwner(sql, delivery.connectedAccount));
		if (!owner) return c.json({ ok: true, fired: 0 });
		const connectors = routes.routines.connectors(owner.accountId);
		if (delivery.kind === "expired" && (await connectors.appSignInExpired(owner.appId, delivery.connectedAccount)))
			await addInboxItem(routes.inbox, owner.accountId, {
				kind: "review",
				botId: "account",
				title: `Reconnect ${await connectors.appEventTitle(owner.appId)} to keep its events coming`,
				detail: "Its sign-in expired, so routines that start on its events will not run until you connect it again.",
			});
		if (delivery.kind === "disabled")
			await addInboxItem(routes.inbox, owner.accountId, {
				kind: "review",
				botId: "account",
				title: `${await connectors.appEventTitle(owner.appId, delivery.slug)} was turned off`.slice(0, 200),
				detail: "Composio stopped sending this event, so routines that start on it will not run. Save one of those routines again to turn it back on.",
			});
		if (delivery.kind !== "event") return c.json({ ok: true, fired: 0 });
		const event: TriggerEvent = {
			kind: "composio",
			routeKey: `${owner.accountId}:${owner.appId.toLowerCase()}:${delivery.slug}`,
			title: await connectors.appEventTitle(owner.appId, delivery.slug),
			text: asOutsideText(owner.appId, readableEvent(delivery.data)),
			fields: { event: delivery.slug, delivery: c.req.header("webhook-id") },
		};
		await nudgeAppEvent(routes.nudges, owner.accountId, owner.appId.toLowerCase(), `${event.title}: ${readableEvent(delivery.data)}`.slice(0, 3_900)).catch((error: unknown) =>
			console.error("app event: preparation", error),
		);
		return c.json({ ok: true, fired: (await routes.routines.dispatch(event)).fired });
	});
	app.get("/feeds/routines/:file", async (c) => {
		const token = /^([A-Za-z0-9_-]{16,64})\.ics$/.exec(c.req.param("file"))?.[1];
		const accountId = token ? await routes.database.system("routine feed: read", (sql) => feedAccount(sql, token)) : undefined;
		if (!accountId) return c.text("Not found", 404);
		const body = await routes.database.account(accountId, async (sql) => {
			const { rows } = await sql.query<{ id: string; name: string }>("SELECT id, name FROM bots ORDER BY sort_order, created_at");
			const routines = [];
			for (const bot of rows) routines.push(...(await new RoutineStore(sql, accountId, bot.id).list()));
			return routineFeed({ routines, botNames: new Map(rows.map((bot) => [bot.id, bot.name])), origin: routes.appOrigin, now: Date.now() });
		});
		return c.body(body, 200, { "content-type": "text/calendar; charset=utf-8", "cache-control": "private, max-age=300" });
	});
	app.post("/hooks/w/:id/:secret", async (c) => {
		const { id, secret } = c.req.param();
		if (!/^[a-z0-9_]+$/.test(id) || !/^[A-Za-z0-9_-]+$/.test(secret)) return c.json({ error: "unauthorized" }, 401);
		const event = await routes.database.system("webhook: check", async (sql) =>
			webhookEvent(sql, {
				id,
				secret,
				body: await c.req.text(),
				headers: c.req.header(),
				...(c.req.header("user-agent") ? { userAgent: c.req.header("user-agent")! } : {}),
			}),
		);
		if (!event) return c.json({ error: "unauthorized" }, 401);
		const { fired, why } = await routes.routines.dispatch(event);
		const ignored = fired > 0 ? undefined : why ? "Not run: the routine could not start." : await webhookIgnored(routes.database, event);
		return c.json({ ok: true, fired, ...(ignored ? { ignored } : {}) });
	});
	app.post("/hooks/stripe", async (c) => {
		const body = await c.req.text();
		const { stripe } = routes.billingRoutes;
		if (!stripe.webhookSecret || !(await verifyStripeSignature(stripe.webhookSecret, c.req.header("stripe-signature") ?? null, body)))
			return c.json({ error: "unauthorized" }, 401);
		const billing = stripeBillingFor(stripe);
		const result = await billingChanges(JSON.parse(body) as StripeEvent, {
			fee: (intent) => (billing ? billing.fee(intent) : Promise.reject(new Error("billing is not set up"))),
			charge: (id) => (billing ? billing.charge(id) : Promise.reject(new Error("billing is not set up"))),
		});
		if (!result) return c.json({ ok: true });
		await applyStripeEvent(routes.database, stripe, result.accountId, result.changes);
		return c.json({ ok: true });
	});
	const chatApps = channels.chatApps;
	app.get("/hooks/whatsapp", (c) => {
		const challenge = chatApps.whatsapp?.challenge(new URL(c.req.url).searchParams);
		return challenge === undefined ? c.json({ error: "unauthorized" }, 403) : c.text(challenge);
	});
	const chatHook = (path: string, verify: ((request: Request) => Promise<ChatAppMessage[] | undefined>) | undefined) =>
		app.post(path, async (c) => {
			const messages = verify ? await verify(c.req.raw) : undefined;
			if (messages === undefined) return c.json({ error: "unauthorized" }, 401);
			return heardOrBusy(c, async () => {
				await chatAppMessages(chatApps.routing, messages);
				return c.json({});
			});
		});
	chatHook("/hooks/whatsapp", chatApps.whatsapp && ((request) => chatApps.whatsapp!.verify(request)));
	chatHook("/hooks/teams", chatApps.teams && ((request) => chatApps.teams!.verify(request)));
	chatHook("/hooks/googlechat", chatApps.googleChat && ((request) => chatApps.googleChat!.verify(request)));
	app.post("/hooks/imessage/:account/:secret", async (c) => {
		const { account, secret } = c.req.param();
		let answered = false;
		const hearing = (async () => {
			const messages = await chatApps.imessage.verify(account, secret, c.req.raw);
			if (messages)
				await chatAppMessages(
					chatApps.routing,
					messages.map((message) => ({ ...message, acknowledged: () => answered })),
					account,
				);
			return messages !== undefined;
		})();
		const late = Promise.withResolvers<"late">();
		const timer = setTimeout(() => {
			answered = true;
			late.resolve("late");
		}, chatApps.imessageAnswerMs ?? IMESSAGE_ANSWER_MS);
		return heardOrBusy(c, async () => {
			const known = await Promise.race([hearing, late.promise]).finally(() => clearTimeout(timer));
			if (known === "late") {
				const left = hearing
					.catch((error: unknown) => console.error("imessage: a message was not heard", error))
					.finally(() => chatApps.hearings.delete(left));
				chatApps.hearings.add(left);
			}
			return known ? c.json({}) : c.json({ error: "unauthorized" }, 401);
		});
	});
	app.post("/hooks/email", async (c) => {
		const mail = await verifyInboundMail(c.req.raw, channels.inboundMailSecret);
		if (!mail) return c.json({ error: "unauthorized" }, 401);
		return heardOrBusy(c, async () => c.json({ ok: true, delivered: await receiveMail(channels.routing, mail) }));
	});
}

const codeToLog: SendMail = async ({ to, subject }) => {
	console.log(`No mail service is set up, so the sign-in code goes here instead. For ${to}: ${subject}`);
};

function redirect(c: Context, to: { location: string; cookies: string[] }, status: 302 | 303 = 302): Response {
	const headers = new Headers({ location: to.location });
	for (const value of to.cookies) headers.append("set-cookie", value);
	return new Response(null, { status, headers });
}

const DEV_DELETE_WITHIN_MS = 80_000;

function mountDev(app: Hono, routes: Routes): void {
	app.post("/__dev/session", async (c) => {
		const input = (await c.req.json().catch(() => ({}))) as { email?: string; name?: string };
		const account = await routes.database.system("dev session", (sql) =>
			createAccount(sql, { email: input.email ?? `${crypto.randomUUID()}@example.com`, name: input.name ?? "Test" }),
		);
		c.header("set-cookie", sessionCookie(await issueSession(routes.database, account.accountId)));
		return c.json({ accountId: account.accountId });
	});
	app.post("/__dev/seed", async (c) => {
		const principal = await readSession(routes.database, credentials(c));
		if (!principal) return c.json({ error: "unauthorized" }, 401);
		if (!routes.devSeed) return c.json({ error: "not_found" }, 404);
		try {
			return c.json(await routes.devSeed(principal.accountId, (await c.req.json()) as FakeSeed));
		} catch (error) {
			return c.json({ error: "seed_failed", message: error instanceof Error ? `${error.message}
${error.stack ?? ""}` : String(error) }, 500);
		}
	});
	app.post("/__dev/delete", async (c) => {
		const { accountId } = (await c.req.json().catch(() => ({}))) as { accountId?: string };
		if (!accountId) return c.json({ error: "bad_request" }, 400);
		try {
			const report = await routes.deleteAccount(accountId, DEV_DELETE_WITHIN_MS);
			return report ? c.json(report) : c.json({ error: "delete_stopped" }, 500);
		} catch (error) {
			return c.json({ error: "delete_failed", message: error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error) }, 500);
		}
	});
}

const IMESSAGE_ANSWER_MS = 12_000;
const SLACK_WAITS_MS = 2_000;

const heardOrBusy = (c: Context, hear: () => Promise<Response>): Promise<Response> =>
	hear().catch((error: unknown) => {
		if (error instanceof StillHearing) return c.json({ error: "still_reading" }, 503, { "retry-after": "20" });
		throw error;
	});
const ICON_TYPES = /^image\/(png|x-icon|vnd\.microsoft\.icon|gif|jpeg|webp)$/;

async function siteIcon(c: Context, routes: Routes, host: string): Promise<Response> {
	if (!(await readSession(routes.database, credentials(c)))) return c.json({ error: "unauthorized" }, 401);
	try {
		const response = await guardedFetch(
			`https://${host}/favicon.ico`,
			{ headers: { accept: "image/*" } },
			{ allowPrivate: [], fetch: publicOnlyFetch() },
		);
		const type = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
		const body = response.ok && ICON_TYPES.test(type) ? await response.arrayBuffer() : undefined;
		if (!body || body.byteLength > 100_000) return c.json({ error: "not_found" }, 404);
		return new Response(body, {
			headers: {
				"content-type": type,
				"cache-control": "private, max-age=86400",
				"x-content-type-options": "nosniff",
				"content-security-policy": "default-src 'none'",
			},
		});
	} catch {
		return c.json({ error: "not_found" }, 404);
	}
}

const sessionFor = (routes: Routes, c: Context, accountId: string, client: "web" | "desktop" = "web") =>
	issueSession(routes.database, accountId, client, c.req.header("user-agent")).catch((error: unknown) => {
		if (error instanceof AccountClosing) return undefined;
		throw error;
	});

async function servePanel(c: Context, routes: Routes): Promise<Response> {
	const match = /^\/panel\/([A-Za-z0-9_.-]{20,600})$/.exec(new URL(c.req.url).pathname);
	const claim = match && c.req.method === "GET" ? await readPanelToken(routes.sessionSecret, match[1]!) : undefined;
	const closed = claim && (await routes.database.system("panel: account closed?", (sql) => isDeleted(sql, claim.accountId)));
	const body = claim && !closed ? await routes.panels.storage.get(panelKey(claim.accountId, claim.resource)) : undefined;
	if (!body) return new Response("Not found", { status: 404, headers: { "content-type": "text/plain", "cache-control": "no-store" } });
	const chunks: Uint8Array[] = [];
	for await (const chunk of body) chunks.push(chunk);
	return panelResponse(Buffer.concat(chunks).toString("utf8"), [routes.appOrigin, routes.desktopOrigin, ...routes.panels.ancestors]);
}

function backToApps(c: Context, routes: Routes, appId: string | undefined, problem?: string): Response {
	return c.redirect(`${routes.appOrigin}/connectors${appId ? `/${encodeURIComponent(appId)}` : ""}${problem ? `?problem=${encodeURIComponent(problem)}` : ""}`, 302);
}

async function appSignedIn(c: Context, routes: Routes): Promise<Response> {
	const signIn = await appSignIn(routes.database, c.req.param("state") ?? "");
	if (!signIn) return backToApps(c, routes, undefined, "This sign-in link is no longer valid. If the app is not connected, connect it again.");
	const principal = await readSession(routes.database, credentials(c));
	const owner = routes.connectorRoutes.connectors(signIn.accountId);
	try {
		if (principal?.accountId !== signIn.accountId) {
			await owner.refuseAppSignIn(signIn);
			return backToApps(
				c,
				routes,
				undefined,
				principal
					? "Another HeyGofer account started this sign-in, so nothing was connected."
					: "Nothing was connected, because this browser is not signed in to HeyGofer. If you started this sign-in, sign in here and connect the app again.",
			);
		}
		if ((await owner.finishAppSignIn(signIn)).changed) await appToolsChanged(routes, principal, signIn.appId);
		return backToApps(c, routes, signIn.appId);
	} catch (error) {
		const said = refusal(error, "connector");
		if (!(said instanceof HttpError)) console.error("connector sign-in", error);
		return backToApps(c, routes, undefined, said instanceof HttpError ? said.message.slice(0, 200) : "The sign-in did not finish. Try again.");
	}
}

async function serverSignedIn(c: Context, routes: Routes): Promise<Response> {
	const principal = await readSession(routes.database, credentials(c));
	const back = (appId: string | undefined, problem?: string) => backToApps(c, routes, appId, problem);
	if (!principal) return back(undefined, "Sign in to HeyGofer, then connect the app again.");
	const state = c.req.query("state");
	const code = c.req.query("code");
	if (!state || !code) return back(undefined, c.req.query("error_description") ?? c.req.query("error") ?? "The sign-in was cancelled.");
	try {
		return back(await routes.connectorRoutes.connectors(principal.accountId).finishServerSignIn(state, code, c.req.query("iss")));
	} catch (error) {
		const said = refusal(error, "connector");
		if (!(said instanceof HttpError)) console.error("connector sign-in", error);
		return back(undefined, said instanceof HttpError ? said.message.slice(0, 200) : "The sign-in did not finish. Try again.");
	}
}

async function sharedPageResponse(c: Context, routes: Routes): Promise<Response> {
	const shared = await routes.database.system("shared page: read by token", (sql) => sharedPage(sql, c.req.param("token") ?? ""));
	if (!shared) return new Response("This page is not shared, or it was deleted.", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
	const { page } = shared;
	const code = page.blocks.find((block) => block.type === "html");
	const escape = (text: string) => text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);
	const html =
		code?.type === "html" ? code.html : `<h1>${escape(page.title)}</h1><pre style="white-space:pre-wrap;font-family:var(--font)">${escape(pageMarkdown(page))}</pre>`;
	const document = pageDocument({ html, data: code?.type === "html" ? code.data : undefined, scheme: "auto" }).replace("<head>", `<head><title>${escape(page.title)}</title>`);
	return new Response(document, {
		headers: {
			"content-type": "text/html; charset=utf-8",
			"content-security-policy": `sandbox allow-scripts; ${PAGE_CSP}; frame-ancestors 'none'`,
			"cache-control": "no-store",
			"referrer-policy": "no-referrer",
			"x-content-type-options": "nosniff",
		},
	});
}

async function fileContent(c: Context, routes: Routes): Promise<Response> {
	const principal = await readSession(routes.database, credentials(c));
	if (!principal) return c.json({ error: "unauthorized" }, 401);
	const file = await getFile(routes.files, principal.accountId, c.req.param("id") ?? "");
	if (!file) return c.json({ error: "not_found" }, 404);
	return new Response(file.body, {
		headers: {
			"content-type": file.ref.mime ?? "application/octet-stream",
			// Header values are bytes: an ASCII fallback, and the real name (curly quotes, any script) encoded beside it.
			"content-disposition": `attachment; filename="${file.ref.name.replace(/[^\x20-\x7e]|["\\]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(file.ref.name).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)}`,
			"x-content-type-options": "nosniff",
		},
	});
}

async function api(c: Context, routes: Routes, route: Route, handler: Handler<RouteName>): Promise<Response> {
	const ticket = /^Ticket (\S+)$/.exec(c.req.header("authorization") ?? "")?.[1];
	const principal: Principal | undefined = ticket
		? await verifyTicket(routes.sessionSecret, routes.database, ticket, "api")
		: await readSession(routes.database, credentials(c));
	if (!principal) return c.json({ error: "unauthorized" }, 401);
	const text = c.req.method === "GET" ? "" : await c.req.text();
	let body: unknown = {};
	if (text !== "")
		try {
			body = JSON.parse(text);
		} catch {
			return c.json({ error: "bad_request", path: "" }, 400);
		}
	if (typeof body !== "object" || body === null || Array.isArray(body)) return c.json({ error: "bad_request", path: "" }, 400);
	let input: RouteRequest<RouteName>;
	try {
		input = parse(route.request, { ...body, ...c.req.param() }) as RouteRequest<RouteName>;
	} catch (error) {
		return c.json({ error: "bad_request", path: error instanceof ProtocolError ? error.path : "" }, 400);
	}
	try {
		return c.json(await handler(routes, principal, input, c.req.raw.signal));
	} catch (error) {
		if (error instanceof HttpError) {
			if (error.status >= 500) console.error("api", route.name, error.code, error.message);
			return c.json({ error: error.code, message: error.message }, error.status as 400);
		}
		if (error instanceof BotError) return c.json({ error: error.code, message: error.message }, error.status as 400);
		console.error("api", route.name, error);
		return c.json({ error: "failed" }, 500);
	}
}

function mountWeb(app: Hono, webRoot: string): void {
	app.use("/*", serveStatic({ root: webRoot }));
	const index = path.join(webRoot, "index.html");
	app.get("/*", async (c) => c.html(await readFile(index, "utf8")));
}

type Readiness = { ok: true } | { ok: false; reason: "database_unreachable" | "migrations_pending" };

async function readiness({ pool, expectedMigrations }: AppDependencies): Promise<Readiness> {
	try {
		await pool.query("SELECT 1");
	} catch (error) {
		console.warn("readyz: database unreachable", error instanceof Error ? error.message : error);
		return { ok: false, reason: "database_unreachable" };
	}
	return (await migrationsAtHead(pool, expectedMigrations)) ? { ok: true } : { ok: false, reason: "migrations_pending" };
}

async function webhookIgnored(database: Database, event: TriggerEvent): Promise<string | undefined> {
	const [route] = await database.system("webhook: why ignored", (sql) => routesFor(sql, "webhook", event.routeKey));
	if (!route) return undefined;
	return database.account(route.accountId, async (sql) => {
		const routine = await new RoutineStore(sql, route.accountId, route.botId).get(route.routineId);
		if (!routine) return undefined;
		if (!routine.active) return "The routine is paused or has ended.";
		if (
			event.fields.delivery &&
			(await new RoutineStore(sql, route.accountId, route.botId).ranDelivery(routine.id, event.fields.delivery))
		)
			return "This delivery already ran (a retry of it runs nothing).";
		const triggers = routine.triggers.filter(
			(trigger): trigger is Extract<typeof trigger, { kind: "webhook" }> => trigger.kind === "webhook",
		);
		const reasons = triggers.map((trigger) => webhookSkip(trigger, event)).filter(Boolean);
		return reasons.length > 0 && reasons.length === triggers.length ? `Not run: ${reasons[0]}.` : undefined;
	});
}
