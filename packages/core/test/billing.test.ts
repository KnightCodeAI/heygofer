import { expect, it } from "vitest";
import { base64url } from "../src/auth/util.ts";
import { computerHoursCredits, creditsForPayment, PLAN, planAllows } from "../src/billing/plans.ts";
import { planCovered, usageByModel } from "../src/billing/usage.ts";
import { billingChanges, type StripeEvent } from "../src/billing/webhooks.ts";
import { challengeMatches, passkeyChallenge } from "../src/auth/passkey-challenge.ts";

const event = (type: string, object: Record<string, unknown>, created?: number): StripeEvent => ({
	id: `evt_${crypto.randomUUID()}`,
	type,
	...(created !== undefined ? { created } : {}),
	data: { object: { id: "obj", ...object } as never },
});

const noCharge = async (): Promise<never> => {
	throw new Error("the event carries the charge");
};

it("a $5 top-up with a $0.45 fee credits (5 - 0.45) / 1.1 dollars of cost, keyed by its payment", async () => {
	expect(creditsForPayment(500, 45)).toBe(Math.floor(455 / 1.1));
	const completed = event(
		"checkout.session.completed",
		{
			metadata: { account: "acct-topup", kind: "topup" },
			payment_status: "paid",
			amount_total: 500,
			payment_intent: "pi_5",
		},
		7,
	);
	expect(
		await billingChanges(completed, { fee: async (intent) => (intent === "pi_5" ? 45 : 0), charge: noCharge }),
	).toEqual({
		accountId: "acct-topup",
		changes: [
			{
				type: "grant",
				cents: 413,
				key: "topup:pi_5",
				receipt: { amount: 500, fee: 45 },
				payment: { intent: "pi_5", at: 7_000 },
			},
		],
	});
	const looked: string[] = [];
	const refund = await billingChanges(
		event("charge.refunded", { id: "ch_5", amount_refunded: 500, metadata: { account: "acct-topup" } }),
		{
			fee: async (intent) => (intent === "pi_5" ? 45 : 0),
			charge: async (id) => (looked.push(id), { amount: 500, paymentIntent: "pi_5" }),
		},
	);
	expect(looked).toEqual(["ch_5"]);
	expect(refund!.changes).toEqual([
		{ type: "refund", chargeId: "ch_5", refundedTotal: 500, amount: 500, credited: 413 },
	]);
	expect(
		await billingChanges(event("invoice.paid", { amount_paid: 1000 }), { fee: async () => 0, charge: noCharge }),
	).toBeUndefined();
});

it("takes the account's country from the billing address Stripe reports at any checkout", async () => {
	const plan = event("checkout.session.completed", {
		metadata: { account: "acct-country" },
		customer_details: { address: { country: "DE" } },
	});
	expect(await billingChanges(plan, { fee: async () => 0, charge: noCharge })).toEqual({
		accountId: "acct-country",
		changes: [{ type: "country", country: "DE" }],
	});
	const topUp = event(
		"checkout.session.completed",
		{
			metadata: { account: "acct-country", kind: "topup" },
			customer_details: { address: { country: "FR" } },
			payment_status: "paid",
			amount_total: 500,
			payment_intent: "pi_c",
		},
		7,
	);
	expect((await billingChanges(topUp, { fee: async () => 45, charge: noCharge }))!.changes).toEqual([
		{ type: "country", country: "FR" },
		{
			type: "grant",
			cents: 413,
			key: "topup:pi_c",
			receipt: { amount: 500, fee: 45 },
			payment: { intent: "pi_c", at: 7_000 },
		},
	]);
	expect(
		await billingChanges(event("checkout.session.completed", { metadata: { account: "acct-country" } }), {
			fee: async () => 0,
			charge: noCharge,
		}),
	).toBeUndefined();
	expect(
		await billingChanges(
			event("checkout.session.completed", {
				metadata: { account: "acct-country" },
				customer_details: { address: { country: "Germany" } },
			}),
			{
				fee: async () => 0,
				charge: noCharge,
			},
		),
	).toBeUndefined();
});

it("credits a top-up whose bank debit arrives days after the checkout, and names no payment without Stripe's time", async () => {
	const session = {
		metadata: { account: "a", kind: "topup" },
		amount_total: 500,
		payment_intent: "pi_debit",
	};
	const read = (type: string, status: string, created?: number) =>
		billingChanges(event(type, { ...session, payment_status: status }, created), {
			fee: async () => 45,
			charge: noCharge,
		});
	expect(await read("checkout.session.completed", "unpaid", 1)).toBeUndefined();
	const grant = { type: "grant", cents: 413, key: "topup:pi_debit", receipt: { amount: 500, fee: 45 } };
	expect((await read("checkout.session.async_payment_succeeded", "paid", 9))!.changes).toEqual([
		{ ...grant, payment: { at: 9_000, intent: "pi_debit" } },
	]);
	expect((await read("checkout.session.completed", "paid"))!.changes).toEqual([grant]);
	const invoice = { id: "in_2", amount_paid: 1000, metadata: { account: "a" }, payment_intent: "pi_plan" };
	const paid = async (created?: number) =>
		(await billingChanges(event("invoice.paid", invoice, created), { fee: async () => 0, charge: noCharge }))!
			.changes[1];
	expect(await paid(3)).toMatchObject({ payment: { at: 3_000, invoice: "in_2", intent: "pi_plan" } });
	expect(await paid()).not.toHaveProperty("payment");
});

