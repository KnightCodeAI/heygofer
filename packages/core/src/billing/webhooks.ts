import { hmacHex, sameSignature } from "../auth/util.ts";
import { computerHoursCredits, creditsForPayment, PLAN, type PlanStatus } from "./plans.ts";

const TOLERANCE_S = 300;

export async function verifyStripeSignature(
	secret: string,
	header: string | null,
	body: string,
	now = Date.now(),
): Promise<boolean> {
	if (!header) return false;
	const parts = header.split(",").map((part) => part.split("=", 2) as [string, string]);
	const timestamp = Number(parts.find(([key]) => key === "t")?.[1]);
	if (!Number.isFinite(timestamp) || Math.abs(now / 1000 - timestamp) > TOLERANCE_S) return false;
	const expected = await hmacHex(secret, `${timestamp}.${body}`);
	return parts.some(([key, value]) => key === "v1" && sameSignature(value, expected));
}

export type Payment = { at: number; intent: string } | { at: number; invoice: string; intent?: string };

export type BillingChange =
	| {
			type: "grant";
			cents: number;
			key: string;
			receipt?: { amount: number; fee: number };
			payment?: Payment;
	  }
	| { type: "refund"; chargeId: string; refundedTotal: number; amount: number; credited: number }
	| { type: "plan"; status: PlanStatus; at: number; dates?: PlanDates }
	| { type: "customer"; id: string }
	| { type: "country"; country: string };

export type PlanDates = { trialEndsAt?: number; renewsAt?: number; cancelAtPeriodEnd: boolean };

type StripeObject = Record<string, unknown> & { id: string; metadata?: Record<string, string> };
export type StripeEvent = { id: string; type: string; created?: number; data: { object: StripeObject } };

const accountOf = (object: StripeObject): string | undefined => {
	const details = (object.subscription_details ??
		(object.parent as { subscription_details?: unknown } | undefined)?.subscription_details) as
		{ metadata?: Record<string, string> } | undefined;
	return object.metadata?.account ?? details?.metadata?.account;
};

const paidWith = ({ payment_intent: intent }: StripeObject) => (typeof intent === "string" ? { intent } : {});

const planStatus = (status: unknown): PlanStatus =>
	status === "trialing"
		? "trialing"
		: status === "active"
			? "active"
			: status === "canceled" || status === "unpaid" || status === "past_due" || status === "incomplete_expired"
				? "lapsed"
				: "none";

export async function billingChanges(
	event: StripeEvent,
	deps: {
		fee(paymentIntentId: string): Promise<number>;
		charge(chargeId: string): Promise<{ amount: number; paymentIntent?: string }>;
	},
): Promise<{ accountId: string; changes: BillingChange[] } | undefined> {
	const object = event.data.object;
	const accountId = accountOf(object);
	const at = event.created !== undefined ? event.created * 1000 : Date.now();
	if (!accountId) return undefined;
	switch (event.type) {
		case "checkout.session.async_payment_succeeded":
		case "checkout.session.completed": {
			const country = (object.customer_details as { address?: { country?: unknown } } | undefined)?.address?.country;
			const changes: BillingChange[] =
				typeof country === "string" && /^[A-Za-z]{2}$/.test(country) ? [{ type: "country", country }] : [];
			if (object.metadata?.kind === "topup" && object.payment_status === "paid") {
				const intent = String(object.payment_intent);
				const amount = Number(object.amount_total);
				const fee = await deps.fee(intent);
				const cents = creditsForPayment(amount, fee);
				if (cents > 0)
					changes.push({
						type: "grant",
						cents,
						key: `topup:${intent}`,
						receipt: { amount, fee },
						...(event.created !== undefined ? { payment: { at, intent } } : {}),
					});
			}
			return changes.length > 0 ? { accountId, changes } : undefined;
		}
		case "customer.subscription.created":
		case "customer.subscription.updated": {
			const status = planStatus(object.status);
			// The period end sits on the subscription's item in newer Stripe API versions.
			const items = (object.items as { data?: { current_period_end?: number }[] } | undefined)?.data;
			const periodEnd = Number(object.current_period_end ?? items?.[0]?.current_period_end);
			const dates: PlanDates = {
				...(typeof object.trial_end === "number" ? { trialEndsAt: object.trial_end * 1000 } : {}),
				...(periodEnd > 0 ? { renewsAt: periodEnd * 1000 } : {}),
				cancelAtPeriodEnd: object.cancel_at_period_end === true,
			};
			const changes: BillingChange[] = [
				{ type: "plan", status, at, dates },
				...(typeof object.customer === "string" ? [{ type: "customer" as const, id: object.customer }] : []),
			];
			if (status === "trialing")
				changes.push({
					type: "grant",
					cents: computerHoursCredits(PLAN.trialComputerHours),
					key: `trial:${object.id}`,
				});
			return { accountId, changes };
		}
		case "customer.subscription.deleted":
			return { accountId, changes: [{ type: "plan", status: "lapsed", at }] };
		case "invoice.paid":
			if (Number(object.amount_paid) <= 0) return undefined;
			return {
				accountId,
				changes: [
					{ type: "plan", status: "active", at },
					{
						type: "grant",
						cents: computerHoursCredits(PLAN.includedComputerHours),
						key: `invoice:${object.id}`,
						...(event.created !== undefined ? { payment: { at, invoice: object.id, ...paidWith(object) } } : {}),
					},
				],
			};
		case "invoice.payment_failed":
			return { accountId, changes: [{ type: "plan", status: "lapsed", at }] };
		case "charge.refunded": {
			const given = Number(object.amount);
			const charge =
				given > 0
					? {
							amount: given,
							paymentIntent: typeof object.payment_intent === "string" ? object.payment_intent : undefined,
						}
					: await deps.charge(object.id);
			if (!(charge.amount > 0)) return undefined;
			const credited = creditsForPayment(
				charge.amount,
				charge.paymentIntent ? await deps.fee(charge.paymentIntent) : 0,
			);
			return {
				accountId,
				changes: [
					{
						type: "refund",
						chargeId: object.id,
						refundedTotal: Number(object.amount_refunded) || 0,
						amount: charge.amount,
						credited,
					},
				],
			};
		}
		default:
			return undefined;
	}
}
