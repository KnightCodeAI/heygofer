import { eachOf } from "@heygofer/core/account";
import type { Principal } from "@heygofer/core/auth";
import {
	billingState,
	billingView,
	markCancelAtPeriodEnd,
	setAutoTopUp,
	capStates,
	setSpendingLimit,
	stripeCustomers,
	usageRows,
} from "@heygofer/core/billing";
import { budgetChanged } from "@heygofer/adapters";
import { computerName } from "@heygofer/core/computers";
import type { JobAdder } from "@heygofer/adapters/providers/jobs/graphile";
import { type StripeSettings, stripeBillingFor, TopUpTooSmall } from "@heygofer/adapters/providers/payment-wallet/stripe";
import type { Sql } from "@heygofer/ports";
import type { Handlers, RouteDependencies } from "./index.ts";
import { HttpError } from "./index.ts";

export interface BillingRoutes {
	stripe: StripeSettings;
	appOrigin: string;
	jobs: Pick<JobAdder, "add" | "remove">;
}

const inAccount = <T>(deps: RouteDependencies, principal: Principal, work: (sql: Sql) => Promise<T>): Promise<T> =>
	deps.database.account(principal.accountId, work);

const stripeFor = (deps: RouteDependencies) => {
	const stripe = stripeBillingFor(deps.billingRoutes.stripe);
	if (!stripe) throw new HttpError(503, "billing_unavailable", "billing is not set up");
	return stripe;
};

const billingOf = async (deps: RouteDependencies, principal: Principal) => ({
	...(await inAccount(deps, principal, (sql) => billingView(sql, principal.accountId))),
	metered: Boolean(deps.billingRoutes.stripe.secretKey),
});

export const BILLING_HANDLERS: Handlers = {
	getBilling: async (deps, principal) => billingOf(deps, principal),
	subscribe: async (deps, principal) =>
		stripeFor(deps).checkoutPlan({
			accountId: principal.accountId,
			returnUrl: `${deps.billingRoutes.appOrigin}/settings/billing`,
		}),
	cancelSubscription: async (deps, principal) => {
		const customers = stripeCustomers(await inAccount(deps, principal, (sql) => billingState(sql, principal.accountId)));
		if (!customers.length) throw new HttpError(409, "no_plan", "there is no plan to cancel");
		const stripe = stripeFor(deps);
		await eachOf(customers, (customer) => stripe.cancelAtPeriodEnd(customer));
		await inAccount(deps, principal, (sql) => markCancelAtPeriodEnd(sql, principal.accountId));
		return billingOf(deps, principal);
	},
	topUp: async (deps, principal, { amount }) => {
		try {
			return await stripeFor(deps).checkoutTopUp({
				accountId: principal.accountId,
				amountCents: Math.round(amount * 100),
				returnUrl: `${deps.billingRoutes.appOrigin}/settings/billing`,
			});
		} catch (error) {
			if (error instanceof TopUpTooSmall) throw new HttpError(400, "too_small", error.message);
			throw error;
		}
	},
	setSpendingLimit: async (deps, principal, { limit }) => {
		const names = await inAccount(deps, principal, async (sql) => {
			await setSpendingLimit(sql, principal.accountId, limit === null ? null : Math.round(limit * 100));
			const { rows } = await sql.query<{ bot_id: string }>("SELECT bot_id FROM bot_settings WHERE value->>'privateComputer' = 'true'");
			return [computerName(principal.accountId), ...rows.map((row) => computerName(principal.accountId, row.bot_id))];
		});
		for (const name of names) await budgetChanged(deps.computerRoutes.config, name);
		return billingOf(deps, principal);
	},
	setAutoTopUp: async (deps, principal, { enabled, threshold, amount }) => {
		await inAccount(deps, principal, (sql) =>
			setAutoTopUp(sql, principal.accountId, {
				enabled,
				...(threshold !== undefined ? { threshold } : {}),
				...(amount !== undefined ? { amount } : {}),
			}),
		);
		return billingOf(deps, principal);
	},
	listUsage: async (deps, principal, { from, to }) => ({ rows: await inAccount(deps, principal, (sql) => usageRows(sql, from, to)) }),
	usageCaps: async (deps, principal) => ({ caps: await inAccount(deps, principal, (sql) => capStates(sql, principal.accountId)) }),
};
