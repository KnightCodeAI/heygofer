// own figures, paid to them). A card in the spirit of bklit ui's stat cards (https://github.com/bklit/bklit-ui, MIT):
import type { UsageRow } from "@heygofer/protocol";
import { type KeyboardEvent, type RefObject, useRef, useState } from "react";
import { SettingsSection } from "../../primitives/settings-parts.tsx";
import { useAnimationFrame, useLayoutMeasure, useResizeObserver } from "../../framework/hooks.ts";

const DAYS = 14;
const DAY_MS = 86_400_000;
const HEIGHT = 148;
const AXIS = 22;
const GAP = 0.28;
const PRICES = 40;

export function lastDays(rows: readonly UsageRow[], now = Date.now()): { day: string; cost: number; runs: number }[] {
	const byDay = new Map<string, { cost: number; runs: number }>();
	for (const row of rows) {
		const kept = byDay.get(row.day) ?? { cost: 0, runs: 0 };
		byDay.set(row.day, { cost: kept.cost + row.costUsd, runs: kept.runs + row.runs });
	}
	return Array.from({ length: DAYS }, (_, index) => {
		const day = new Date(now - (DAYS - 1 - index) * DAY_MS).toISOString().slice(0, 10);
		return { day, ...(byDay.get(day) ?? { cost: 0, runs: 0 }) };
	});
}

export function weekChange(days: readonly { cost: number }[]): number | undefined {
	const sum = (part: readonly { cost: number }[]) => part.reduce((total, day) => total + day.cost, 0);
	const before = sum(days.slice(0, 7));
	const after = sum(days.slice(7));
	if (before < 0.005) return undefined;
	return Math.round(((after - before) / before) * 100);
}

export function weekBadge(days: readonly { cost: number }[]): { text: string; trend: "up" | "down" } | undefined {
	const sum = (part: readonly { cost: number }[]) => part.reduce((total, day) => total + day.cost, 0);
	const before = sum(days.slice(0, 7));
	const after = sum(days.slice(7));
	const difference = after - before;
	if (Math.abs(difference) < 0.01) return undefined;
	const trend = difference > 0 ? "up" : "down";
	const arrow = trend === "up" ? "↑" : "↓";
	const share = weekChange(days);
	if (share !== undefined && before >= 1 && Math.abs(share) <= 300)
		return { text: `${arrow} ${Math.abs(share)}% vs prior week`, trend };
	return { text: `${arrow} $${Math.abs(difference).toFixed(2)} vs prior week`, trend };
}

export function guideStep(most: number): number {
	if (most <= 0) return 1;
	const rough = most / 4;
	const power = 10 ** Math.floor(Math.log10(rough));
	return ([1, 2, 5, 10].map((m) => m * power).find((step) => step >= rough) ?? 10 * power) as number;
}

const money = (value: number) => (value >= 1000 ? `$${Math.round(value).toLocaleString()}` : `$${value.toFixed(2)}`);
const guideMoney = (value: number) =>
	value >= 1 || value === 0 ? `$${+value.toFixed(2)}` : `${Math.round(value * 100)}¢`;
const dateOf = (day: string, weekday = false) =>
	new Date(`${day}T12:00:00Z`).toLocaleDateString(undefined, {
		...(weekday ? { weekday: "short" } : {}),
		month: "short",
		day: "numeric",
		timeZone: "UTC",
	});

function useWidth<T extends HTMLElement>(): [RefObject<T | null>, number] {
	const ref = useRef<T>(null);
	const [width, setWidth] = useState(0);
	useLayoutMeasure(ref, (element) => setWidth(element.clientWidth), []);
	useResizeObserver(ref, (entry) => setWidth((entry.target as HTMLElement).clientWidth));
	return [ref, width];
}

