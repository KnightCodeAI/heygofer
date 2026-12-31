import type { Billing } from "@heygofer/protocol";
import { useRef, useState } from "react";
import { BotAvatarView } from "../../primitives/avatar/BotAvatarView.tsx";
import { Button } from "../../primitives/Button.tsx";
import { Input } from "../../primitives/Input.tsx";
import { Select } from "../../primitives/Select.tsx";
import { useToast } from "../../primitives/Toast.tsx";
import { useEscapeLayer } from "../../framework/escape.ts";
import { useLeave } from "../../framework/hooks.ts";
import { NotLoaded, SettingsSection } from "../../primitives/settings-parts.tsx";
import { navigate } from "../../framework/routes.ts";
import { useBots, useResource, useStore } from "../../client/store.ts";
import { typedDollars } from "../../shared/typed-dollars.ts";
import { ModelUse } from "./ModelUse.tsx";
import { UsageChart } from "./UsageChart.tsx";
import { around, paceOf, utcMonth } from "./pace.ts";
import { PaceMark } from "./PaceMark.tsx";
import { flushSync } from "react-dom";

const LIMITS = [
	{ value: "none", label: "None" },
	{ value: "10", label: "$10" },
	{ value: "25", label: "$25" },
	{ value: "50", label: "$50" },
	{ value: "100", label: "$100" },
];

const CUSTOM = "custom";

const DAY = 86_400_000;

function SpendingLimit({ value }: { value: number | null }) {
	const store = useStore();
	const toast = useToast();
	const [typing, setTyping] = useState<string>();
	const [problem, setProblem] = useState<string>();
	const field = useRef<HTMLInputElement>(null);
	const current = value == null ? "none" : String(value);
	const options = [
		...(LIMITS.some((l) => l.value === current)
			? LIMITS
			: [...LIMITS, { value: current, label: `$${Number.isInteger(value) ? value : value?.toFixed(2)}` }]),
		{ value: CUSTOM, label: "Custom…" },
	];
	const save = (next: number | null) =>
		void store
			.save<Billing>(
				"billing",
				(billing) => ({ ...billing, spendingLimit: next }),
				() => store.api.setSpendingLimit({ limit: next }),
			)
			.catch(() => toast({ text: "Your spending limit did not change", detail: "Try again.", tone: "error" }));
	const saveTyped = () => {
		if (typing === undefined) return;
		if (!typing.replace(/[$\s]/g, "")) {
			setTyping(undefined);
			return setProblem(undefined);
		}
		const amount = typedDollars(typing);
		if (!Number.isFinite(amount) || amount <= 0) {
			const wrong = "Type an amount above $0, such as 75 or 12.50, or choose None for no limit.";
			if (!field.current) toast({ text: "Your spending limit did not change", detail: wrong, tone: "warning" });
			return setProblem(wrong);
		}
		const cents = Math.round(amount * 100) / 100;
		setProblem(undefined);
		setTyping(undefined);
		if (cents !== value) save(cents);
	};
	const leave = useLeave<HTMLInputElement>(saveTyped);
	useEscapeLayer(() => {
		setTyping(undefined);
		setProblem(undefined);
	}, typing !== undefined);
	return (
		<div className="kb-spend">
			<div className="kb-spend__controls">
				{typing !== undefined && (
					<span className="kb-caps__input" data-unit="usd">
						<span className="kb-caps__prefix">$</span>
						<Input
							aria-label="Custom spending limit, in dollars"
							data-ref="spending-limit-custom"
							inputMode="decimal"
							placeholder="Amount"
							ref={field}
							value={typing}
							onChange={(event) => {
								setTyping(event.target.value);
								setProblem(undefined);
							}}
							{...leave}
							onKeyDown={(event) => event.key === "Enter" && saveTyped()}
						/>
					</span>
				)}
				<Select
					label="Spending limit"
					value={typing !== undefined ? CUSTOM : current}
					onCloseAutoFocus={(event) => {
						if (!field.current) return;
						event.preventDefault();
						field.current.focus();
					}}
					options={options}
					onValueChange={(next) => {
						if (next === CUSTOM) return setTyping(value == null ? "" : String(value));
						setTyping(undefined);
						setProblem(undefined);
						save(next === "none" ? null : Number(next));
					}}
				/>
			</div>
			{problem && (
				<span className="kb-caps__problem" role="alert">
					{problem}
				</span>
			)}
		</div>
	);
}

export function showBilling(): void {
	document.getElementById("kb-billing")?.scrollIntoView({ behavior: "smooth", block: "start" });
}

