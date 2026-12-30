import type { Billing as BillingState } from "@heygofer/protocol";
import { useState } from "react";
import { lateWindow } from "../../framework/late-window.ts";
import { usePlatform } from "../../framework/platform.ts";
import { formatDay } from "../../framework/time.ts";
import { Button } from "../../primitives/Button.tsx";
import { Confirm } from "../../primitives/Confirm.tsx";
import { Input } from "../../primitives/Input.tsx";
import { Toggle } from "../../primitives/Toggle.tsx";
import { useResource, useStore } from "../../client/store.ts";
import { SettingsCard, SettingsRow, SettingsSection } from "../../primitives/settings-parts.tsx";

export const MIN_TOP_UP = 5;
const PRESETS = [5, 15, 25];

const money = (n: number) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(n);

export const validTopUp = (amount: number) => Number.isFinite(amount) && amount >= MIN_TOP_UP;

export function cancelWords(billing: Pick<BillingState, "plan" | "renewsAt" | "trialEndsAt">): string {
	const end = billing.plan === "trial" ? billing.trialEndsAt : billing.renewsAt;
	const until = end ? `You keep it until ${formatDay(end)}` : "You keep it until the time you paid for ends";
	return `${until}, and nothing more is charged. Then your routines and your bots' computer stop. Your bots and their chats stay, and you can subscribe again at any time.`;
}

