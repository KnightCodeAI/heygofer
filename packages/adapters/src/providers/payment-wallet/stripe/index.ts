import { MIN_TOP_UP_CENTS, PLAN } from "@heygofer/core/billing";
import { answerWithin } from "../../answer-within.ts";

const ANSWER_WAIT_S = 30;

export interface StripeSettings {
	secretKey?: string;
	apiUrl?: string;
	planPrice?: string;
	topUpProduct?: string;
	webhookSecret?: string;
}

export function stripeSettingsFrom(env: Readonly<Record<string, string | undefined>>): StripeSettings {
	const value = (name: string) => env[name]?.trim() || undefined;
	const settings: StripeSettings = {};
	const set = (key: keyof StripeSettings, name: string) => {
		const found = value(name);
		if (found) settings[key] = found;
	};
	set("secretKey", "STRIPE_SECRET_KEY");
	set("apiUrl", "STRIPE_API_URL");
	set("planPrice", "STRIPE_PLAN_PRICE");
	set("topUpProduct", "STRIPE_TOPUP_PRODUCT");
	set("webhookSecret", "STRIPE_WEBHOOK_SECRET");
	return settings;
}

export function stripeBillingFor(settings: StripeSettings): StripeBilling | undefined {
	return settings.secretKey
		? new StripeBilling({
				secretKey: settings.secretKey,
				...(settings.apiUrl ? { apiUrl: settings.apiUrl } : {}),
				...(settings.planPrice ? { planPrice: settings.planPrice } : {}),
				...(settings.topUpProduct ? { topUpProduct: settings.topUpProduct } : {}),
			})
		: undefined;
}

export class TopUpTooSmall extends Error {
	constructor() {
		super(`The smallest top-up is $${MIN_TOP_UP_CENTS / 100}.`);
		this.name = "TopUpTooSmall";
	}
}

export type Refundable = { payment_intent: string } | { charge: string };

export class StripeBilling {
	readonly #key: string;
	readonly #base: string;
	readonly #planPrice: string | undefined;
	readonly #topUpProduct: string | undefined;

	constructor(input: { secretKey: string; apiUrl?: string; planPrice?: string; topUpProduct?: string }) {
		this.#key = input.secretKey;
		this.#base = (input.apiUrl ?? "https://api.stripe.com").replace(/\/$/, "");
		this.#planPrice = input.planPrice;
		this.#topUpProduct = input.topUpProduct;
	}

