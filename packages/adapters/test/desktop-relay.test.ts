import { openFanout, type Fanout, withLease } from "@heygofer/db";
import { createTestDatabase, type TestDatabase, testServerUrl } from "@heygofer/db/testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	createDesktopRelay,
	DesktopGone,
	type DesktopRequest,
	desktopExec,
	desktopFetch,
	desktopLink,
	desktopOnline,
	desktopScreen,
} from "../src/desktop/index.ts";

const ACCOUNT = "acct-desktop";

describe.skipIf(!testServerUrl)("desktop relay", () => {
	let database: TestDatabase;
	const open: { pool: pg.Pool; fanout: Fanout }[] = [];

	beforeAll(async () => {
		database = await createTestDatabase();
	}, 120_000);

	afterAll(async () => {
		for (const { pool, fanout } of open) {
			await fanout.close().catch(() => undefined);
			await pool.end().catch(() => undefined);
		}
		await database?.drop();
	});

	async function process() {
		const pool = new pg.Pool({ connectionString: database.runtimeUrl, max: 4 });
		const fanout = await openFanout({ connectionString: database.runtimeUrl });
		open.push({ pool, fanout });
		return { pool, fanout, relay: createDesktopRelay(pool, fanout) };
	}

	const collect = async (stream: AsyncIterable<string>) => {
		let text = "";
		for await (const piece of stream) text += piece;
		return text;
	};

	const kept = async (accountId: string) => {
		const owner = new pg.Client({ connectionString: database.ownerUrl });
		await owner.connect();
		const { rows } = await owner.query<{ id: string }>("SELECT id FROM desktop_requests WHERE account_id = $1", [
			accountId,
		]);
		await owner.end();
		return rows.map((row) => row.id);
	};

	it("gives a run in another process a streamed local-model reply and a desktopExec result", async () => {
		const holder = await process();
		const runner = await process();
		const asked: DesktopRequest[] = [];
		const longAnswer = Array.from({ length: 4_000 }, (_, i) => `token${i} `).join("");
		let release!: () => void;
		const holding = withLease(holder.pool, `desktop:${ACCOUNT}`, { ttlMs: 5_000 }, async (lease) => {
			const stop = holder.relay.hold(ACCOUNT, lease, async function* (request) {
				asked.push(request);
				if (request.kind === "exec") {
					yield JSON.stringify({ ok: true, output: `ran: ${request.command}`, exitCode: 0 });
					return;
				}
				for (let at = 0; at < longAnswer.length; at += 37) yield longAnswer.slice(at, at + 37);
			});
			await new Promise<void>((resolve) => (release = resolve));
			stop();
		});
		await expect
			.poll(
				async () => (await runner.pool.query("SELECT 1 FROM leases WHERE key = $1", [`desktop:${ACCOUNT}`])).rowCount,
			)
			.toBe(1);

		const reply = await collect(
			runner.relay.ask(ACCOUNT, { kind: "tunnel", target: "localhost:11434", request: "POST /v1/chat/completions" }),
		);
		expect(reply).toBe(longAnswer);
		const exec = await collect(
			runner.relay.ask(ACCOUNT, { kind: "exec", botId: "b1", session: "s1", command: "uname -a" }),
		);
		expect(JSON.parse(exec)).toEqual({ ok: true, output: "ran: uname -a", exitCode: 0 });
		expect(asked.map((request) => request.kind)).toEqual(["tunnel", "exec"]);
		await expect.poll(() => kept(ACCOUNT)).toEqual([]);
		release();
		await holding;
	}, 60_000);

	it("fails a request cleanly when the holder dies mid-request, and never sends it again", async () => {
		const holder = await process();
		const runner = await process();
		let runs = 0;
		let started!: () => void;
		const midRequest = new Promise<void>((resolve) => (started = resolve));
		void withLease(holder.pool, `desktop:${ACCOUNT}`, { ttlMs: 1_000 }, async (lease) => {
			holder.relay.hold(ACCOUNT, lease, async function* () {
				runs++;
				started();
				yield "partial ";
				await new Promise(() => undefined);
			});
			await new Promise(() => undefined);
		}).catch(() => undefined);
		await expect
			.poll(
				async () => (await runner.pool.query("SELECT 1 FROM leases WHERE key = $1", [`desktop:${ACCOUNT}`])).rowCount,
			)
			.toBe(1);

		const asking = collect(
			runner.relay.ask(ACCOUNT, { kind: "exec", botId: "b1", session: "s1", command: "rm -rf build" }),
		);
		await midRequest;
		await open[open.length - 2]!.fanout.close();
		await holder.pool.end();
		await expect(asking).rejects.toBeInstanceOf(DesktopGone);
		await expect(asking).rejects.toThrow("not sent again. It may have happened: look before doing it again.");

		const replacement = await process();
		let replayed = 0;
		let release!: () => void;
		const held = withLease(replacement.pool, `desktop:${ACCOUNT}`, { ttlMs: 5_000 }, async (lease) => {
			const stop = replacement.relay.hold(ACCOUNT, lease, async function* () {
				replayed++;
				yield "x";
			});
			await new Promise<void>((resolve) => (release = resolve));
			stop();
		});
		await new Promise((resolve) => setTimeout(resolve, 500));
		expect(runs).toBe(1);
		expect(replayed).toBe(0);
		release();
		await held;
	}, 60_000);

	it("never runs a command whose run died before the computer took it, and keeps no old requests", async () => {
		const account = "acct-late";
		const owner = new pg.Client({ connectionString: database.ownerUrl });
		await owner.connect();
		const request = (command: string) => JSON.stringify({ kind: "exec", botId: "b1", session: "s1", command });
		for (const [id, state, age] of [
			["late-stale", "queued", "3 minutes"],
			["late-waiting", "queued", "90 seconds"],
			["late-old", "taken", "5 minutes"],
			["late-fresh", "queued", "0 minutes"],
		])
			await owner.query(
				"INSERT INTO desktop_requests (id, account_id, kind, request, state, created_at) VALUES ($1, $2, 'exec', $3, $4, now() - $5::interval)",
				[id, account, request(id!), state, age],
			);
		await owner.end();
		const holder = await process();
		const ran: string[] = [];
		await withLease(holder.pool, `desktop:${account}`, { ttlMs: 5_000 }, async (lease) => {
			const stop = holder.relay.hold(account, lease, async function* (asked) {
				if (asked.kind === "exec") ran.push(asked.command);
				yield "done";
			});
			await expect.poll(() => kept(account), { timeout: 5_000 }).toEqual(["late-waiting"]);
			stop();
		});
		expect(ran).toEqual(["late-fresh"]);
	}, 30_000);

	it("fails a request whose holder died even when another took over at once", async () => {
		const account = "acct-takeover";
		const holder = await process();
		const runner = await process();
		let started!: () => void;
		const midRequest = new Promise<void>((resolve) => (started = resolve));
		const first = withLease(holder.pool, `desktop:${account}`, { ttlMs: 5_000 }, async (lease) => {
			const stop = holder.relay.hold(account, lease, async function* () {
				started();
				yield "partial ";
				await new Promise(() => undefined);
			});
			await midRequest;
			stop();
		});
		await expect
			.poll(
				async () => (await runner.pool.query("SELECT 1 FROM leases WHERE key = $1", [`desktop:${account}`])).rowCount,
			)
			.toBe(1);
		const asking = collect(
			runner.relay.ask(account, { kind: "exec", botId: "b1", session: "s1", command: "make" }, { timeoutMs: 20_000 }),
		);
		const failed = expect(asking).rejects.toThrow("not sent again");
		await first;
		const replacement = await process();
		let replayed = 0;
		await withLease(replacement.pool, `desktop:${account}`, { ttlMs: 5_000 }, async (lease) => {
			const stop = replacement.relay.hold(account, lease, async function* () {
				replayed++;
				yield "x";
			});
			await failed;
			stop();
		});
		expect(replayed).toBe(0);
	}, 30_000);

	it("does not say that a command may have happened when the computer left before it took the command", async () => {
		const account = "acct-untaken";
		const holder = await process();
		const runner = await process();
		const asking = withLease(holder.pool, `desktop:${account}`, { ttlMs: 5_000 }, async () => {
			const answer = collect(
				runner.relay.ask(account, { kind: "exec", botId: "b1", session: "s1", command: "send-invoice" }),
			).catch((error: unknown) => String(error));
			await expect.poll(() => kept(account)).toHaveLength(1);
			return { answer };
		});
		expect(await (await asking).answer).toBe("DesktopGone: Your computer stopped answering before it got the request.");
		expect(await kept(account)).toEqual([]);
	}, 30_000);

	it("still says that a taken command may have happened when the database fails until its deadline", async () => {
		const account = "acct-brownout";
		const holder = await process();
		const runner = await process();
		await withLease(holder.pool, `desktop:${account}`, { ttlMs: 5_000 }, async (lease) => {
			const stop = holder.relay.hold(account, lease, async function* () {
				runner.pool.connect = () => Promise.reject(new Error("the database is away"));
				await new Promise(() => undefined);
				yield "never";
			});
			const asking = collect(
				runner.relay.ask(
					account,
					{ kind: "exec", botId: "b1", session: "s1", command: "send-invoice" },
					{ timeoutMs: 3_000 },
				),
			);
			await expect(asking).rejects.toThrow("did not answer in time. It may have happened");
			stop();
		});
	}, 30_000);

	it("does not wait for an answer that was lost while the database was away", async () => {
		const account = "acct-lost-answer";
		const holder = await process();
		const runner = await process();
		const pools = [holder.pool, runner.pool];
		const connects = pools.map((pool) => pool.connect);
		const away = (done?: (error: Error) => void) => {
			const error = new Error("the database is away");
			return done ? done(error) : Promise.reject(error);
		};
		await withLease(holder.pool, `desktop:${account}`, { ttlMs: 30_000 }, async (lease) => {
			const stop = holder.relay.hold(account, lease, async function* () {
				for (const pool of pools) pool.connect = away as typeof pool.connect;
				setTimeout(() => pools.forEach((pool, at) => (pool.connect = connects[at]!)), 2_500);
				yield "sent";
			});
			const asking = collect(
				runner.relay.ask(
					account,
					{ kind: "exec", botId: "b1", session: "s1", command: "send-invoice" },
					{ timeoutMs: 20_000 },
				),
			);
			await expect(asking).rejects.toThrow("The request was not sent again. It may have happened");
			stop();
		});
	}, 30_000);

	it("says that a command may have run when one piece of its answer could not be sent, and passes on the app's own error", async () => {
		const account = "acct-lost-piece";
		const holder = await process();
		const runner = await process();
		await withLease(holder.pool, `desktop:${account}`, { ttlMs: 30_000 }, async (lease) => {
			const query = holder.pool.query;
			const stop = holder.relay.hold(account, lease, async function* (request) {
				if (request.kind === "exec" && request.command === "refused") throw new Error("The owner said no.");
				holder.pool.query = (() => {
					holder.pool.query = query;
					return Promise.reject(new Error("the database is away"));
				}) as typeof query;
				yield "sent";
			});
			const ask = (command: string) =>
				collect(
					runner.relay.ask(account, { kind: "exec", botId: "b1", session: "s1", command }, { timeoutMs: 20_000 }),
				);
			await expect(ask("send-invoice")).rejects.toThrow(
				"The answer from your computer was lost. It may have happened: look before doing it again.",
			);
			await expect(ask("refused")).rejects.toThrow(/^The owner said no\.$/);
			stop();
		});
	}, 30_000);

	it("sends nothing and says so at once when the socket closes while the sign-in is checked", async () => {
		const holder = await process();
		const runner = await process();
		const sent: string[] = [];
		let whileChecked = () => {};
		const link = desktopLink(
			{
				pool: holder.pool,
				relay: holder.relay,
				verifyTicket: async () => ({ accountId: "acct-check", sessionId: "s1" }),
				sessionLive: async () => {
					whileChecked();
					return true;
				},
				sessionRecheckMs: 0,
				answerWithinMs: 3_000,
			},
			"acct-check",
			{ send: (text) => void sent.push(text), close: () => undefined },
		);
		await link.message(JSON.stringify({ kind: "auth", ticket: "t" }));
		await expect.poll(() => desktopOnline(runner.pool, "acct-check"), { timeout: 10_000 }).toBe(true);
		whileChecked = () => link.closed();
		const answer = await desktopExec(runner.relay, "acct-check", {
			botId: "b1",
			session: "s1",
			command: "send-invoice",
		});
		expect(answer).toMatchObject({ ok: false });
		expect(JSON.stringify(answer)).not.toContain("may have happened");
		expect(sent).toEqual([]);
	}, 30_000);

	it("carries output full of quotes, line breaks and non-Latin text whole", async () => {
		const account = "acct-output";
		const holder = await process();
		const runner = await process();
		const outputs = [
			"\u6f22\u5b57".repeat(7_000),
			JSON.stringify({ a: '"\\\n' }, undefined, 2).repeat(1_500),
			"\u{1f600}".repeat(5_000),
			...[300, 318, 331, 340].map((quotes) => "a".repeat(6_000 - quotes) + '"'.repeat(quotes)),
		];
		await withLease(holder.pool, `desktop:${account}`, { ttlMs: 5_000 }, async (lease) => {
			const stop = holder.relay.hold(account, lease, async function* (request) {
				if (request.kind === "exec") yield outputs[Number(request.command)]!;
			});
			for (const [index, output] of outputs.entries())
				expect(
					(await collect(
						runner.relay.ask(account, { kind: "exec", botId: "b1", session: "s1", command: String(index) }),
					)) === output,
				).toBe(true);
			stop();
		});
	}, 30_000);

	it("fails a request at once as offline when it comes just after the desktop's socket closed", async () => {
		const holder = await process();
		const runner = await process();
		const sent: string[] = [];
		const link = desktopLink(
			{
				pool: holder.pool,
				relay: holder.relay,
				verifyTicket: async () => ({ accountId: "acct-closing", sessionId: "s1" }),
				sessionLive: async () => true,
			},
			"acct-closing",
			{ send: (text) => void sent.push(text), close: () => undefined },
		);
		await link.message(JSON.stringify({ kind: "auth", ticket: "t" }));
		await expect.poll(() => desktopOnline(runner.pool, "acct-closing"), { timeout: 10_000 }).toBe(true);
		link.closed();
		const started = Date.now();
		const request = btoa("GET / HTTP/1.1\r\nHost: nas.local\r\n\r\n");
		await expect(
			collect(runner.relay.ask("acct-closing", { kind: "tunnel", target: "nas.local:80", request })),
		).rejects.toThrow(DesktopGone);
		expect(Date.now() - started).toBeLessThan(5_000);
		expect(sent.filter((text) => text.includes("proxy-open"))).toEqual([]);
	}, 30_000);

	it("says that a command or a click may have happened when no answer came, and not that a look did", async () => {
		const holder = await process();
		const runner = await process();
		const command = { botId: "b1", session: "s1", command: "send-invoice" };
		const look = { botId: "b1", session: "s1", keptOut: [], actions: [{ kind: "wait" as const, ms: 1 }] };
		const click = { ...look, actions: [{ kind: "click" as const, x: 1, y: 1 }] };
		const doubt = " It may have happened: look before doing it again.";
		const late = "The owner's computer did not answer in time.";
		const cut = "The connection to the owner's computer ended before it answered.";
		for (const [account, ended] of [
			["acct-late", late],
			["acct-cut", cut],
		] as const) {
			const connect = async () => {
				const link = desktopLink(
					{
						pool: holder.pool,
						relay: holder.relay,
						verifyTicket: async () => ({ accountId: account, sessionId: "s1" }),
						sessionLive: async () => true,
						answerWithinMs: ended === late ? 50 : 60_000,
					},
					account,
					{
						send: (text) => {
							if (ended === cut && /"kind":"(exec|screen)"/.test(text)) setTimeout(() => link.closed(), 0);
						},
						close: () => undefined,
					},
				);
				await link.message(JSON.stringify({ kind: "auth", ticket: "t" }));
				await expect.poll(() => desktopOnline(runner.pool, account), { timeout: 10_000 }).toBe(true);
				return link;
			};
			const answers = [];
			for (const ask of [
				() => desktopExec(runner.relay, account, command),
				() => desktopScreen(runner.relay, account, click),
				() => desktopScreen(runner.relay, account, look),
			]) {
				const link = await connect();
				answers.push(await ask());
				link.closed();
				await expect.poll(() => desktopOnline(runner.pool, account), { timeout: 10_000 }).toBe(false);
			}
			expect(answers).toEqual([ended + doubt, ended + doubt, ended].map((error) => ({ ok: false, own: true, error })));
		}
	}, 60_000);

	it("opens an https page as a TLS tunnel to port 443 through the linked desktop", async () => {
		const holder = await process();
		const runner = await process();
		const opened: { host: string; port: number; tls?: boolean }[] = [];
		const link = desktopLink(
			{
				pool: holder.pool,
				relay: holder.relay,
				verifyTicket: async () => ({ accountId: "acct-https", sessionId: "s1" }),
				sessionLive: async () => true,
			},
			"acct-https",
			{
				send: (text) => {
					const frame = JSON.parse(text) as { kind: string; id: string; host: string; port: number; tls?: boolean };
					if (frame.kind !== "proxy-open") return;
					opened.push({ host: frame.host, port: frame.port, tls: frame.tls });
					const reply = "HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\nsecure";
					void link.message(JSON.stringify({ kind: "proxy-data", id: frame.id, data: btoa(reply) }));
					void link.message(JSON.stringify({ kind: "proxy-close", id: frame.id, reason: "end" }));
				},
				close: () => undefined,
			},
		);
		await link.message(JSON.stringify({ kind: "auth", ticket: "t", tls: true }));
		await expect.poll(() => desktopOnline(runner.pool, "acct-https"), { timeout: 10_000 }).toBe(true);
		const response = await desktopFetch(runner.relay, "acct-https", new URL("https://example.com/page"), {
			method: "GET",
			headers: {},
		});
		expect(await response.text()).toBe("secure");
		expect(opened).toEqual([{ host: "example.com", port: 443, tls: true }]);
		link.closed();
	}, 30_000);

	it("says the computer is not reachable when no desktop is linked", async () => {
		const runner = await process();
		await expect(
			collect(runner.relay.ask("acct-nobody", { kind: "exec", botId: "b1", session: "s1", command: "ls" })),
		).rejects.toThrow("not reachable");
	});
});