export function Billing() {
	const store = useStore();
	const { data: billing } = useResource("billing", (api) => api.getBilling({}));
	const [amount, setAmount] = useState("15");
	const [threshold, setThreshold] = useState<string>();
	const [refill, setRefill] = useState<string>();
	const [paying, setPaying] = useState<"plan" | "credits">();
	const [cancelling, setCancelling] = useState(false);
	const platform = usePlatform();
	const value = Number(amount);
	const pay = async (what: "plan" | "credits", checkout: () => Promise<{ url: string }>) => {
		if (paying) return;
		setPaying(what);
		const page = lateWindow();
		try {
			const { url } = await checkout();
			if (!page.go(url) && platform === "web") window.location.assign(url);
		} catch (cause) {
			page.close();
			throw cause;
		} finally {
			setPaying(undefined);
		}
	};
	if (!billing?.metered) return null;
	const plan = billing.plan;
	const shown = {
		threshold: threshold ?? String(billing.autoTopUp.threshold ?? 5),
		refill: refill ?? String(billing.autoTopUp.amount ?? 15),
	};
	const saveAuto = (enabled: boolean) =>
		void store.api
			.setAutoTopUp({
				enabled,
				threshold: enabled ? Math.max(1, Number(shown.threshold) || 5) : undefined,
				amount: enabled ? Math.max(MIN_TOP_UP, Number(shown.refill) || 15) : undefined,
			})
			.then((next) => store.set("billing", () => next));
	return (
		<div className="kb-billing" id="kb-billing">
			<SettingsSection title="Plan">
				<SettingsCard>
					<SettingsRow
						title={
							plan === "active"
								? "HeyGofer · $10 a month"
								: plan === "trial"
									? "Free trial"
									: plan === "lapsed"
										? "Plan lapsed"
										: "No plan"
						}
						hint={
							billing.endsAt
								? `Cancelled. It ends on ${formatDay(billing.endsAt)}, and nothing more is charged.`
								: plan === "trial" && billing?.trialEndsAt
									? `Your 3-day trial ends on ${formatDay(billing.trialEndsAt)} and then becomes the paid plan unless you cancel.`
									: plan === "active" && billing?.renewsAt
										? `Renews on ${formatDay(billing.renewsAt)}. Includes ${billing.computerHours.included} computer hours a month and 10 GB of storage.`
										: plan === "lapsed"
											? "Routines and the computer are paused. Your bots' history is still here."
											: "Subscribe for the computer, storage and every connector."
						}
						control={
							billing.endsAt ? null : plan === "active" || plan === "trial" ? (
								<Button variant="subtle" size="sm" onClick={() => setCancelling(true)}>
									Cancel plan
								</Button>
							) : (
								<Button
									variant="primary"
									size="sm"
									disabled={paying !== undefined}
									onClick={() => void pay("plan", () => store.api.subscribe({}))}
								>
									{paying === "plan" ? "Opening…" : "Subscribe"}
								</Button>
							)
						}
					/>
				</SettingsCard>
			</SettingsSection>
			{cancelling && (
				<Confirm
					title={plan === "trial" ? "Cancel your trial?" : "Cancel your plan?"}
					action={plan === "trial" ? "Cancel trial" : "Cancel plan"}
					pending="Cancelling…"
					keep={plan === "trial" ? "Keep trial" : "Keep plan"}
					danger
					onConfirm={() => store.api.cancelSubscription({}).then((next) => store.set("billing", () => next))}
					onClose={() => setCancelling(false)}
				>
					{cancelWords(billing)}
				</Confirm>
			)}
			<SettingsSection
				title="Credits"
				hint={`Balance ${money(billing?.credits ?? 0)}. Credits pay for computer time past your plan and pass-through services.`}
			>
				<SettingsCard>
					<form
						className="kb-topup"
						onSubmit={(event) => {
							event.preventDefault();
							if (validTopUp(value)) void pay("credits", () => store.api.topUp({ amount: value }));
						}}
					>
						<div className="kb-topup__row">
							<div className="kb-topup__presets" role="group" aria-label="Top-up amounts">
								{PRESETS.map((preset) => (
									<button
										key={preset}
										type="button"
										className="kb-topup__preset"
										aria-pressed={value === preset}
										onClick={() => setAmount(String(preset))}
									>
										{money(preset).replace(".00", "")}
									</button>
								))}
							</div>
							<span className="kb-caps__input kb-topup__amount" data-unit="usd">
								<span className="kb-caps__prefix">$</span>
								<Input
									type="number"
									inputMode="decimal"
									min={MIN_TOP_UP}
									step="1"
									aria-label="Amount"
									aria-describedby="kb-topup-hint"
									value={amount}
									onChange={(e) => setAmount(e.target.value)}
									aria-invalid={!validTopUp(value) || undefined}
								/>
							</span>
							<Button variant="primary" size="sm" type="submit" disabled={!validTopUp(value) || paying !== undefined}>
								{paying === "credits" ? "Opening…" : "Add credits"}
							</Button>
						</div>
						<p className="kb-set-row__hint" id="kb-topup-hint">
							{validTopUp(value)
								? "The payment fee comes off before credits are added; each receipt shows it."
								: `The smallest top-up is ${money(MIN_TOP_UP)}.`}
						</p>
					</form>
					<SettingsRow
						title="Automatic top-up"
						hint={
							billing?.autoTopUp.enabled
								? `Adds ${money(billing.autoTopUp.amount ?? 0)} when the balance falls below ${money(billing.autoTopUp.threshold ?? 0)}.`
								: "Off. Set the amounts below, then turn it on."
						}
						control={
							<Toggle
								label="Automatic top-up"
								checked={billing?.autoTopUp.enabled ?? false}
								onCheckedChange={(enabled) => saveAuto(enabled)}
							/>
						}
					/>
					<div className="kb-topup__auto">
						<span>When the balance falls below</span>
						<span className="kb-caps__input" data-unit="usd">
							<span className="kb-caps__prefix">$</span>
							<Input
								aria-label="Top up when the balance falls below"
								inputMode="decimal"
								value={shown.threshold}
								onChange={(e) => setThreshold(e.target.value)}
								onBlur={() => billing?.autoTopUp.enabled && saveAuto(true)}
							/>
						</span>
						<span>add</span>
						<span className="kb-caps__input" data-unit="usd">
							<span className="kb-caps__prefix">$</span>
							<Input
								aria-label="Top up by"
								inputMode="decimal"
								value={shown.refill}
								onChange={(e) => setRefill(e.target.value)}
								onBlur={() => billing?.autoTopUp.enabled && saveAuto(true)}
							/>
						</span>
					</div>
				</SettingsCard>
			</SettingsSection>
			<SettingsSection title="Receipts">
				{(billing?.receipts ?? []).length === 0 ? (
					<p className="kb-set-section__hint">No payments yet.</p>
				) : (
					<table className="kb-usage-table">
						<thead>
							<tr>
								<th scope="col">Date</th>
								<th scope="col">Paid</th>
								<th scope="col">Payment fee</th>
								<th scope="col">Credited</th>
							</tr>
						</thead>
						<tbody>
							{billing!.receipts.map((receipt) => (
								<tr key={receipt.id}>
									<td>{formatDay(receipt.at)}</td>
									<td>{money(receipt.amount)}</td>
									<td>{money(receipt.fee)}</td>
									<td>{money(receipt.credited)}</td>
								</tr>
							))}
						</tbody>
					</table>
				)}
			</SettingsSection>
		</div>
	);
}
