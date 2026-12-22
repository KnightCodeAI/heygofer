import { writeDoc } from "@heygofer/core/account";
import { type Fanout, openFanout, scopedDatabase } from "@heygofer/db";
import { createTestDatabase, type TestDatabase, testServerUrl } from "@heygofer/db/testing";
import type { HomeRouting } from "@heygofer/protocol";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDesktopRelay, desktopLink, desktopOnline } from "../src/desktop/index.ts";
import { homeFetch, type LocalModelsConfig } from "../src/desktop/local-models.ts";

const ACCOUNT = "acct-home-route";

describe.skipIf(!testServerUrl)("the cloud's home route", () => {
	let database: TestDatabase;
	let pool: pg.Pool;
	let fanout: Fanout;
	let config: LocalModelsConfig;

	beforeAll(async () => {
		database = await createTestDatabase();
		const owner = new pg.Client({ connectionString: database.ownerUrl });
		await owner.connect();
		await owner.query("INSERT INTO accounts (id, workspace_id, email, created_at) VALUES ($1, $1, $2, 0)", [
			ACCOUNT,
			"home@example.com",
		]);
		await owner.end();
		pool = new pg.Pool({ connectionString: database.runtimeUrl, max: 4 });
		fanout = await openFanout({ connectionString: database.runtimeUrl });
		config = { pool, database: scopedDatabase(pool), kek: undefined as never, models: undefined as never };
	}, 120_000);

	afterAll(async () => {
		await fanout?.close();
		await pool?.end();
		await database?.drop();
	});

	const route = (routing: Partial<HomeRouting>) =>
		config.database.account(ACCOUNT, (sql) =>
			writeDoc(sql, ACCOUNT, "home-routing", {
				enabled: true,
				route: "desktop",
				failClosed: true,
				allowedPrivateHosts: [],
				...routing,
			}),
		);

	it("goes direct when home routing is off, and stops traffic instead of falling back when the desktop is offline and fail-closed is on", async () => {
		await route({ enabled: false });
		expect(await homeFetch(config, ACCOUNT, "http://example.com/")).toBeUndefined();
		await route({ failClosed: true });
		expect(await homeFetch(config, ACCOUNT, "http://example.com/")).toEqual({
			ok: false,
			error: "Home routing is on and the desktop app is offline, so traffic is stopped.",
		});
		expect(await homeFetch(config, ACCOUNT, "https://example.com/")).toEqual({
			ok: false,
			error: "Home routing is on and the desktop app is offline, so traffic is stopped.",
		});
		await route({ failClosed: false });
		expect(await homeFetch(config, ACCOUNT, "http://example.com/")).toBeUndefined();
	});

	const linkDesktop = async (auth: { tls?: boolean }, onOpen: (id: string) => object | undefined) => {
		const relay = createDesktopRelay(pool, fanout);
		const opened: string[] = [];
		const link = desktopLink(
			{
				pool,
				relay,
				verifyTicket: async () => ({ accountId: ACCOUNT, sessionId: "s1" }),
				sessionLive: async () => true,
			},
			ACCOUNT,
			{
				send: (text) => {
					const frame = JSON.parse(text) as { kind: string; id: string; host: string };
					if (frame.kind !== "proxy-open") return;
					opened.push(frame.host);
					const reply = onOpen(frame.id);
					if (reply) void link.message(JSON.stringify(reply));
				},
				close: () => undefined,
			},
		);
		await link.message(JSON.stringify({ kind: "auth", ticket: "t", ...auth }));
		await expect.poll(() => desktopOnline(pool, ACCOUNT), { timeout: 10_000 }).toBe(true);
		return {
			relay,
			opened,
			close: async () => {
				link.closed();
				await expect.poll(() => desktopOnline(pool, ACCOUNT), { timeout: 10_000 }).toBe(false);
			},
		};
	};

	it("says why a linked desktop refused a page instead of calling it offline", async () => {
		await route({ failClosed: true });
		const desktop = await linkDesktop({ tls: true }, (id) => ({
			kind: "proxy-close",
			id,
			reason: "certificate has expired",
		}));
		try {
			expect(await homeFetch({ ...config, relay: desktop.relay }, ACCOUNT, "https://expired.example/")).toEqual({
				ok: false,
				error: "The home route could not reach expired.example (certificate has expired).",
			});
		} finally {
			await desktop.close();
		}
	}, 30_000);

	it("never opens an https tunnel to a desktop app that did not say it speaks TLS", async () => {
		await route({ failClosed: true });
		const desktop = await linkDesktop({}, () => undefined);
		try {
			expect(await homeFetch({ ...config, relay: desktop.relay }, ACCOUNT, "https://example.com/")).toEqual({
				ok: false,
				error: "The home route could not reach example.com (update the desktop app to load https pages through it).",
			});
			expect(desktop.opened).toEqual([]);
		} finally {
			await desktop.close();
		}
	}, 30_000);

	it("takes https pages on the route and refuses other schemes", async () => {
		await route({ failClosed: true });
		expect(await homeFetch(config, ACCOUNT, "ftp://example.com/")).toEqual({
			ok: false,
			error: "Only http:// and https:// pages load through the home route.",
		});
	});
});
