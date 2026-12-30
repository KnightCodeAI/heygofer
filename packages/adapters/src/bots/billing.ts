import { eachOf, readDoc } from "@heygofer/core/account";
import { closedAt } from "@heygofer/core/auth";
import { applyBilling, type BillingChange, billingState, stripeCustomers } from "@heygofer/core/billing";
import type { Database } from "@heygofer/ports";
import { stripeBillingFor, type StripeSettings } from "../providers/payment-wallet/stripe/index.ts";

export async function revokeBilling(
	database: Database,
	stripe: StripeSettings,
	accountId: string,
): Promise<{ stripe: number }> {
	const customers = await database.account(accountId, async (sql) => [
		...stripeCustomers(await billingState(sql, accountId)),
		(await readDoc<{ customerId: string } | null>(sql, accountId, "wallet", () => null))?.customerId,
	]);
	const unique = [...new Set(customers.filter((customer): customer is string => customer !== undefined))];
	if (unique.length === 0) return { stripe: 0 };
	const billing = stripeBillingFor(stripe);
	if (!billing) throw new Error("Stripe customers cannot be removed without its key");
	await eachOf(unique, async (customer) => {
		if (!(await billing.deleteCustomer(customer))) throw new Error(`Stripe did not remove ${customer}`);
	});
	return { stripe: unique.length };
}

export async function applyStripeEvent(
	database: Database,
	stripe: StripeSettings,
	accountId: string,
	changes: readonly BillingChange[],
): Promise<void> {
	const closing = () => database.system("stripe: deleted?", (sql) => closedAt(sql, accountId));
	if ((await closing()) === undefined)
		await database.account(accountId, (sql) => applyBilling(sql, accountId, changes));
	const closed = await closing();
	if (closed === undefined) return;
	const billing = (step: string) => {
		const found = stripeBillingFor(stripe);
		if (!found) throw new Error(`Stripe's key is needed to ${step} of the deleted account ${accountId}`);
		return found;
	};
	await eachOf(changes, async (change) => {
		if (change.type === "customer" && !(await billing("remove a customer").deleteCustomer(change.id)))
			throw new Error(`Stripe did not remove ${change.id}, a customer of the deleted account ${accountId}`);
		if (change.type !== "grant" || !change.payment) return;
		const { payment } = change;
		const paidLate = payment.at >= Math.floor(closed / 1_000) * 1_000;
		if (!paidLate && ("invoice" in payment || !(await neverCredited(database, accountId, change.key)))) return;
		const refunds = billing("refund a payment");
		const intents = payment.intent
			? [payment.intent]
			: "invoice" in payment
				? await refunds.invoicePayments(payment.invoice)
				: [];
		if (!intents.length)
			throw new Error(`Stripe names no payment of ${change.key}, paid for the deleted account ${accountId}`);
		await eachOf(intents, async (intent) => {
			if (!(await refunds.refund(intent, accountId)))
				throw new Error(`Stripe did not refund ${intent}, paid for the deleted account ${accountId}`);
			console.log(
				`account ${accountId}: refunded ${intent}, ${paidLate ? "paid after it closed" : "paid before it closed and never credited"}`,
			);
		});
	});
}

async function neverCredited(database: Database, accountId: string, key: string): Promise<boolean> {
	const { rows } = await database.system("stripe: credited?", (sql) =>
		sql.query<{ here: boolean; credited: boolean }>(
			`SELECT EXISTS (SELECT 1 FROM accounts WHERE id = $1) AS here,
			        EXISTS (SELECT 1 FROM credit_grants WHERE account_id = $1 AND key = $2) AS credited`,
			[accountId, key],
		),
	);
	const { here, credited } = rows[0]!;
	if (!here)
		console.error(
			`account ${accountId}: ${key} was paid before it closed, and its rows are gone, so whether it was credited is not known. Look in Stripe.`,
		);
	return here && !credited;
}