export function PlanCard() {
	const { data: billing } = useResource("billing", (api) => api.getBilling({}));
	const { data: bots } = useBots();
	const plan = billing?.plan ?? "none";
	const subscribed = plan === "active" || plan === "trial";
	return (
		<section className="kb-plan-card">
			<div className="kb-plan-card__copy">
				<div className="kb-plan-card__text">
					<p className="kb-plan-card__title">
						{subscribed ? "Your bots have their own computer" : "Give your bots their own computer"}
					</p>
					<p className="kb-plan-card__description">
						{subscribed
							? "Your plan includes the computer, storage and every connector. Model costs stay with your own providers."
							: "One plan covers the computer your bots share, storage and every connector. Model costs stay with your own providers."}
					</p>
				</div>
				<Button
					variant="primary"
					size="sm"
					className="kb-plan-card__button"
					data-ref="kit-button"
					onClick={() => {
						flushSync(() => navigate({ name: "settings", section: "billing" }));
						showBilling();
					}}
				>
					{subscribed ? "Manage plan" : "Get started"}
				</Button>
			</div>
			<div className="kb-plan-card__art" aria-hidden>
				{(bots?.bots ?? []).slice(0, 4).map((bot) => (
					<span key={bot.id} className="kb-plan-card__avatar" data-avatar-box="">
						<BotAvatarView shape={bot.avatar.shape} color={bot.avatar.color} state="showcase" size={32} />
					</span>
				))}
			</div>
		</section>
	);
}

export function Usage() {
	const {
		data: billing,
		error: billingError,
		reload: reloadBilling,
	} = useResource("billing", (api) => api.getBilling({}));
	const {
		data: usage,
		error: usageError,
		reload: reloadUsage,
	} = useResource("usage", (api) => api.listUsage({ from: Date.now() - 30 * DAY }));
	const { data: bots } = useBots();
	const [now] = useState(() => new Date());
	const { data: archived } = useResource("bots:archived", (api) => api.listBots({ archived: true }));
	if (!billing)
		return billingError ? (
			<p className="kb-usage-note">
				Couldn't load your usage.{" "}
				<Button variant="subtle" size="sm" onClick={reloadBilling}>
					Try again
				</Button>
			</p>
		) : null;
	const chart =
		usage || !usageError ? (
			<UsageChart rows={usage?.rows ?? []} />
		) : (
			<NotLoaded error={usageError} onRetry={reloadUsage} what="what your bots used" />
		);
	const modelUse = bots && archived && (usage || usageError) && (
		<ModelUse bots={bots.bots} archived={archived.bots} rows={usage?.rows} />
	);
	if (!billing.metered)
		return (
			<>
				{chart}
				{modelUse}
			</>
		);
	const used = billing?.computerHours.used ?? 0;
	const included = billing?.computerHours.included ?? 0;
	const percent = included ? Math.min(100, Math.round((used / included) * 100)) : 0;
	const resets = Math.max(
		1,
		Math.ceil((Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) - now.getTime()) / DAY),
	);
	const month = utcMonth(now.getTime());
	const pace = paceOf({ ...month, now: now.getTime(), used, total: included });
	const plan = billing?.plan ?? "none";
	const subscribed = plan === "active" || plan === "trial";
	return (
		<>
			<PlanCard />
			{chart}
			<SettingsSection
				title="Computer"
				hint={
					subscribed
						? "Hours are included with your plan. Past them, the computer runs on credits."
						: "Computer hours come with the plan, and its free trial includes some. Without a plan, the computer runs on credits."
				}
			>
				<div className="kb-usage-section" data-ref="usage-section">
					<div className="kb-usage-meter-card">
						<div className="kb-usage-meter" data-ref="usage-meter">
							<div className="kb-usage-meter__top">
								<div className="kb-usage-meter__header" data-ref="usage-meter-header">
									<span>Computer hours this month</span>
								</div>
								<div className="kb-usage-meter__value">
									<span className="kb-usage-meter__number">{included > 0 ? `${percent}%` : formatHours(used)}</span>
									<span className="kb-usage-meter__unit">
										{included > 0 ? `used · ${formatHours(used)} of ${formatHours(included)}` : "used, on credits"}
									</span>
								</div>
							</div>
							<div className="kb-usage-meter__bottom">
								{included > 0 && (
									<div
										className="kb-usage-meter__track"
										role="meter"
										aria-label={`Computer hours this month: ${percent}% used`}
										aria-valuemin={0}
										aria-valuemax={100}
										aria-valuenow={percent}
										data-ref="usage-meter-track"
									>
										<span className="kb-usage-meter__fill" style={{ width: `${percent}%` }} />
										<PaceMark percent={pace.percent} period="month" />
									</div>
								)}
								<span className="kb-usage-meter__caption">
									{included > 0 && pace.runsOutAt
										? `Included hours run out ${around(pace.runsOutAt, "month")} at this pace. `
										: ""}
									Resets in {resets === 1 ? "1 day" : `${resets} days`}
								</span>
							</div>
						</div>
						<div className="kb-usage-row kb-usage-spend">
							<div className="kb-usage-row__copy">
								<span>Spending limit</span>
								<span className="kb-usage-row__hint">Most credits the computer may use in a month.</span>
							</div>
							<SpendingLimit value={billing.spendingLimit ?? null} />
						</div>
					</div>
				</div>
			</SettingsSection>
			{modelUse}
		</>
	);
}

function formatHours(hours: number): string {
	return `${Math.round(hours * 10) / 10} h`;
}
