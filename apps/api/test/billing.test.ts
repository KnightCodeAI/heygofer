import { applyBilling, balance, billingChanges, billingView, computerHoursCredits, grantCredits, PLAN, plan, recordUsage, reserveFor, type StripeEvent, usageReport, usageSummary, usageTool } from "@heygofer/core/billing";
import { RoutineStore } from "@heygofer/core/routines";
import { closeAccount, deleteAccountRows } from "@heygofer/core/account";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { applyStripeEvent } from "@heygofer/adapters";
import { hmacHex } from "@heygofer/core/auth";
import { StripeBilling, TopUpTooSmall } from "@heygofer/adapters/providers/payment-wallet/stripe";
import { scopedDatabase } from "@heygofer/db";
import { testServerUrl } from "@heygofer/db/testing";
import type { Billing, UsageRow } from "@heygofer/protocol";
import type { Sql } from "@heygofer/ports";
import { createEmulator, type Emulator } from "emulate";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { accountWithBot, type ApiHarness, openApiHarness, socketTicket, uiSocket } from "./support/api-harness.ts";

const SECRET = "test-stripe-webhook-secret";
const STRIPE_KEY = "sk_test_knightcode_bots";
const noCharge = () => Promise.reject(new Error("the event carries the charge"));

describe.skipIf(!testServerUrl)("billing", () => {
	let harness: ApiHarness;
	let front = "";
	let pool: pg.Pool;
	let stripe: Emulator;
	let topUpProduct = "";

	beforeAll(async () => {
		harness = await openApiHarness();
		stripe = await createEmulator({ service: "stripe", port: 0, seed: { stripe: {} } } as never);
		topUpProduct = ((await (await stripeCall("/v1/products", { name: "HeyGofer credits" })).json()) as { id: string }).id;
		const started = await harness.start({
			idleMs: 30_000,
			stripe: { secretKey: STRIPE_KEY, apiUrl: stripe.url, webhookSecret: SECRET, topUpProduct },
		});
		front = started.base;
		pool = new pg.Pool({ connectionString: harness.database.runtimeUrl, max: 4 });
	}, 180_000);

	afterAll(async () => {
		await pool?.end();
		await stripe?.close();
		await harness?.close();
	});

	function stripeCall(path: string, form: Record<string, string>) {
		return fetch(`${stripe.url}${path}`, { method: "POST", headers: { authorization: `Bearer ${STRIPE_KEY}`, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form) });
	}
	const inAccount = <T>(accountId: string, work: (sql: Sql) => Promise<T>) => scopedDatabase(pool).account(accountId, work);
	const event = (type: string, object: Record<string, unknown>, created?: number): StripeEvent => ({
		id: `evt_${crypto.randomUUID()}`,
		type,
		...(created !== undefined ? { created } : {}),
		data: { object: { id: "obj", ...object } as never },
	});
	const deliver = async (body: StripeEvent, secret = SECRET) => {
		const raw = JSON.stringify(body);
		const t = Math.floor(Date.now() / 1000);
		return fetch(`${front}/hooks/stripe`, { method: "POST", headers: { "stripe-signature": `t=${t},v1=${await hmacHex(secret, `${t}.${raw}`)}`, "content-type": "application/json" }, body: raw });
	};
	const apply = async (accountId: string, stripeEvent: StripeEvent) =>
		inAccount(accountId, async (sql) => applyBilling(sql, accountId, (await billingChanges(stripeEvent, { fee: async () => 0, charge: noCharge }))!.changes));
	const credits = async (accountId: string) => (await inAccount(accountId, (sql) => balance(sql, accountId))).credits;

	it("a replayed invoice.paid credits once, and a forged signature changes nothing", async () => {
		const { accountId: account } = await accountWithBot(front, "Payer");
		const paid = event("invoice.paid", { id: "in_1", amount_paid: 1000, parent: { subscription_details: { metadata: { account } } } });
		expect((await deliver(paid, "wrong-secret")).status).toBe(401);
		expect(await credits(account)).toBe(0);
		for (let i = 0; i < 3; i++) expect((await deliver(paid)).status).toBe(200);
		expect(await credits(account)).toBe(computerHoursCredits(PLAN.includedComputerHours));
		expect(await inAccount(account, (sql) => plan(sql, account))).toBe("active");
		expect((await harness.database.query("SELECT 1 FROM billing_journal WHERE account_id = $1 AND kind = 'grant'", [account])).rowCount).toBe(1);
	}, 60_000);

	it("a $5 top-up with a $0.45 fee credits once with one receipt, a refund comes off once, and a $4 top-up is refused", async () => {
		const { client, accountId: account } = await accountWithBot(front, "Topper");
		const completed = event("checkout.session.completed", { metadata: { account, kind: "topup" }, payment_status: "paid", amount_total: 500, payment_intent: "pi_5" });
		const changes = await billingChanges(completed, { fee: async (intent) => (intent === "pi_5" ? 45 : 0), charge: noCharge });
		await inAccount(account, (sql) => applyBilling(sql, account, changes!.changes));
		await inAccount(account, (sql) => applyBilling(sql, account, changes!.changes));
		expect(await credits(account)).toBe(413);
		const billing = (await (await client.get("/api/billing")).json()) as Billing;
		expect(billing.receipts).toEqual([{ id: "topup:pi_5", at: expect.any(Number), amount: 5, fee: 0.45, credited: 4.13 }]);
		expect(billing.credits).toBe(4.13);
		const refund = async (total: number) => {
			const refunded = event("charge.refunded", { id: "ch_5", amount: 500, amount_refunded: total, payment_intent: "pi_5", metadata: { account } });
			const refundChanges = await billingChanges(refunded, { fee: async (intent) => (intent === "pi_5" ? 45 : 0), charge: noCharge });
			await inAccount(account, (sql) => applyBilling(sql, account, refundChanges!.changes));
		};
		await refund(250);
		expect(await credits(account)).toBe(413 - Math.floor((413 * 250) / 500));
		await refund(500);
		await refund(500);
		expect(await credits(account)).toBe(0);
		const billingApi = new StripeBilling({ secretKey: STRIPE_KEY, apiUrl: stripe.url, topUpProduct });
		await expect(billingApi.checkoutTopUp({ accountId: account, amountCents: 400, returnUrl: "https://bots.knightcode.dev/billing" })).rejects.toThrow(TopUpTooSmall);
		expect((await billingApi.checkoutTopUp({ accountId: account, amountCents: 500, returnUrl: "https://bots.knightcode.dev/billing" })).url).toMatch(/^https?:\/\//);
		expect(((await (await client.post("/api/billing/top-up", { amount: 15 })).json()) as { url: string }).url).toMatch(/^https?:\/\//);
		expect((await client.post("/api/billing/top-up", { amount: 4 })).status).toBe(400);
	}, 60_000);

	it("removes the Stripe customer of a checkout that was paid after the account was deleted", async () => {
		const { accountId: account } = await accountWithBot(front, "Gone");
		const customer = ((await (await stripeCall("/v1/customers", { email: "gone@example.com" })).json()) as { id: string }).id;
		await harness.database.query("INSERT INTO deleted_accounts (account_id, deleted_at) VALUES ($1, 1)", [account]);
		const trial = event("customer.subscription.created", { id: "sub_gone", status: "trialing", customer, metadata: { account } });
		for (let i = 0; i < 2; i++) expect((await deliver(trial)).status).toBe(200);
		const found = await fetch(`${stripe.url}/v1/customers/${customer}`, { headers: { authorization: `Bearer ${STRIPE_KEY}` } });
		expect(found.status === 404 || ((await found.json()) as { deleted?: boolean }).deleted).toBe(true);
		expect(await inAccount(account, (sql) => plan(sql, account))).toBe("none");
	}, 60_000);

	describe("an account that closed", () => {
		const asked: string[] = [];
		let answers: Record<string, unknown> = {};
		let status = 200;
		let payments: ReturnType<typeof createServer>;
		let settings = { secretKey: STRIPE_KEY, apiUrl: "" };
		beforeAll(async () => {
			payments = createServer((request, response) => {
				let body = "";
				request.on("data", (chunk) => (body += chunk)).on("end", () => {
					asked.push(`${request.method} ${request.url} ${body}`.trim());
					const answer = Object.entries(answers).find(([path]) => request.url!.startsWith(path))?.[1];
					response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(status === 200 ? (answer ?? {}) : { error: { code: "charge_already_refunded" } }));
				});
			});
			await new Promise<void>((resolve) => payments.listen(0, "127.0.0.1", resolve));
			settings = { secretKey: STRIPE_KEY, apiUrl: `http://127.0.0.1:${(payments.address() as AddressInfo).port}` };
		});
		afterAll(() => new Promise((resolve) => payments.close(resolve)));
		beforeEach(() => {
			asked.length = 0;
			answers = {};
			status = 200;
		});
		const close = (account: string, at: number) => harness.database.query("INSERT INTO deleted_accounts (account_id, deleted_at) VALUES ($1, $2)", [account, at]);
		const refund = (account: string, id: string, kind = "payment_intent") => `POST /v1/refunds ${new URLSearchParams({ [kind]: id, reason: "requested_by_customer", "metadata[account]": account })}`;
		const happened = async (account: string, type: string, object: Record<string, unknown>, at: number, stripe: { secretKey?: string; apiUrl?: string } = settings, database = scopedDatabase(pool)) =>
			applyStripeEvent(database, stripe, account, (await billingChanges(event(type, { metadata: { account, kind: "topup" }, ...object }, at), { fee: async () => 45, charge: noCharge }))!.changes);
		const topUp = (intent: string) => ["checkout.session.completed", { payment_status: "paid", amount_total: 500, payment_intent: intent }] as const;
		const closingDuring = (account: string, at: number): ReturnType<typeof scopedDatabase> => {
			const database = scopedDatabase(pool);
			return {
				...database,
				system: (label, work) => database.system(label, work),
				account: async (id, work) => {
					const result = await database.account(id, work);
					await close(account, at);
					return result;
				},
			};
		};

		it("gets back a top-up paid after it closed, once, and keeps a used one", async () => {
			const { accountId: gone } = await accountWithBot(front, "Gone payer");
			await happened(gone, ...topUp("pi_used"), 999);
			expect(await credits(gone)).toBe(413);
			await close(gone, 1_000_500);
			await happened(gone, ...topUp("pi_used"), 999);
			expect(asked).toEqual([]);
			await happened(gone, ...topUp("pi_late"), 1_000);
			status = 400;
			await happened(gone, ...topUp("pi_late"), 1_000);
			expect(asked).toEqual(Array(2).fill(refund(gone, "pi_late")));
			expect(await credits(gone)).toBe(413);
			await expect(happened(gone, ...topUp("pi_late"), 1_000, {})).rejects.toThrow("Stripe's key is needed to refund a payment");
			await expect(applyStripeEvent(scopedDatabase(pool), {}, gone, [{ type: "customer", id: "cus_late" }])).rejects.toThrow("Stripe's key is needed to remove a customer");
		}, 60_000);

		it("gets back a top-up paid before it closed that was never credited, unless nothing can say so", async () => {
			const { accountId: gone } = await accountWithBot(front, "Uncredited payer");
			await close(gone, 1_000_500);
			await happened(gone, ...topUp("pi_missed"), 900);
			expect(asked).toEqual([refund(gone, "pi_missed")]);
			const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
			try {
				await close("acct-without-rows", 1_000_500);
				await scopedDatabase(pool).system("test: a left-over deletion", (sql) => deleteAccountRows(sql, "acct-without-rows"));
				await happened("acct-without-rows", ...topUp("pi_unknown"), 900);
				expect(asked).toHaveLength(1);
				expect(logged).toHaveBeenCalledWith(expect.stringContaining("topup:pi_unknown was paid before it closed"));
			} finally {
				logged.mockRestore();
			}
		}, 60_000);

		it("gets back a top-up that was never credited also when its deletion is finished, and not a credited one", async () => {
			const { client, accountId: gone } = await accountWithBot(front, "Deleted payer");
			await happened(gone, ...topUp("pi_credited"), 900);
			const handle = `paid${crypto.randomUUID().slice(0, 8)}`;
			expect((await client.post("/api/account/handle", { handle })).status).toBe(200);
			expect((await client.post("/api/account/delete", { confirm: handle })).status).toBe(200);
			expect((await harness.database.query("SELECT 1 FROM accounts WHERE id = $1", [gone])).rowCount).toBe(0);
			await scopedDatabase(pool).system("test: a second pass", (sql) => deleteAccountRows(sql, gone));
			await happened(gone, ...topUp("pi_credited"), 900);
			expect(asked).toEqual([]);
			await happened(gone, ...topUp("pi_missed"), 900);
			expect(asked).toEqual([refund(gone, "pi_missed")]);
		}, 60_000);

		it("gets back a plan period paid after it closed, whether the invoice names its payment or Stripe is asked for it", async () => {
			const { accountId: gone } = await accountWithBot(front, "Renewed");
			await close(gone, 1_000_500);
			const invoice = (id: string, more = {}) => ["invoice.paid", { id, amount_paid: 1000, ...more }] as const;
			await happened(gone, ...invoice("in_before", { payment_intent: "pi_before" }), 900);
			expect(asked).toEqual([]);
			await happened(gone, ...invoice("in_old", { payment_intent: "pi_named" }), 2_000);
			answers = { "/v1/invoice_payments": { data: [{ payment: { type: "payment_intent", payment_intent: "pi_asked" } }] } };
			await happened(gone, ...invoice("in_new"), 2_000);
			expect(asked).toEqual([refund(gone, "pi_named"), "GET /v1/invoice_payments?invoice=in_new&status=paid&limit=100", refund(gone, "pi_asked")]);
			asked.length = 0;
			answers = { "/v1/invoice_payments": { data: [{ payment: { type: "charge", charge: "ch_old" } }] } };
			await happened(gone, ...invoice("in_charge"), 2_000);
			expect(asked.slice(1)).toEqual([refund(gone, "ch_old", "charge")]);
			answers = { "/v1/invoice_payments": { data: [{ payment: { type: "payment_record", payment_record: "pr_1" } }] } };
			const hoursAgo = (hours: number) => Math.floor(Date.now() / 1_000) - hours * 3_600;
			await expect(happened(gone, ...invoice("in_none"), hoursAgo(23))).rejects.toThrow("Stripe names no payment of invoice:in_none");
			const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
			try {
				await happened(gone, ...invoice("in_none"), hoursAgo(25));
				expect(logged).toHaveBeenCalledWith(expect.stringContaining("Stripe names no payment of invoice:in_none"));
			} finally {
				logged.mockRestore();
			}
			expect(asked.filter((request) => request.startsWith("POST"))).toHaveLength(1);
			asked.length = 0;
			answers = { "/v1/invoice_payments": { data: [{ payment: { type: "payment_record", payment_record: "pr_1" } }, { payment: { type: "payment_intent", payment_intent: "pi_part" } }] } };
			const partly = vi.spyOn(console, "error").mockImplementation(() => undefined);
			try {
				await happened(gone, ...invoice("in_mixed"), 2_000);
				expect(partly.mock.calls).toEqual([[expect.stringMatching(/pr_1.*invoice:in_mixed.*Look in Stripe/)]]);
			} finally {
				partly.mockRestore();
			}
			expect(asked.slice(1)).toEqual([refund(gone, "pi_part")]);
			expect(await credits(gone)).toBe(0);
		}, 60_000);

		const heldOpen = () => {
			const database = scopedDatabase(pool);
			const written = Promise.withResolvers<void>();
			const commit = Promise.withResolvers<void>();
			const held: ReturnType<typeof scopedDatabase> = {
				...database,
				system: (label, work) => database.system(label, work),
				account: (id, work) =>
					database.account(id, async (sql) => {
						const result = await work(sql);
						written.resolve();
						await commit.promise;
						return result;
					}),
			};
			return { held, written: written.promise, commit: commit.resolve };
		};
		const forAMoment = (work: Promise<unknown>) => Promise.race([work, new Promise((resolve) => setTimeout(resolve, 500))]);

		it("lists a top-up whose credit is still being written when its rows are deleted", async () => {
			const { accountId: gone } = await accountWithBot(front, "Overlapping payer");
			await happened(gone, ...topUp("pi_old"), 900);
			await close(gone, 1_000_500);
			const { held, written, commit } = heldOpen();
			const credit = held.account(gone, (sql) => grantCredits(sql, gone, 413, "topup:pi_new"));
			await written;
			const deletion = scopedDatabase(pool).system("test: rows", (sql) => deleteAccountRows(sql, gone));
			await forAMoment(deletion);
			commit();
			await Promise.all([credit, deletion]);
			const { rows } = await harness.database.query("SELECT credited_top_ups FROM deleted_accounts WHERE account_id = $1", [gone]);
			expect((rows[0] as { credited_top_ups: string[] }).credited_top_ups.sort()).toEqual(["topup:pi_new", "topup:pi_old"]);
			await happened(gone, ...topUp("pi_new"), 900);
			expect(asked).toEqual([]);
		}, 60_000);

		it("is credited or refunded, never both, when the event comes twice while the account closes", async () => {
			const { accountId: gone } = await accountWithBot(front, "Twice told");
			const { held, written, commit } = heldOpen();
			const first = happened(gone, ...topUp("pi_twice"), 900, settings, held);
			await written;
			const closing = scopedDatabase(pool).system("test: close", (sql) => closeAccount(sql, gone));
			await forAMoment(closing);
			const second = happened(gone, ...topUp("pi_twice"), 900);
			await forAMoment(second);
			commit();
			await Promise.all([first, closing, second]);
			expect(await credits(gone)).toBe(413);
			expect(asked).toEqual([]);
		}, 60_000);

		it("gets no credit once it is closed, also when the event was read before", async () => {
			const { accountId: gone } = await accountWithBot(front, "Closed first");
			const database = scopedDatabase(pool);
			const closedJustBefore: typeof database = {
				...database,
				system: (label, work) => database.system(label, work),
				account: async (id, work) => {
					await close(gone, 1_000_500);
					return database.account(id, work);
				},
			};
			await happened(gone, ...topUp("pi_after"), 900, settings, closedJustBefore);
			expect(await credits(gone)).toBe(0);
			expect(asked).toEqual([refund(gone, "pi_after")]);
		}, 60_000);

		it("gets back what is written down while it closes, and its customer goes", async () => {
			const { accountId: closing } = await accountWithBot(front, "Closing payer");
			await happened(closing, ...topUp("pi_meanwhile"), 1_000, settings, closingDuring(closing, 1_000_500));
			expect(asked).toEqual([refund(closing, "pi_meanwhile")]);
			const { accountId: other } = await accountWithBot(front, "Closing customer");
			await applyStripeEvent(closingDuring(other, Date.now()), settings, other, [{ type: "customer", id: "cus_meanwhile" }]);
			expect(asked.slice(1)).toEqual(["DELETE /v1/customers/cus_meanwhile"]);
		}, 60_000);
	});

	it("counts a customer that is gone in Stripe as nothing to cancel, and no other failure", async () => {
		let deleted = true;
		const gone = createServer((request, response) => {
			const customer = request.url!.startsWith("/v1/customers/");
			response.writeHead(customer ? 200 : 400, { "content-type": "application/json" }).end(JSON.stringify(customer ? { id: "cus_gone", deleted } : { error: { code: "resource_missing" } }));
		});
		await new Promise<void>((resolve) => gone.listen(0, "127.0.0.1", resolve));
		const billing = new StripeBilling({ secretKey: STRIPE_KEY, apiUrl: `http://127.0.0.1:${(gone.address() as AddressInfo).port}` });
		try {
			await billing.cancelAtPeriodEnd("cus_gone");
			deleted = false;
			await expect(billing.cancelAtPeriodEnd("cus_gone")).rejects.toThrow("Stripe answered 400");
		} finally {
			await new Promise((resolve) => gone.close(resolve));
		}
	});

	it("cancels every plan an account paid for, not only the last one", async () => {
		const { client, accountId: account } = await accountWithBot(front, "Two tabs");
		const customers: string[] = [];
		for (const id of ["sub_tab1", "sub_tab2"]) {
			const customer = ((await (await stripeCall("/v1/customers", { email: `${id}@example.com` })).json()) as { id: string }).id;
			customers.push(customer);
			await apply(account, event("customer.subscription.created", { id, status: "active", customer, metadata: { account } }));
		}
		const cancelled: string[] = [];
		const cancel = vi.spyOn(StripeBilling.prototype, "cancelAtPeriodEnd").mockImplementation(async (customer) => void cancelled.push(customer));
		try {
			expect((await client.post("/api/billing/cancel", {})).status).toBe(200);
		} finally {
			cancel.mockRestore();
		}
		expect(cancelled.sort()).toEqual(customers.sort());
	}, 60_000);

	it("Composio overage is unavailable during the trial", async () => {
		const { accountId: account } = await accountWithBot(front, "Trialist");
		const trial = event("customer.subscription.created", { id: "sub_t", status: "trialing", metadata: { account } });
		await apply(account, trial);
		await apply(account, trial);
		expect(await inAccount(account, (sql) => plan(sql, account))).toBe("trialing");
		expect(await credits(account)).toBe(computerHoursCredits(PLAN.trialComputerHours));
		expect(await inAccount(account, (sql) => reserveFor(sql, account, "composio", 1))).toBe("insufficient");
		expect(await inAccount(account, (sql) => reserveFor(sql, account, "computer", 1))).toMatchObject({ kind: "computer" });
	}, 60_000);

	it("the plan shows the subscription's trial end and renewal, and an ending plan no renewal", async () => {
		const { client, accountId: account } = await accountWithBot(front, "Dated");
		const view = async () => (await (await client.get("/api/billing")).json()) as Billing;
		await apply(account, event("customer.subscription.created", { id: "sub_d", status: "trialing", trial_end: 1_800_000_000, items: { data: [{ current_period_end: 1_800_000_000 }] }, metadata: { account } }, 1));
		expect(await view()).toMatchObject({ plan: "trial", trialEndsAt: 1_800_000_000_000, renewsAt: 1_800_000_000_000 });
		await apply(account, event("customer.subscription.updated", { id: "sub_d", status: "active", items: { data: [{ current_period_end: 1_802_000_000 }] }, metadata: { account } }, 2));
		const active = await view();
		expect(active).toMatchObject({ plan: "active", renewsAt: 1_802_000_000_000 });
		expect(active.trialEndsAt).toBeUndefined();
		await apply(account, event("customer.subscription.updated", { id: "sub_d", status: "active", cancel_at_period_end: true, items: { data: [{ current_period_end: 1_802_000_000 }] }, metadata: { account } }, 3));
		const ending = await view();
		expect(ending.renewsAt).toBeUndefined();
		expect(ending.endsAt).toBe(1_802_000_000_000);
	}, 60_000);

	it("a failed renewal stops routines and the computer, while sign-in and history still work", async () => {
		const { client, accountId: account, bot } = await accountWithBot(front, "Lapser");
		await inAccount(account, (sql) => applyBilling(sql, account, [{ type: "grant", cents: 1000, key: "seed-lapse" }, { type: "plan", status: "active", at: Date.now() }]));
		const routine = (await (await client.post("/api/routines", { botId: bot.id, active: true, name: "Daily", prompt: "Say hi", triggers: [{ kind: "schedule", cron: "0 9 * * *", timeZone: "UTC" }], grant: { actions: [], targets: [], limits: {} } })).json()) as { id: string };
		await apply(account, event("invoice.payment_failed", { id: "in_f", parent: { subscription_details: { metadata: { account } } } }));
		expect(await inAccount(account, (sql) => plan(sql, account))).toBe("lapsed");
		expect(await inAccount(account, (sql) => reserveFor(sql, account, "computer", 1))).toBe("insufficient");
		const tried = await client.post(`/api/routines/${routine.id}/test`, {});
		expect(tried.status).toBe(402);
		expect((await harness.database.query("SELECT 1 FROM routine_runs WHERE routine_id = $1", [routine.id])).rowCount).toBe(0);
		expect((await client.post("/api/bots/query", {})).status).toBe(200);
		expect((await client.post(`/api/bots/${bot.id}/history`, {})).status).toBe(200);
	}, 60_000);

	it("records usage per bot, routine and model, and a real run's on the usage page", async () => {
		const { client, accountId: account, bot } = await accountWithBot(front, "Counter");
		await inAccount(account, async (sql) => {
			await recordUsage(sql, account, [
				{ botId: "b1", routineId: "r1", model: "fake/fake-model", input: 50, output: 10, cost: 0.005 },
				{ botId: "b1", routineId: "r1", model: "fake/fake-fast", input: 5, output: 1, cost: 0 },
			]);
			await recordUsage(sql, account, [{ botId: "b2", model: "fake/fake-model", input: 1, output: 1, cost: 0 }]);
		});
		const usage = await inAccount(account, (sql) => usageSummary(sql));
		expect(usage.byBot.map((row) => [row.key, row.runs])).toEqual([
			["b1", 2],
			["b2", 1],
		]);
		expect(usage.byRoutine.map((row) => row.key)).toEqual(["r1"]);
		expect(usage.byModel.find((row) => row.key === "fake/fake-model")).toMatchObject({ input: 51, output: 11 });
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId: bot.id, text: "hello", requestId: "r-usage" });
		const rows = async () => ((await (await client.post("/api/usage", {})).json()) as { rows: UsageRow[] }).rows.filter((row) => row.botId === bot.id);
		await expect.poll(rows, { timeout: 30_000 }).toEqual([expect.objectContaining({ botId: bot.id, model: { provider: "fake", modelId: "fake-model" }, runs: 1, inputTokens: expect.any(Number) })]);
		expect((await rows())[0]!.inputTokens).toBeGreaterThan(0);
		socket.ws.close();
	}, 60_000);

	it("my_usage reports this month by bot, routine and model, with each routine's quiet and failed runs, but none withdrawn before it began", async () => {
		const { accountId: account, bot } = await accountWithBot(front, "Spender");
		const now = Date.UTC(2026, 4, 20, 12);
		const earlier = Date.UTC(2026, 3, 28, 12);
		await harness.database.query("INSERT INTO routines (id, account_id, bot_id, name, prompt, triggers, grant_json, active, created_at, updated_at, color) VALUES ('rt_news', $1, $2, 'Hourly news', 'News', '[]', '{}', true, 0, 0, 'blue')", [account, bot.id]);
		for (const [at, quiet, failed] of [[now - 3_600_000, true, false], [now - 7_200_000, true, false], [now - 10_800_000, false, false], [now - 14_400_000, false, true]] as const)
			await harness.database.query("INSERT INTO routine_runs (id, account_id, bot_id, routine_id, fired_at, title, started_by, late_ms, quiet, failed, ended_at, request_id) VALUES ($1, $2, $3, 'rt_news', $4, 'Ran', 'routine', 0, $5, $6, $4, $1)", [crypto.randomUUID(), account, bot.id, at, quiet, failed]);
		await harness.database.query("INSERT INTO routine_runs (id, account_id, bot_id, routine_id, fired_at, title, started_by, late_ms, stopped, ended_at, request_id) VALUES ($1, $2, $3, 'rt_news', $4, 'Ran', 'routine', 0, true, $4, $1)", [crypto.randomUUID(), account, bot.id, now - 18_000_000]);
		await harness.database.query("INSERT INTO routine_runs (id, account_id, bot_id, routine_id, fired_at, title, started_by, late_ms, request_id) VALUES ($1, $2, $3, 'rt_news', $4, 'Ran', 'routine', 0, $1)", [crypto.randomUUID(), account, bot.id, now - 60_000]);
		const withdrawn = crypto.randomUUID();
		await harness.database.query("INSERT INTO routine_runs (id, account_id, bot_id, routine_id, fired_at, title, started_by, late_ms, request_id) VALUES ($1, $2, $3, 'rt_news', $4, 'Ran', 'routine', 0, $1)", [withdrawn, account, bot.id, now - 30_000]);
		await inAccount(account, async (sql) => {
			const store = new RoutineStore(sql, account, bot.id);
			await store.markEnded(withdrawn, true);
			await store.withdrawRun("rt_news", withdrawn);
		});
		await inAccount(account, async (sql) => {
			await recordUsage(sql, account, [{ botId: bot.id, routineId: "rt_news", model: "fake/big", input: 90_000, output: 10_000, cost: 3.2 }], now - 3_600_000);
			await recordUsage(sql, account, [{ botId: bot.id, model: "fake/small", input: 2_000, output: 500, cost: 0.4 }], now - 60_000);
			await recordUsage(sql, account, [{ botId: bot.id, model: "fake/big", input: 1, output: 1, cost: 50 }], earlier);
		});
		const month = await inAccount(account, (sql) => usageReport(sql, account, "month", now));
		expect(month).toContain("Model use for this month (since 2026-05-01, UTC): $3.60, 103k tokens.");
		expect(month).toContain("- Spender: $3.60, 103k tokens");
		expect(month).toContain(`- "Hourly news" (Spender, rt_news): $3.20, 100k tokens; 1 / 2 / 1 of 6 runs`);
		expect(month).toContain("Routines are 89% of the spend.");
		expect(month).toContain("- fake/big: $3.20");
		expect(month).not.toContain("$50");
		expect(await inAccount(account, (sql) => usageReport(sql, account, "7d", Date.UTC(2027, 0, 1)))).toBe("No model use recorded for the last 7 days.");
		const tool = usageTool({ database: scopedDatabase(pool), accountId: account });
		const out = (await tool.execute({} as never, undefined as never, undefined as never)) as { output: { text: string }[] };
		expect(out.output[0]!.text).toMatch(/^(Model use for this month|No model use recorded for this month)/);
	}, 60_000);

	it("cumulative refunds come off once each, and an old event never overrides a newer plan state", async () => {
		const { accountId: account } = await accountWithBot(front, "Reviewer");
		await inAccount(account, (sql) => applyBilling(sql, account, [{ type: "grant", cents: 1_000, key: "seed-r12" }]));
		const refunded = (total: number) => event("charge.refunded", { id: "ch_r", amount: 1_100, amount_refunded: total, metadata: { account } });
		await apply(account, refunded(100));
		await apply(account, refunded(200));
		await apply(account, refunded(200));
		expect(await credits(account)).toBe(1_000 - Math.floor((1_000 * 200) / 1_100));
		const at = (seconds: number, type: string, object: Record<string, unknown>) => event(type, { ...object, metadata: { account } }, seconds);
		await apply(account, at(100, "invoice.paid", { id: "in_old", amount_paid: 1000 }));
		await apply(account, at(200, "customer.subscription.deleted", { id: "sub_1" }));
		expect(await inAccount(account, (sql) => plan(sql, account))).toBe("lapsed");
		await apply(account, at(100, "invoice.paid", { id: "in_old", amount_paid: 1000 }));
		expect(await inAccount(account, (sql) => plan(sql, account))).toBe("lapsed");
		expect((await inAccount(account, (sql) => billingView(sql, account))).plan).toBe("lapsed");
	}, 60_000);
});