export function UsageChart({ rows }: { rows: readonly UsageRow[] }) {
	const days = lastDays(rows);
	const total = days.reduce((sum, day) => sum + day.cost, 0);
	const runs = days.reduce((sum, day) => sum + day.runs, 0);
	const badge = weekBadge(days);
	const [pointed, setPointed] = useState<number>();
	const [frame, width] = useWidth<HTMLDivElement>();
	const [grown, setGrown] = useState(false);
	useAnimationFrame(
		() => {
			setGrown(true);
			return false;
		},
		width > 0 && !grown,
	);

	const most = Math.max(...days.map((day) => day.cost));
	const step = guideStep(most);
	const top = Math.max(step, Math.ceil(most / step) * step);
	const guides = Array.from({ length: Math.round(top / step) + 1 }, (_, index) => index * step);
	const plot = HEIGHT - AXIS;
	const slot = Math.max(0, width - PRICES) / DAYS;
	const bar = Math.max(4, slot * (1 - GAP));
	const y = (value: number) => plot - (value / top) * (plot - 8);
	const shown = pointed === undefined ? undefined : days[pointed];
	const range = `${dateOf(days[0]!.day)} to ${dateOf(days.at(-1)!.day)}`;

	const onKey = (event: KeyboardEvent) => {
		if (event.key !== "ArrowLeft" && event.key !== "ArrowRight" && event.key !== "Home" && event.key !== "End") return;
		event.preventDefault();
		const at = pointed ?? DAYS - 1;
		const next =
			event.key === "Home"
				? 0
				: event.key === "End"
					? DAYS - 1
					: Math.min(DAYS - 1, Math.max(0, at + (event.key === "ArrowRight" ? 1 : -1)));
		setPointed(next);
	};

	return (
		<SettingsSection title="Model spend" hint="The last 14 days, as your providers report it. You pay them directly.">
			<div className="kb-usage-chart" data-ref="usage-chart">
				<div className="kb-usage-chart__head">
					<div className="kb-usage-chart__figure">
						<span className="kb-usage-chart__label">{shown ? dateOf(shown.day, true) : "Last 14 days"}</span>
						<span className="kb-usage-chart__value" aria-live="polite">
							{money(shown ? shown.cost : total)}
						</span>
						<span className="kb-usage-chart__sub">
							{shown
								? `${shown.runs} ${shown.runs === 1 ? "run" : "runs"}`
								: `on models across ${runs} ${runs === 1 ? "run" : "runs"}`}
						</span>
					</div>
					{badge && !shown && (
						<span
							className="kb-usage-chart__trend"
							data-trend={badge.trend}
							title="The last 7 days against the 7 before"
						>
							{badge.text}
						</span>
					)}
				</div>
				<div
					ref={frame}
					className="kb-usage-chart__plot"
					role="img"
					aria-label={`Model spend per day ($), ${range}: ${money(total)} in all`}
					tabIndex={0}
					onKeyDown={onKey}
					onBlur={() => setPointed(undefined)}
					onPointerLeave={() => setPointed(undefined)}
					data-pointing={pointed !== undefined || undefined}
				>
					{width > 0 && (
						<svg width={width} height={HEIGHT} aria-hidden>
							{guides.map((value) => (
								<g key={value} className="kb-usage-chart__guide">
									<line
										x1={0}
										x2={Math.max(0, width - PRICES)}
										y1={y(value)}
										y2={y(value)}
										data-base={value === 0 || undefined}
									/>
									{value > 0 && (
										<text x={width} y={y(value) + 4} textAnchor="end">
											{guideMoney(value)}
										</text>
									)}
								</g>
							))}
							{days.map((day, index) => {
								const x = index * slot + (slot - bar) / 2;
								const h = grown ? Math.max(day.cost > 0 ? 3 : 2, plot - y(day.cost)) : 0;
								const faded = pointed !== undefined && pointed !== index;
								return (
									<g key={day.day} onPointerEnter={() => setPointed(index)}>
										<rect x={index * slot} y={0} width={slot} height={plot} fill="transparent" />
										<rect
											className="kb-usage-chart__bar"
											data-empty={day.cost === 0 || undefined}
											data-faded={faded || undefined}
											x={x}
											y={plot - h}
											width={bar}
											height={h}
											rx={Math.min(bar / 2, 6)}
											style={{ transitionDelay: grown ? undefined : `${index * 24}ms` }}
										/>
									</g>
								);
							})}
							{days.map((day, index) =>
								index % 3 === 1 || index === DAYS - 1 || pointed === index ? (
									<text
										key={day.day}
										className="kb-usage-chart__day"
										data-pointed={pointed === index || undefined}
										x={index * slot + slot / 2}
										y={HEIGHT - 6}
										textAnchor="middle"
									>
										{index === DAYS - 1 ? "Today" : String(Number(day.day.slice(8, 10)))}
									</text>
								) : null,
							)}
						</svg>
					)}
				</div>
			</div>
		</SettingsSection>
	);
}
