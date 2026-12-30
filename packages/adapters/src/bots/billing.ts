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
	const billing = stripeBillingFor(stripe);
	await eachOf(changes, async (change) => {
		const paidLate =
			change.type === "grant" && change.payment && change.payment.at >= Math.floor(closed / 1_000) * 1_000;
		if (change.type !== "customer" && !paidLate) return;
		if (!billing) throw new Error(`Stripe's key is needed to undo a payment of the deleted account ${accountId}`);
		if (change.type === "customer" && !(await billing.deleteCustomer(change.id)))
			throw new Error(`Stripe did not remove ${change.id}, a customer of the deleted account ${accountId}`);
		if (change.type === "grant" && change.payment && !(await billing.refund(change.payment.intent)))
			throw new Error(`Stripe did not refund ${change.payment.intent}, paid for the deleted account ${accountId}`);
	});
}
