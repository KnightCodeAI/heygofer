import { eachOf, readDoc } from "@heygofer/core/account";
import { billingState } from "@heygofer/core/billing";
import type { Database } from "@heygofer/ports";
import { stripeBillingFor, type StripeSettings } from "../providers/payment-wallet/stripe/index.ts";

export async function revokeBilling(
	database: Database,
	stripe: StripeSettings,
	accountId: string,
): Promise<{ stripe: number }> {
	const customers = await database.account(accountId, async (sql) => [
		(await billingState(sql, accountId)).stripeCustomer,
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
