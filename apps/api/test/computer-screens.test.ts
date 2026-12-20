import {
	acquireComputer,
	type BotComputersConfig,
	computerAlarm,
	computerClientState,
	computerStatus,
	computerTopic,
	createScreens,
	heartbeatHold,
	releaseHold,
	revokeScreens,
	saveComputer,
	type Screens,
	setComputerControl,
	startMaintenance,
} from "@heygofer/adapters";
import { FakeComputerProvider } from "@heygofer/adapters/testing";
import { balance, grantCredits, unitCost } from "@heygofer/core/billing";
import { computerMeta, setComputerMeta, ViewOnlyFilter } from "@heygofer/core/computers";
import { Teaching } from "@heygofer/core/skills";
import { type Fanout, openFanout, scopedDatabase } from "@heygofer/db";
import { testServerUrl } from "@heygofer/db/testing";
import type { Sql } from "@heygofer/ports";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { accountWithBot, type ApiHarness, openApiHarness } from "./support/api-harness.ts";

const MINUTE = 60_000;

describe.skipIf(!testServerUrl)("computer screens and maintenance", () => {
	let harness: ApiHarness;
	let front = "";
	let pool: pg.Pool;
	let fanout: Fanout;
	let config: BotComputersConfig;
	let screens: Screens;
	let now = Date.now();
	const fakes = new Map<string, FakeComputerProvider>();
	const fakeOf = (computer: string) => {
		const fake = fakes.get(computer) ?? new FakeComputerProvider();
		fakes.set(computer, fake);
		return fake;
	};
	const jobs = new Map<string, Date | undefined>();

	beforeAll(async () => {
		harness = await openApiHarness();
		const started = await harness.start({ computerProvider: fakeOf });
		front = started.base;
		pool = new pg.Pool({ connectionString: harness.database.runtimeUrl, max: 6 });
		fanout = await openFanout({ connectionString: harness.database.runtimeUrl });
		config = {
			pool,
			database: scopedDatabase(pool),
			jobs: {
				add: async (_name, _payload, options) => void jobs.set(options?.jobKey ?? "", options?.runAt),
				remove: async (key) => void jobs.delete(key),
			},
			storage: started.composition.storage,
			kek: started.composition.kek,
			provider: fakeOf,
			metered: true,
			now: () => now,
		};
		screens = createScreens({ computers: config, secret: "screen-test-secret", origin: front, fanout });
	}, 180_000);

	beforeEach(() => {
		now = Date.now();
	});

	afterAll(async () => {
		await fanout?.close();
		await pool?.end();
		await harness?.close();
	});

	const inAccount = <T>(accountId: string, work: (sql: Sql) => Promise<T>) => scopedDatabase(pool).account(accountId, work);
	const account = async (name: string, cents: number) => {
		await harness.models.script({ byBot: { [name]: "ok" } });
		const made = await accountWithBot(front, name);
		if (cents > 0) await inAccount(made.accountId, (sql) => grantCredits(sql, made.accountId, cents, `grant-${crypto.randomUUID()}`));
		return made;
	};
	const acquire = async (computer: string, botId: string) => {
		const result = await acquireComputer(config, computer, botId, "run");
		if (!("holdId" in result)) throw new Error(`refused: ${result.refused}`);
		return result.holdId;
	};
	const alarm = (computer: string) => computerAlarm(config, computer);
	const credits = (accountId: string) => inAccount(accountId, (sql) => balance(sql, accountId));
	const holds = async (computer: string) => (await computerStatus(config, computer)).holds;
	const tokenOf = (url: string) => url.split("/").pop()!;
	const until = (check: () => Promise<boolean> | boolean) => expect.poll(check, { timeout: 10_000 }).toBe(true);
	const setMeta = (computer: string, key: string, value: string) => inAccount(computer, (sql) => setComputerMeta(sql, computer, computer, key, value));

	const openScreen = async (computer: string, botId: string, mode: "view" | "control") => {
		const { url } = await screens.issue(computer, botId, mode);
		const opening = await screens.open(tokenOf(url));
		if ("status" in opening) throw new Error(`the screen did not open (${opening.status})`);
		let closed = false;
		const received: Uint8Array[] = [];
		const session = opening.attach({ send: (data) => void received.push(data), close: () => void (closed = true) });
		return { session, received, closed: () => closed };
	};
	const startTeaching = async (client: Awaited<ReturnType<typeof account>>["client"], computer: string, botId: string, goal: string, session: { message(data: string): Promise<void> | void }) => {
		const heard = new Promise<void>((resolve) => {
			const stop = fanout.subscribe(computerTopic(computer), () => {
				stop();
				resolve();
			});
		});
		const { sessionId } = (await (await client.post(`/api/bots/${botId}/teach`, { goal })).json()) as { sessionId: string };
		await heard;
		await session.message("visible");
		return sessionId;
	};

	describe("screen URLs and the viewer", () => {
		it("expires screen URLs, revokes them, and never lets a view send input", async () => {
			const { accountId: computer } = await account("Screener", 0);
			const view = await screens.issue(computer, "b1", "view");
			const token = tokenOf(view.url);
			expect((await screens.check(token))?.grant).toMatchObject({ botId: "b1", mode: "view" });
			const [payload, signature] = token.split(".");
			const forged = JSON.parse(Buffer.from(payload!, "base64url").toString()) as Record<string, unknown>;
			const other = `${Buffer.from(JSON.stringify({ ...forged, accountId: "acct-other" })).toString("base64url")}.${signature}`;
			expect(await screens.check(other)).toBeUndefined();

			now += 5 * MINUTE + 1;
			expect(await screens.check(token)).toBeUndefined();
			expect(await screens.open(token)).toEqual({ status: 403, reason: "expired" });

			const control = await screens.issue(computer, "b1", "control");
			expect((await screens.check(tokenOf(control.url)))?.grant).toMatchObject({ mode: "control" });
			await revokeScreens(config, computer, "b1");
			expect(await screens.check(tokenOf(control.url))).toBeUndefined();

			const viewer = () => {
				const filter = new ViewOnlyFilter();
				expect(filter.feed(rfb("RFB 003.008\n"))).toHaveLength(12);
				expect(filter.feed(new Uint8Array([1, 1]))).toHaveLength(2);
				return filter;
			};
			const request = [3, 0, 0, 0, 0, 0, 4, 0, 3, 0];
			expect(viewer().feed(new Uint8Array(request))).toEqual(new Uint8Array(request));
			const split = viewer();
			expect(split.feed(new Uint8Array(request.slice(0, 4)))).toHaveLength(0);
			expect(split.feed(new Uint8Array(request.slice(4)))).toEqual(new Uint8Array(request));
			const inputs = [
				[5, 1, 0, 10, 0, 10],
				[4, 1, 0, 0, 0, 0, 0, 65],
				[6, 0, 0, 0, 0, 0, 0, 1, 120],
			];
			for (const input of inputs) expect(viewer().feed(new Uint8Array(input))).toHaveLength(0);
			expect(viewer().feed(new Uint8Array([...request, 4, 1, 0, 0, 0, 0, 0, 65]))).toEqual(new Uint8Array(request));
			expect(new ViewOnlyFilter().feed(new Uint8Array([...rfb("RFB 003.008\n"), 1, 1, 4, 1, 0, 0, 0, 0, 0, 65]))).toHaveLength(14);
			const controlled = viewer();
			for (const input of inputs) expect(controlled.feed(new Uint8Array(input), true)).toEqual(new Uint8Array(input));
			expect(controlled.feed(new Uint8Array([5, 1, 0]), true)).toHaveLength(0);
			expect(controlled.feed(new Uint8Array([10, 0, 10]), true)).toEqual(new Uint8Array([5, 1, 0, 10, 0, 10]));
			expect(viewer().feed(new Uint8Array([99, 0, 0, 0]))).toBeUndefined();
		});

		it("a noVNC view negotiates pixels without triggering forbidden clipboard or control exchanges", () => {
			const filter = new ViewOnlyFilter();
			filter.feed(new Uint8Array([...rfb("RFB 003.008\n"), 1, 1]));
			const offer = new Uint8Array([2, 0, 0, 5, 0, 0, 0, 0, 0xc0, 0xa1, 0xe5, 0xce, 0xff, 0xff, 0xfe, 0xc8, 0, 0, 0, 7, 0xff, 0xff, 0xfe, 0xc7]);
			const pixels = [3, 0, 0, 0, 0, 0, 4, 0, 3, 0];
			expect(filter.feed(offer.slice(0, 7))).toHaveLength(0);
			expect(filter.feed(new Uint8Array([...offer.slice(7), ...pixels]))).toEqual(new Uint8Array([2, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 7, ...pixels]));
			expect(filter.feed(new Uint8Array([6, 0, 0, 0, 0, 0, 0, 1, 120]))).toHaveLength(0);
		});

		it("opening a screen serves a viewer and wakes the computer without leaking a hold", async () => {
			const { accountId: computer } = await account("Pager", 100);
			expect((await computerClientState(config, computer)).status).toBe("sleeping");
			const view = await screens.issue(computer, "b1", "view");
			const response = await screens.page(tokenOf(view.url), new URL(view.url));
			expect(response.status).toBe(200);
			expect(response.headers.get("content-type")).toContain("text/html");
			expect(response.headers.get("cache-control")).toBe("no-store");
			expect(response.headers.get("referrer-policy")).toBe("no-referrer");
			expect(await response.text()).toContain(`${new URL(view.url).pathname}/assets/core/rfb-bundle.js`);
			expect(await computerStatus(config, computer)).toMatchObject({ state: "running", holds: 0 });
			expect((await credits(computer)).reserved).toBe(unitCost("computer"));
		});

		it("reopening a screen restarts a lost machine instead of trusting stored running state", async () => {
			const { accountId: computer } = await account("Reopener", 100);
			const view = await screens.issue(computer, "b1", "view");
			expect((await screens.page(tokenOf(view.url), new URL(view.url))).status).toBe(200);
			await fakeOf(computer).stop(computer);
			expect((await screens.page(tokenOf(view.url), new URL(view.url))).status).toBe(200);
			expect(fakeOf(computer).running).toBe(true);
			expect(await computerStatus(config, computer)).toMatchObject({ state: "running", holds: 0 });
			expect(await credits(computer)).toMatchObject({ spent: unitCost("computer"), reserved: unitCost("computer") });
		});

		it("a failed screen startup refunds its reservation and shows a retryable error", async () => {
			const { accountId: computer } = await account("Failer", 100);
			const view = await screens.issue(computer, "b1", "view");
			const provider = fakeOf(computer);
			const provision = provider.provision;
			provider.provision = async (id) => {
				await provision.call(provider, id);
				throw new Error("container unavailable");
			};
			try {
				const response = await screens.page(tokenOf(view.url), new URL(view.url));
				expect(response.status).toBe(503);
				expect(await response.text()).toContain("Try again");
				expect((await credits(computer)).reserved).toBe(0);
				expect(provider.running).toBe(false);
				expect(await computerStatus(config, computer)).toMatchObject({ state: "stopped", holds: 0 });
			} finally {
				provider.provision = provision;
			}
		});

		it("an unfunded screen shows a spending-limit error instead of a blank frame", async () => {
			const { accountId: computer } = await account("Unfunded", 0);
			const view = await screens.issue(computer, "b1", "view");
			const response = await screens.page(tokenOf(view.url), new URL(view.url));
			expect(response.status).toBe(409);
			expect(response.headers.get("content-type")).toContain("text/html");
			expect(await response.text()).toContain("computer time");
			expect(await computerStatus(config, computer)).toMatchObject({ state: "stopped", holds: 0 });
		});

		it("revoked screen capabilities cannot load the viewer or its assets", async () => {
			const { accountId: computer } = await account("Revoked", 100);
			const view = await screens.issue(computer, "b1", "view");
			await revokeScreens(config, computer, "b1");
			expect((await screens.page(tokenOf(view.url), new URL(view.url))).status).toBe(403);
			expect((await screens.asset(tokenOf(view.url), "core/rfb.js")).status).toBe(403);
			expect(await computerStatus(config, computer)).toMatchObject({ state: "stopped", holds: 0 });
			expect((await credits(computer)).reserved).toBe(0);
		});

		it("screen assets cannot reach paths outside the noVNC modules", async () => {
			const { accountId: computer } = await account("Assets", 0);
			const view = await screens.issue(computer, "b1", "view");
			for (const path of ["etc/passwd", "core/%2e%2e%2f%2e%2e%2fetc/passwd.js", "core/rfb.js?file=/etc/passwd"]) {
				const response = await screens.asset(tokenOf(view.url), path);
				expect([404, 409]).toContain(response.status);
			}
			expect((await credits(computer)).reserved).toBe(0);
		});

		it("serves the screen through the server: the route's URL, the viewer page, and the socket's VNC handshake", async () => {
			const { accountId: computer, client, bot } = await account("Wired", 100);
			const issued = await client.post("/api/computer/screen", { botId: bot.id, mode: "view" });
			expect(issued.status).toBe(200);
			const issuedUrl = ((await issued.json()) as { url: string }).url;
			expect(issuedUrl.startsWith(`${harness.origin}/api/computer/screen/`)).toBe(true);
			const url = `${front}${new URL(issuedUrl).pathname}`;
			const page = await fetch(url);
			expect(page.status).toBe(200);
			expect(await page.text()).toContain("rfb-bundle.js");
			const socket = new WebSocket(url.replace(/^http/, "ws"));
			const greeting = await new Promise<string>((resolve, reject) => {
				socket.on("message", (data) => resolve(Buffer.from(data as Buffer).toString()));
				socket.on("error", reject);
			});
			expect(greeting).toBe("RFB 003.008\n");
			expect(fakeOf(computer).calls.some((call) => call.startsWith(`vnc:${computer}:`))).toBe(true);
			socket.close();
			await until(async () => (await holds(computer)) === 0);
			await revokeScreens(config, computer);
			const refused = new WebSocket(url.replace(/^http/, "ws"));
			const status = await new Promise<number>((resolve) => refused.on("unexpected-response", (_request, response) => resolve(response.statusCode ?? 0)));
			expect(status).toBe(403);
		}, 30_000);
	});

	describe("maintenance", () => {
		it("review 3.19: a maintenance job a lost process left part-way is finished by the alarm, not left stuck", async () => {
			const { accountId: computer } = await account("Stuck", 1_000);
			await setMeta(computer, "state", "maintenance");
			await setMeta(computer, "maintenance_job", JSON.stringify({ kind: "stop", running: false }));
			expect(await acquireComputer(config, computer, "b1", "run")).toEqual({ refused: "maintenance" });
			await alarm(computer);
			expect((await computerStatus(config, computer)).state).toBe("stopped");
			expect(await acquireComputer(config, computer, "b1", "run")).toMatchObject({ holdId: expect.any(String) });
		});

		it("a stored job is due at once: a heartbeat or a released hold never postpones it", async () => {
			const { accountId: computer } = await account("Watchdog", 1_000);
			const first = await acquire(computer, "b1");
			const second = await acquire(computer, "b2");
			await setMeta(computer, "maintenance_job", JSON.stringify({ kind: "update", running: true }));
			await heartbeatHold(config, computer, first);
			await releaseHold(config, computer, second);
			expect(jobs.get(`computer-alarm:${computer}`)?.getTime()).toBe(now);
		});

		it("a running job reports its step, and no step before the first", async () => {
			const { accountId: computer } = await account("Stepper", 1_000);
			await setMeta(computer, "maintenance_job", JSON.stringify({ kind: "update", running: false }));
			expect((await computerClientState(config, computer)).job).toEqual({ action: "update" });
			await setMeta(computer, "step", "Rebuilding on the current image");
			expect((await computerClientState(config, computer)).job).toEqual({ action: "update", step: "Rebuilding on the current image" });
		});

		it("a maintenance job rerun after its save rebuilds without saving again, so a fresh machine never replaces the save", async () => {
			const { accountId: computer } = await account("Rerun", 1_000);
			await acquire(computer, "b1");
			const fake = fakeOf(computer);
			fake.calls.length = 0;
			await setMeta(computer, "state", "maintenance");
			await setMeta(computer, "maintenance_job", JSON.stringify({ kind: "update", running: true, saved: true }));
			await alarm(computer);
			expect(fake.calls).toContain(`destroy:${computer}`);
			expect(fake.calls).not.toContain(`export:${computer}`);
			expect((await computerStatus(config, computer)).state).toBe("running");
		});

		it("Update rebuilds the computer once on the current image and puts the saved workspace back", async () => {
			const { accountId: computer } = await account("Updater", 1_000);
			await acquire(computer, "b1");
			const fake = fakeOf(computer);
			fake.calls.length = 0;
			expect((await startMaintenance(config, computer, "update")).status).toBe("maintenance");
			expect(jobs.get(`computer-alarm:${computer}`)?.getTime()).toBe(now);
			await alarm(computer);
			const rebuilt = fake.calls.slice(fake.calls.indexOf(`destroy:${computer}`));
			expect(rebuilt.filter((call) => call.startsWith("provision")).length).toBe(1);
			expect(rebuilt).toContain(`import:${computer}`);
			expect(rebuilt.some((call) => call.startsWith("restore-snapshot"))).toBe(false);
			expect((await computerStatus(config, computer)).state).toBe("running");
			expect((await computerClientState(config, computer)).job).toBeUndefined();
		});

		it("Update of a sleeping computer leaves the rebuilt machine asleep", async () => {
			const { accountId: computer } = await account("Sleeper", 1_000);
			await releaseHold(config, computer, await acquire(computer, "b1"));
			now += 10 * MINUTE;
			await alarm(computer);
			expect(fakeOf(computer).running).toBe(false);
			await startMaintenance(config, computer, "update");
			await alarm(computer);
			expect(fakeOf(computer).running).toBe(false);
			expect((await computerStatus(config, computer)).state).toBe("stopped");
		});

		it("never uses a rebuilt computer whose files were not put back: the next use fills it from the last save, and the owner is told", async () => {
			const { accountId: computer } = await account("Halfway", 1_000);
			await acquire(computer, "b1");
			const fake = fakeOf(computer);
			const report = { owner: "bot", mode: 0o644, data: "a week of work" };
			fake.files.set("/home/shared/report.md", report);
			const fill = fake.importWorkspace.bind(fake);
			fake.importWorkspace = () => Promise.reject(new Error("import failed (502)"));
			await startMaintenance(config, computer, "update");
			const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
			await alarm(computer).catch(() => undefined);
			logged.mockRestore();
			const saved = (await computerStatus(config, computer)).savedGeneration;
			expect((await computerStatus(config, computer)).state).toBe("stopped");
			expect(await computerClientState(config, computer)).toMatchObject({ status: "sleeping", failed: { action: "update", emptied: true } });
			expect((await credits(computer)).reserved).toBe(0);

			fake.importWorkspace = fill;
			await releaseHold(config, computer, await acquire(computer, "b1"));
			expect(fake.files.get("/home/shared/report.md")).toEqual(report);
			expect((await computerClientState(config, computer)).failed).toBeUndefined();
			expect(await inAccount(computer, (sql) => computerMeta(sql, computer, "unfilled"))).toBeUndefined();
			now += 10 * MINUTE;
			await alarm(computer);
			expect((await computerStatus(config, computer)).savedGeneration).toBe(saved! + 1);
			await acquire(computer, "b1");
			expect(fake.files.get("/home/shared/report.md")).toEqual(report);
		});

		const pausing = (computer: string) => {
			const fake = fakeOf(computer);
			const nothing = () => Promise.reject(new Error("no snapshots"));
			return Object.assign(fake, {
				keepsMemory: true,
				snapshot: nothing,
				restoreSnapshot: nothing,
				resume: async () => fake.provisioned && (fake.running = true),
				stop: async () => void (fake.running = false),
			});
		};

		const runFailing = async (computer: string) => {
			const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
			await alarm(computer);
			logged.mockRestore();
		};

		it.each(["use", "update"] as const)("never wakes a computer that keeps its memory but was not filled: next %s", async (next) => {
			const { accountId: computer } = await account("Paused", 1_000);
			const fake = pausing(computer);
			await acquire(computer, "b1");
			const report = { owner: "bot", mode: 0o644, data: "a week of work" };
			fake.files.set("/home/shared/report.md", report);
			await saveComputer(config, computer, "test");
			fake.files.clear();
			Object.assign(fake, { running: false, provisioned: false });
			const fill = fake.importWorkspace.bind(fake);
			fake.importWorkspace = () => Promise.reject(new Error("import failed (502)"));
			await expect(acquireComputer(config, computer, "b1", "run")).rejects.toThrow("import failed");
			fake.importWorkspace = fill;
			const saved = (await computerStatus(config, computer)).savedGeneration;
			if (next === "update") {
				await startMaintenance(config, computer, "update");
				await alarm(computer);
				expect((await computerStatus(config, computer)).savedGeneration).toBe(saved);
			}
			await acquire(computer, "b1");
			expect(fake.files.get("/home/shared/report.md")).toEqual(report);
		});

		it("an Update that could not save a sleeping computer says its files are still there", async () => {
			const { accountId: computer } = await account("Asleep", 1_000);
			const fake = pausing(computer);
			const hold = await acquire(computer, "b1");
			const report = { owner: "bot", mode: 0o644, data: "never saved" };
			fake.files.set("/home/shared/report.md", report);
			await releaseHold(config, computer, hold);
			now += 10 * MINUTE;
			await alarm(computer);
			fake.exportWorkspace = () => {
				throw new Error("export failed (500)");
			};
			await startMaintenance(config, computer, "update");
			await runFailing(computer);
			expect(await computerClientState(config, computer)).toMatchObject({
				status: "sleeping",
				failed: { action: "update", emptied: false },
			});
			await acquire(computer, "b1");
			expect(fake.files.get("/home/shared/report.md")).toEqual(report);
		});

		it("a Stop whose save failed leaves the computer running, held and paid for, and a second Stop ends it", async () => {
			const { accountId: computer } = await account("Unstopped", 1_000);
			await acquire(computer, "b1");
			const fake = fakeOf(computer);
			const save = fake.exportWorkspace.bind(fake);
			fake.exportWorkspace = () => {
				throw new Error("export failed (500)");
			};
			const { reserved } = await credits(computer);
			await startMaintenance(config, computer, "stop");
			await runFailing(computer);
			expect(fake.running).toBe(true);
			expect(await computerStatus(config, computer)).toMatchObject({ state: "running", holds: 1 });
			expect(await computerClientState(config, computer)).toMatchObject({
				status: "awake",
				failed: { action: "stop", emptied: false },
			});
			expect((await credits(computer)).reserved).toBe(reserved);

			await releaseHold(config, computer, (await inAccount(computer, (sql) => sql.query<{ id: string }>("SELECT id FROM computer_holds"))).rows[0]!.id);
			now += 10 * MINUTE;
			await runFailing(computer);
			expect(fake.running).toBe(true);
			expect((await computerClientState(config, computer)).failed).toMatchObject({ action: "sleep", emptied: false });

			fake.exportWorkspace = save;
			await startMaintenance(config, computer, "stop");
			await alarm(computer);
			expect(fake.running).toBe(false);
			expect(await computerClientState(config, computer)).toMatchObject({ status: "off" });
			expect((await computerClientState(config, computer)).failed).toBeUndefined();
			expect((await credits(computer)).reserved).toBe(0);
		});

		it("stops a computer that keeps its files while it sleeps, also when its save fails", async () => {
			const { accountId: computer } = await account("Pausable", 1_000);
			const fake = pausing(computer);
			await acquire(computer, "b1");
			fake.files.set("/home/shared/report.md", { owner: "bot", mode: 0o644, data: "never saved" });
			fake.exportWorkspace = () => {
				throw new Error("export failed (500)");
			};
			await startMaintenance(config, computer, "stop");
			await runFailing(computer);
			expect(fake.running).toBe(false);
			expect(await computerClientState(config, computer)).toMatchObject({ status: "off" });
			expect((await computerClientState(config, computer)).failed).toBeUndefined();
			await acquire(computer, "b1");
			expect(fake.files.has("/home/shared/report.md")).toBe(true);
		});

		it("stays awake while its save before sleep fails, and after an hour sleeps and says what was lost", async () => {
			const { accountId: computer } = await account("Unsavable", 1_000);
			const fake = fakeOf(computer);
			const save = fake.exportWorkspace.bind(fake);
			const broken = () => {
				throw new Error("export failed (500)");
			};
			const failed = async () => (await computerClientState(config, computer)).failed;
			const idle = async () => {
				now += 10 * MINUTE;
				await runFailing(computer);
			};
			await releaseHold(config, computer, await acquire(computer, "b1"));
			fake.files.set("/home/shared/report.md", { owner: "bot", mode: 0o644, data: "a day of work" });
			fake.exportWorkspace = broken;
			await idle();
			expect(fake.running).toBe(true);
			expect(await failed()).toMatchObject({ action: "sleep", emptied: false });
			fake.exportWorkspace = save;
			await idle();
			expect(fake.running).toBe(false);
			expect(await failed()).toBeUndefined();

			await releaseHold(config, computer, await acquire(computer, "b1"));
			expect(fake.files.has("/home/shared/report.md")).toBe(true);
			fake.exportWorkspace = broken;
			for (let tries = 0; tries < 4; tries++) await idle();
			now += MINUTE;
			await releaseHold(config, computer, await acquire(computer, "b1"));
			for (let tries = 0; tries < 6; tries++) await idle();
			expect(fake.running).toBe(true);
			await idle();
			expect(fake.running).toBe(false);
			expect(await failed()).toMatchObject({ action: "sleep", emptied: true });
			expect((await credits(computer)).reserved).toBe(0);
			await releaseHold(config, computer, await acquire(computer, "b1"));
			expect(await failed()).toMatchObject({ action: "sleep", emptied: true });
			fake.exportWorkspace = save;
			await idle();
			expect(await failed()).toBeUndefined();
		}, 60_000);

		it("a Stop pressed while the computer starts saves it and settles its reserved time", async () => {
			const { accountId: computer } = await account("Early", 1_000);
			const fake = fakeOf(computer);
			const provision = fake.provision.bind(fake);
			fake.provision = async (id) => {
				await provision(id);
				await startMaintenance(config, computer, "stop");
			};
			await acquire(computer, "b1");
			await alarm(computer);
			expect(fake.running).toBe(false);
			expect(await computerStatus(config, computer)).toMatchObject({ state: "stopped", holds: 0, savedGeneration: 1 });
			expect(await credits(computer)).toMatchObject({ reserved: 0, spent: unitCost("computer") });
		});

		it("a setup script that cannot be run does not throw away the filled computer", async () => {
			const { accountId: computer, client } = await account("Scripted", 1_000);
			const fake = fakeOf(computer);
			await inAccount(computer, (sql) => setComputerMeta(sql, computer, computer, "setup_script", "apt install jq"));
			fake.runSetup = () => Promise.reject(new Error("setup failed (502)"));
			const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
			await acquire(computer, "b1");
			logged.mockRestore();
			expect(fake.running).toBe(true);
			expect(await inAccount(computer, (sql) => computerMeta(sql, computer, "setup_result"))).toContain("setup failed (502)");
			expect(await (await client.post("/api/computer/setup", {})).json()).toMatchObject({ script: "apt install jq", failed: { output: "setup failed (502)" } });
		});

		it("says when a job could not start, and leaves the running computer as it was", async () => {
			const { accountId: computer } = await account("Unsaved", 1_000);
			await acquire(computer, "b1");
			const fake = fakeOf(computer);
			fake.files.set("/home/shared/report.md", { owner: "bot", mode: 0o644, data: "draft" });
			fake.exportWorkspace = () => {
				throw new Error("export failed (500)");
			};
			fake.calls.length = 0;
			await startMaintenance(config, computer, "update");
			const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
			await alarm(computer).catch(() => undefined);
			logged.mockRestore();
			expect(fake.calls).not.toContain(`destroy:${computer}`);
			expect(await computerClientState(config, computer)).toMatchObject({ status: "awake", failed: { action: "update", emptied: false } });
			expect(fake.files.has("/home/shared/report.md")).toBe(true);
		});

		it("runs from the route: one job at a time, shown as the computer's state", async () => {
			const { client } = await account("Routed", 1_000);
			const started = await client.post("/api/computer/maintenance", { action: "reset" });
			expect(started.status).toBe(200);
			expect(await started.json()).toMatchObject({ status: "maintenance", job: { action: "reset" } });
			const again = await client.post("/api/computer/maintenance", { action: "stop" });
			expect(await again.json()).toMatchObject({ job: { action: "reset" } });
		});
	});

	describe("awake only while used", () => {
		it("a screen out of sight stops holding the computer, which sleeps ten idle minutes later and closes the screen", async () => {
			const { accountId: computer } = await account("Hidden", 1_000);
			const screen = await openScreen(computer, "b1", "view");
			expect(await holds(computer)).toBe(1);
			screen.session.message("hidden");
			await until(async () => (await holds(computer)) === 0);
			expect(screen.closed()).toBe(false);
			now += 10 * MINUTE;
			await alarm(computer);
			expect(fakeOf(computer).running).toBe(false);
			await until(() => screen.closed());
		});

		it("a screen back in view holds the computer again, and keeps it awake while it stays in view", async () => {
			const { accountId: computer } = await account("Shown", 1_000);
			const screen = await openScreen(computer, "b1", "view");
			screen.session.message("hidden");
			await until(async () => (await holds(computer)) === 0);
			screen.session.message("visible");
			await until(async () => (await holds(computer)) === 1);
			for (let minute = 0; minute < 30; minute += 5) {
				now += 5 * MINUTE;
				await renewInView(computer, screen);
				await alarm(computer);
			}
			expect(fakeOf(computer).running).toBe(true);
			screen.session.closed();
		});

		it("the owner in control keeps the computer while the tab is hidden, until the hold's time runs out", async () => {
			const { accountId: computer } = await account("Controller", 1_000);
			const screen = await openScreen(computer, "b1", "control");
			await screen.session.message("hidden");
			expect(await holds(computer)).toBe(1);
			for (let minute = 0; minute < 10; minute += 5) {
				now += 5 * MINUTE;
				await alarm(computer);
			}
			expect(fakeOf(computer).running).toBe(true);
			now += 5 * MINUTE;
			await alarm(computer);
			expect(fakeOf(computer).running).toBe(false);
		});

		it("a view passes input only while the owner holds control, on the same connection", async () => {
			const { accountId: computer } = await account("Taker", 1_000);
			const screen = await openScreen(computer, "b1", "view");
			const fake = fakeOf(computer);
			screen.session.message(rfb("RFB 003.008\n"));
			screen.session.message(new Uint8Array([1]));
			screen.session.message(new Uint8Array([1]));
			const click = new Uint8Array([5, 1, 0, 10, 0, 10]);
			fake.vncReceived.length = 0;
			screen.session.message(click);
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(fake.vncReceived).toHaveLength(0);
			await setComputerControl(config, computer, "b1", true);
			await until(() => {
				screen.session.message(click);
				return fake.vncReceived.length > 0;
			});
			screen.session.closed();
		});

		it("Stop closes open screens, so one shown again cannot wake the computer the owner stopped", async () => {
			const { accountId: computer } = await account("Stopper", 1_000);
			const screen = await openScreen(computer, "b1", "view");
			await startMaintenance(config, computer, "stop");
			await alarm(computer);
			expect((await computerStatus(config, computer)).state).toBe("stopped");
			await until(() => screen.closed());
			expect(await computerClientState(config, computer)).toMatchObject({ status: "off" });
		});

		it("after two hours awake, a screen in view no longer keeps the computer up", async () => {
			const { accountId: computer } = await account("Watcher", 1_000);
			const screen = await openScreen(computer, "b1", "view");
			for (let minute = 5; minute < 120; minute += 5) {
				now += 5 * MINUTE;
				await renewInView(computer, screen);
				await alarm(computer);
			}
			expect(fakeOf(computer).running).toBe(true);
			now += 5 * MINUTE;
			await renewInView(computer, screen);
			await alarm(computer);
			expect(fakeOf(computer).running).toBe(false);
			expect(await computerStatus(config, computer)).toMatchObject({ state: "stopped", stoppedReason: "uptime", holds: 0 });
		});

		it("the owner in control keeps the computer past two hours", async () => {
			const { accountId: computer } = await account("Keeper", 1_000);
			const screen = await openScreen(computer, "b1", "control");
			for (let minute = 5; minute <= 125; minute += 5) {
				now += 5 * MINUTE;
				await renewInView(computer, screen);
				await alarm(computer);
			}
			expect(fakeOf(computer).running).toBe(true);
			screen.session.closed();
		});

		it("a computer woken again after its two hours ran out gets two new hours", async () => {
			const { accountId: computer } = await account("Again", 1_000);
			const first = await openScreen(computer, "b1", "view");
			for (let minute = 5; minute <= 120; minute += 5) {
				now += 5 * MINUTE;
				await renewInView(computer, first);
				await alarm(computer);
			}
			expect(await computerStatus(config, computer)).toMatchObject({ state: "stopped", stoppedReason: "uptime" });
			const second = await openScreen(computer, "b1", "view");
			for (let minute = 5; minute <= 60; minute += 5) {
				now += 5 * MINUTE;
				await renewInView(computer, second);
				await alarm(computer);
			}
			expect(fakeOf(computer).running).toBe(true);
			second.session.closed();
		}, 60_000);
	});

	describe("teaching by showing", () => {
		it("records the owner's demonstration on the control screen, drafts a skill from it, and forgets it once saved", async () => {
			const { client, accountId: computer, bot } = await account("Teacher", 1_000);
			const screen = await openScreen(computer, bot.id, "control");
			const sessionId = await startTeaching(client, computer, bot.id, "open this week's report", screen.session);
			expect((await computerClientState(config, computer)).recordings).toEqual([{ botId: bot.id, sessionId, startedAt: expect.any(Number) }]);
			const send = (bytes: number[]) => screen.session.message(new Uint8Array(bytes));
			send([...rfb("RFB 003.008\n")]);
			send([1]);
			send([1]);
			send([5, 1, 0, 20, 0, 30, 5, 0, 0, 20, 0, 30]);
			for (const char of "Q3") send([4, 1, 0, 0, 0, 0, 0, char.charCodeAt(0)]);
			const recorded = async () =>
				(
					await harness.database.query<{ steps: number; typing: string }>(
						"SELECT (SELECT COUNT(*)::int FROM teach_steps WHERE session_id = $1) AS steps, typing FROM teach_sessions WHERE id = $1",
						[sessionId],
					)
				).rows[0];
			await expect.poll(recorded, { timeout: 10_000 }).toEqual({ steps: 1, typing: "Q3" });

			await harness.script(['{"name": "Open the report", "description": "weekly", "content": "1. Click Reports"}']);
			const stopped = await client.post(`/api/bots/${bot.id}/teach/${sessionId}/stop`, {});
			expect(await stopped.json()).toEqual({ name: "Open the report", description: "weekly", content: "1. Click Reports" });
			expect((await computerClientState(config, computer)).recordings).toBeUndefined();
			const { requests } = (await (await fetch(`${harness.models.url.replace(/\/v1$/, "")}/__requests`)).json()) as { requests: { user: string }[] };
			const asked = requests.findLast((request) => request.user.includes("open this week's report"))!.user;
			expect(asked).toContain("click at 20,30");
			expect(asked).toContain('type "Q3"');
			screen.session.closed();

			const card = (await harness.database.query<{ id: string }>("SELECT id FROM host_entries WHERE bot_id = $1 AND entry->'card'->>'type' = 'skill-draft'", [bot.id])).rows[0]!;
			expect((await client.post(`/api/bots/${bot.id}/entries/${card.id}/save-skill`, { name: "Open the report", description: "weekly", content: "1. Click Reports" })).status).toBe(200);
			expect((await harness.database.query("SELECT 1 FROM teach_sessions WHERE bot_id = $1", [bot.id])).rowCount).toBe(0);
		}, 60_000);

		it("a stop right after the owner's last input still drafts from every step they showed", async () => {
			const { client, accountId: computer, bot } = await account("Quick Teacher", 1_000);
			const screen = await openScreen(computer, bot.id, "control");
			const sessionId = await startTeaching(client, computer, bot.id, "export the list", screen.session);
			const send = (bytes: number[]) => screen.session.message(new Uint8Array(bytes));
			send([...rfb("RFB 003.008\n")]);
			send([1]);
			send([1]);
			send([5, 1, 1, 44, 0, 80, 5, 0, 1, 44, 0, 80]);
			for (const char of "Q3") send([4, 1, 0, 0, 0, 0, 0, char.charCodeAt(0)]);
			send([4, 1, 0, 0, 0, 0, 0xff, 0x0d]);
			await harness.script(['{"name": "Export", "description": "weekly", "content": "1. Export"}']);
			expect((await client.post(`/api/bots/${bot.id}/teach/${sessionId}/stop`, {})).status).toBe(200);
			const { requests } = (await (await fetch(`${harness.models.url.replace(/\/v1$/, "")}/__requests`)).json()) as { requests: { user: string }[] };
			const asked = requests.findLast((request) => request.user.includes("export the list"))!.user;
			expect(asked).toContain("click at 300,80");
			expect(asked).toContain('type "Q3"');
			expect(asked).toContain("press Enter");
			screen.session.closed();
		}, 60_000);

		it("a stop waits for a step another process is still writing, and refuses a step after it", async () => {
			const { client, accountId, bot } = await account("Ordered Teacher", 0);
			const { sessionId } = (await (await client.post(`/api/bots/${bot.id}/teach`, { goal: "open the report" })).json()) as { sessionId: string };
			let release!: () => void;
			const gate = new Promise<void>((resolve) => (release = resolve));
			let entered!: () => void;
			const holding = new Promise<void>((resolve) => (entered = resolve));
			const writing = inAccount(accountId, async (sql) => {
				const index = await new Teaching(sql, accountId, bot.id).recordStep(sessionId, { kind: "navigate", url: "https://example.com/report" });
				entered();
				await gate;
				return index;
			});
			await holding;
			await harness.script(['{"name": "Open the report", "description": "weekly", "content": "1. Open it"}']);
			const stopping = client.post(`/api/bots/${bot.id}/teach/${sessionId}/stop`, {});
			const waiting = async () =>
				(
					await harness.database.query<{ n: number }>(
						"SELECT COUNT(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
					)
				).rows[0]!.n;
			await expect.poll(waiting, { timeout: 10_000 }).toBe(1);
			release();
			expect(await writing).toBe(0);
			expect((await stopping).status).toBe(200);
			const { requests } = (await (await fetch(`${harness.models.url.replace(/\/v1$/, "")}/__requests`)).json()) as { requests: { user: string }[] };
			expect(requests.findLast((request) => request.user.includes("open the report"))!.user).toContain("open https://example.com/report");
			await expect(
				inAccount(accountId, (sql) => new Teaching(sql, accountId, bot.id).recordStep(sessionId, { kind: "scroll", dy: 100 })),
			).rejects.toThrow("This teaching session has stopped.");
		}, 60_000);

		it("never stores protected input, and a discarded recording is gone without a draft", async () => {
			const { client, accountId, bot } = await account("Shower", 0);
			const { sessionId } = (await (await client.post(`/api/bots/${bot.id}/teach`, { goal: "sign in" })).json()) as { sessionId: string };
			const kept = await inAccount(accountId, (sql) =>
				new Teaching(sql, accountId, bot.id).recordStep(sessionId, { kind: "protected-input", target: "Password", value: "hunter2" } as never),
			);
			expect(kept).toBeUndefined();
			expect((await harness.database.query("SELECT 1 FROM teach_steps WHERE session_id = $1", [sessionId])).rowCount).toBe(0);
			expect((await client.post(`/api/bots/${bot.id}/teach/${sessionId}/discard`, {})).status).toBe(200);
			expect((await harness.database.query("SELECT 1 FROM teach_sessions WHERE id = $1", [sessionId])).rowCount).toBe(0);
			expect((await client.post(`/api/bots/${bot.id}/teach/${sessionId}/stop`, {})).status).toBe(404);
		}, 60_000);
	});

	async function renewInView(computer: string, screen: Awaited<ReturnType<typeof openScreen>>) {
		if (screen.closed()) return;
		screen.session.message("visible");
		await until(async () => {
			const { rows } = await inAccount(computer, (sql) =>
				sql.query<{ expires: string | null }>("SELECT max(expires_at) AS expires FROM computer_holds WHERE computer = $1", [computer]),
			);
			return Number(rows[0]?.expires ?? 0) >= now + 10 * MINUTE;
		});
	}
});

function rfb(text: string): Uint8Array {
	return new TextEncoder().encode(text);
}