	async #call<T>(
		method: "GET" | "POST",
		path: string,
		form?: Record<string, string>,
		signal?: AbortSignal,
	): Promise<T> {
		const response = await fetch(`${this.#base}${path}`, {
			method,
			headers: {
				authorization: `Bearer ${this.#key}`,
				...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}),
			},
			...(form ? { body: new URLSearchParams(form) } : {}),
			...(signal ? { signal } : {}),
		});
		if (!response.ok) throw new Error(`Stripe answered ${response.status}`);
		return (await response.json()) as T;
	}

	async #checkout(form: Record<string, string>): Promise<{ url: string }> {
		const { url } = await this.#call<{ url: string }>("POST", "/v1/checkout/sessions", form);
		return { url };
	}

	async checkoutPlan(input: { accountId: string; returnUrl: string }): Promise<{ url: string }> {
		if (!this.#planPrice) throw new Error("billing is not set up (no plan price)");
		return this.#checkout({
			mode: "subscription",
			"line_items[0][quantity]": "1",
			"line_items[0][price]": this.#planPrice,
			"subscription_data[trial_period_days]": String(PLAN.trialDays),
			"subscription_data[metadata][account]": input.accountId,
			payment_method_collection: "always",
			"metadata[account]": input.accountId,
			success_url: input.returnUrl,
			cancel_url: input.returnUrl,
		});
	}

	async checkoutTopUp(input: { accountId: string; amountCents: number; returnUrl: string }): Promise<{ url: string }> {
		if (!Number.isInteger(input.amountCents) || input.amountCents < MIN_TOP_UP_CENTS) throw new TopUpTooSmall();
		if (!this.#topUpProduct) throw new Error("billing is not set up (no top-up product)");
		const price = await this.#call<{ id: string }>("POST", "/v1/prices", {
			currency: "usd",
			product: this.#topUpProduct,
			unit_amount: String(input.amountCents),
		});
		return this.#checkout({
			mode: "payment",
			"line_items[0][quantity]": "1",
			"line_items[0][price]": price.id,
			"metadata[account]": input.accountId,
			"metadata[kind]": "topup",
			"payment_intent_data[metadata][account]": input.accountId,
			success_url: input.returnUrl,
			cancel_url: input.returnUrl,
		});
	}

	async cancelAtPeriodEnd(customerId: string): Promise<void> {
		const customer = encodeURIComponent(customerId);
		const { data } = await this.#call<{ data: { id: string; status: string }[] }>(
			"GET",
			`/v1/subscriptions?customer=${customer}&status=all&limit=100`,
		).catch(async (error: unknown) => {
			const { deleted } = await this.#call<{ deleted?: boolean }>("GET", `/v1/customers/${customer}`);
			if (deleted) return { data: [] };
			throw error;
		});
		for (const subscription of data)
			if (["trialing", "active", "past_due"].includes(subscription.status))
				await this.#call("POST", `/v1/subscriptions/${encodeURIComponent(subscription.id)}`, {
					cancel_at_period_end: "true",
				});
	}

	async deleteCustomer(id: string): Promise<boolean> {
		const response = await answerWithin("Stripe", ANSWER_WAIT_S, (signal) =>
			fetch(`${this.#base}/v1/customers/${encodeURIComponent(id)}`, {
				method: "DELETE",
				headers: { authorization: `Bearer ${this.#key}` },
				signal,
			}),
		);
		return response.ok || response.status === 404;
	}

	async invoicePayments(invoiceId: string): Promise<{ paid: Refundable[]; elsewhere: string[] }> {
		type Paid = {
			payment?: { payment_intent?: string | null; charge?: string | null; payment_record?: string | null };
		};
		const { data } = await answerWithin("Stripe", ANSWER_WAIT_S, (signal) =>
			this.#call<{ data: Paid[] }>(
				"GET",
				`/v1/invoice_payments?invoice=${encodeURIComponent(invoiceId)}&status=paid&limit=100`,
				undefined,
				signal,
			),
		);
		const paid: Refundable[] = [];
		const elsewhere: string[] = [];
		for (const { payment } of data)
			if (payment?.payment_intent) paid.push({ payment_intent: payment.payment_intent });
			else if (payment?.charge) paid.push({ charge: payment.charge });
			else elsewhere.push(payment?.payment_record ?? "a payment without a name");
		return { paid, elsewhere };
	}

	async refund(payment: Refundable, accountId: string): Promise<boolean> {
		const response = await answerWithin("Stripe", ANSWER_WAIT_S, (signal) =>
			fetch(`${this.#base}/v1/refunds`, {
				method: "POST",
				headers: { authorization: `Bearer ${this.#key}`, "idempotency-key": `refund:${Object.values(payment)[0]}` },
				body: new URLSearchParams({
					...payment,
					reason: "requested_by_customer",
					"metadata[account]": accountId,
				}),
				signal,
			}),
		);
		if (response.ok) return true;
		const { error } = (await response.json().catch(() => ({}))) as { error?: { code?: string } };
		return error?.code === "charge_already_refunded";
	}

	async charge(chargeId: string): Promise<{ amount: number; paymentIntent?: string }> {
		const charge = await this.#call<{ amount: number; payment_intent?: string | null }>(
			"GET",
			`/v1/charges/${encodeURIComponent(chargeId)}`,
		);
		return { amount: charge.amount, ...(charge.payment_intent ? { paymentIntent: charge.payment_intent } : {}) };
	}

	/**
	 * The actual fee Stripe took on a payment, in the payment's cents. Stripe reports it in the account's settlement
	 * currency; when that differs (an account settling in AED), the transaction's exchange rate converts it back.
	 */
	async fee(paymentIntentId: string): Promise<number> {
		const intent = await this.#call<{
			latest_charge?: { balance_transaction?: { fee?: number; exchange_rate?: number | null } };
		}>("GET", `/v1/payment_intents/${encodeURIComponent(paymentIntentId)}?expand[]=latest_charge.balance_transaction`);
		const transaction = intent.latest_charge?.balance_transaction;
		if (typeof transaction?.fee !== "number") throw new Error("Stripe reported no fee for this payment yet");
		return Math.round(transaction.fee / (transaction.exchange_rate || 1));
	}
}