it("reads a subscription's trial, renewal and ending, and gives the trial its computer hours once", async () => {
	const created = await billingChanges(
		event(
			"customer.subscription.created",
			{
				id: "sub_d",
				status: "trialing",
				customer: "cus_1",
				trial_end: 1_800_000_000,
				items: { data: [{ current_period_end: 1_800_000_000 }] },
				metadata: { account: "a" },
			},
			1,
		),
		{ fee: async () => 0, charge: noCharge },
	);
	expect(created!.changes).toEqual([
		{
			type: "plan",
			status: "trialing",
			at: 1000,
			dates: { trialEndsAt: 1_800_000_000_000, renewsAt: 1_800_000_000_000, cancelAtPeriodEnd: false },
		},
		{ type: "customer", id: "cus_1" },
		{ type: "grant", cents: computerHoursCredits(PLAN.trialComputerHours), key: "trial:sub_d" },
	]);
	const paid = await billingChanges(
		event(
			"invoice.paid",
			{ id: "in_1", amount_paid: 1000, parent: { subscription_details: { metadata: { account: "a" } } } },
			2,
		),
		{ fee: async () => 0, charge: noCharge },
	);
	expect(paid!.changes).toEqual([
		{ type: "plan", status: "active", at: 2000 },
		{
			type: "grant",
			cents: computerHoursCredits(PLAN.includedComputerHours),
			key: "invoice:in_1",
			payment: { at: 2000, invoice: "in_1" },
		},
	]);
	expect(
		await billingChanges(event("invoice.paid", { id: "in_0", amount_paid: 0, metadata: { account: "a" } }), {
			fee: async () => 0,
			charge: noCharge,
		}),
	).toBeUndefined();
});

it("a lapsed plan still signs in, shows history and exports, but runs no routines", () => {
	for (const feature of ["sign_in", "history", "export"] as const) expect(planAllows("lapsed", feature)).toBe(true);
	expect(planAllows("lapsed", "routines")).toBe(false);
	expect(planAllows("lapsed", "computer")).toBe(false);
	expect(planAllows("trialing", "composio_overage")).toBe(false);
	expect(planAllows("none", "routines")).toBe(true);
});

it("sums one run's spend per model from the providers' usage reports", () => {
	const deltas = usageByModel([
		{ provider: "fake", model: "fake-model", usage: { input: 20, output: 4, cost: { total: 0.002 } } },
		{ provider: "fake", model: "fake-model", usage: { input: 30, output: 6, cost: { total: 0.003 } } },
		{ provider: "fake", model: "fake-fast", usage: { input: 5, output: 1 } },
		{ provider: "fake", model: "fake-fast" },
	]);
	expect(deltas.map((delta) => [delta.model, delta.input, delta.output])).toEqual([
		["fake/fake-model", 50, 10],
		["fake/fake-fast", 5, 1],
	]);
});

it("counts what a provider read from and wrote to its cache as tokens read", () => {
	const usage = { input: 40, output: 6, cacheRead: 9_000, cacheWrite: 700, cost: { total: 0.01 } };
	expect(usageByModel([{ provider: "anthropic", model: "claude", usage }])).toEqual([
		{ model: "anthropic/claude", input: 9_740, output: 6, cost: 0.01 },
	]);
});

it("a model reached through a subscription sign-in costs nothing per token, and its tokens still count", () => {
	const deltas = usageByModel([
		{ provider: "openai-codex", model: "gpt-6", usage: { input: 100, output: 20, cost: { total: 0.4 } } },
		{ provider: "openrouter", model: "some/model", usage: { input: 10, output: 2, cost: { total: 0.01 } } },
	]);
	expect(planCovered(deltas, new Set(["openai-codex"]))).toEqual([
		{ model: "openai-codex/gpt-6", input: 100, output: 20, cost: 0 },
		{ model: "openrouter/some/model", input: 10, output: 2, cost: 0.01 },
	]);
});

it("refuses a passkey assertion made for a different approval, or one it cannot read", () => {
	const assertionFor = (digest: string) => ({
		id: "pk-1",
		response: {
			clientDataJSON: base64url(
				new TextEncoder().encode(JSON.stringify({ type: "webauthn.get", challenge: passkeyChallenge(digest) })),
			),
		},
	});
	expect(challengeMatches(assertionFor("digest-of-another"), "digest-of-this-purchase")).toBeUndefined();
	expect(challengeMatches(assertionFor("digest-of-this-purchase"), "digest-of-this-purchase")).toBe("pk-1");
	expect(challengeMatches({ id: "pk-1", response: { clientDataJSON: "not json" } }, "d")).toBeUndefined();
	expect(challengeMatches(undefined, "d")).toBeUndefined();
});
