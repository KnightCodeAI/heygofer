import type { Billing } from "@heygofer/protocol";
import type { Sql } from "@heygofer/ports";
import { readDoc, updateDoc, writeDoc } from "../account/docs.ts";
import {
	balance,
	grantCredits,
	type MeteredKind,
	type Reservation,
	reserve,
	revokeCredits,
	unitCost,
} from "./balance.ts";
import { type Feature, PLAN, type PlanStatus, planAllows } from "./plans.ts";
import type { BillingChange } from "./webhooks.ts";

export interface BillingState {
	plan?: PlanStatus;
	planAt?: number;
	lapsedAt?: number;
	trialEndsAt?: number;
	renewsAt?: number;
	cancelAtPeriodEnd?: boolean;
	stripeCustomer?: string;
	earlierCustomers?: string[];
	refunded?: Record<string, number>;
	country?: string;
}

export type AutoTopUp = Billing["autoTopUp"];
export type Receipt = Billing["receipts"][number];

const BILLING = "billing";
const RECEIPTS = "receipts";
const AUTO_TOP_UP = "auto-top-up";

export function billingState(sql: Sql, accountId: string): Promise<BillingState> {
	return readDoc<BillingState>(sql, accountId, BILLING, () => ({}));
}

export const stripeCustomers = ({ stripeCustomer, earlierCustomers = [] }: BillingState): string[] => [
	...(stripeCustomer ? [stripeCustomer] : []),
	...earlierCustomers,
];

export async function plan(sql: Sql, accountId: string): Promise<PlanStatus> {
	return (await billingState(sql, accountId)).plan ?? "none";
}

export async function accountAllows(sql: Sql, accountId: string, feature: Feature): Promise<boolean> {
	return planAllows(await plan(sql, accountId), feature);
}

export async function reserveFor(
	sql: Sql,
	accountId: string,
	kind: MeteredKind,
	units: number,
): Promise<Reservation | "insufficient"> {
	const feature: Feature = kind === "composio" ? "composio_overage" : "computer";
	if (!(await accountAllows(sql, accountId, feature))) return "insufficient";
	return reserve(sql, accountId, kind, units);
}

export async function applyBilling(sql: Sql, accountId: string, changes: readonly BillingChange[]): Promise<void> {
	for (const change of changes) {
		if (change.type === "plan")
			await updateDoc<BillingState>(
				sql,
				accountId,
				BILLING,
				() => ({}),
				(current) => {
					if (change.at < (current.planAt ?? -1)) return;
					const next: BillingState = { ...current, plan: change.status, planAt: change.at };
					if (change.status !== "lapsed") delete next.lapsedAt;
					else if (current.plan !== "lapsed") next.lapsedAt = change.at;
					if (change.dates) {
						const { trialEndsAt, renewsAt, cancelAtPeriodEnd } = change.dates;
						delete next.trialEndsAt;
						delete next.renewsAt;
						delete next.cancelAtPeriodEnd;
						if (change.status === "trialing" && trialEndsAt !== undefined) next.trialEndsAt = trialEndsAt;
						if (renewsAt !== undefined) next.renewsAt = renewsAt;
						if (cancelAtPeriodEnd) next.cancelAtPeriodEnd = true;
					}
					return next;
				},
			);
		else if (change.type === "country") await setCountry(sql, accountId, change.country);
		else if (change.type === "customer")
			await updateDoc<BillingState>(
				sql,
				accountId,
				BILLING,
				() => ({}),
				(current) => {
					const earlier = stripeCustomers(current).filter((id) => id !== change.id);
					return { ...current, stripeCustomer: change.id, ...(earlier.length ? { earlierCustomers: earlier } : {}) };
				},
			);
		else if (change.type === "grant") {
			const added = await grantCredits(sql, accountId, change.cents, change.key);
			if (added && change.receipt) {
				const receipt: Receipt = {
					id: change.key,
					at: Date.now(),
					amount: change.receipt.amount / 100,
					fee: change.receipt.fee / 100,
					credited: change.cents / 100,
				};
				await updateDoc<Receipt[]>(
					sql,
					accountId,
					RECEIPTS,
					() => [],
					(receipts) => [receipt, ...receipts].slice(0, 100),
				);
			}
		} else {
			let applied = 0;
			await updateDoc<BillingState>(
				sql,
				accountId,
				BILLING,
				() => ({}),
				(current) => {
					applied = current.refunded?.[change.chargeId] ?? 0;
					if (change.refundedTotal <= applied) return;
					return { ...current, refunded: { ...current.refunded, [change.chargeId]: change.refundedTotal } };
				},
			);
			if (change.refundedTotal <= applied) continue;
			const { amount, credited } = change;
			const takenBack = (total: number) => Math.floor((credited * Math.min(total, amount)) / amount);
			const cents = takenBack(change.refundedTotal) - takenBack(applied);
			if (cents > 0) await revokeCredits(sql, accountId, cents, `refund:${change.chargeId}:${change.refundedTotal}`);
		}
	}
}

export async function billingView(sql: Sql, accountId: string): Promise<Omit<Billing, "metered">> {
	const state = await billingState(sql, accountId);
	const status = state.plan ?? "none";
	const current = await balance(sql, accountId);
	const { rows: files } = await sql.query<{ total: string | null }>("SELECT SUM(size) AS total FROM files");
	const now = new Date();
	const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
	const { rows: computer } = await sql.query<{ total: string | null }>(
		"SELECT SUM(used) AS total FROM reservations WHERE kind = 'computer' AND state = 'settled' AND created_at >= $1",
		[monthStart],
	);
	const computerCents = Number(computer[0]?.total ?? 0);
	const live = status === "trialing" || status === "active";
	const ends = state.trialEndsAt ?? state.renewsAt;
	return {
		plan: status === "trialing" ? "trial" : status,
		...(state.trialEndsAt !== undefined ? { trialEndsAt: state.trialEndsAt } : {}),
		...(state.renewsAt !== undefined && !state.cancelAtPeriodEnd ? { renewsAt: state.renewsAt } : {}),
		...(state.cancelAtPeriodEnd && live && ends !== undefined ? { endsAt: ends } : {}),
		computerHours: {
			used: Math.round((computerCents / unitCost("computer") / 12) * 10) / 10,
			included: status === "trialing" ? PLAN.trialComputerHours : status === "active" ? PLAN.includedComputerHours : 0,
		},
		storage: { usedBytes: Number(files[0]?.total ?? 0), includedBytes: PLAN.storageGb * 1024 ** 3 },
		credits: current.credits / 100,
		spendingLimit: current.limit === null ? null : current.limit / 100,
		autoTopUp: await readDoc<AutoTopUp>(sql, accountId, AUTO_TOP_UP, () => ({ enabled: false })),
		receipts: await readDoc<Receipt[]>(sql, accountId, RECEIPTS, () => []),
	};
}

export async function markCancelAtPeriodEnd(sql: Sql, accountId: string): Promise<void> {
	await updateDoc<BillingState>(
		sql,
		accountId,
		BILLING,
		() => ({}),
		(current) => ({ ...current, cancelAtPeriodEnd: true }),
	);
}

export async function setAutoTopUp(sql: Sql, accountId: string, value: AutoTopUp): Promise<void> {
	await writeDoc(sql, accountId, AUTO_TOP_UP, value);
}

export async function setCountry(sql: Sql, accountId: string, country: string): Promise<void> {
	await updateDoc<BillingState>(
		sql,
		accountId,
		BILLING,
		() => ({}),
		(current) => ({
			...current,
			country: country.toUpperCase().slice(0, 2),
		}),
	);
}
