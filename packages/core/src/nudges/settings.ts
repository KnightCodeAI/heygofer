import { createHash } from "node:crypto";
import type { PreparationSettings } from "@heygofer/protocol";
import type { Sql } from "@heygofer/ports";
import { readAccount } from "../account/account.ts";
import { readDoc, updateDoc, writeDoc } from "../account/docs.ts";
import { approvalSettings } from "../approvals/settings.ts";

const PREPARATION = (): PreparationSettings => ({
	paused: false,
	rule: "",
	quietHours: { enabled: false, start: "22:00", end: "07:00" },
	allowanceUsd: 5,
});

export interface PreparationState extends PreparationSettings {
	timeZone: string;
	policy: string;
}

export function preparationSettings(sql: Sql, accountId: string): Promise<PreparationSettings> {
	return readDoc(sql, accountId, "preparation", PREPARATION);
}

const CHANGED_AT = "preparation_changed";

export function preparationChangedAt(sql: Sql, accountId: string): Promise<number> {
	return readDoc(sql, accountId, CHANGED_AT, () => 0);
}

export async function updatePreparationSettings(
	sql: Sql,
	accountId: string,
	patch: Partial<PreparationSettings>,
): Promise<PreparationSettings> {
	await writeDoc(sql, accountId, CHANGED_AT, Date.now());
	return updateDoc(sql, accountId, "preparation", PREPARATION, (settings) => ({
		...settings,
		...patch,
		...(patch.quietHours ? { quietHours: { ...settings.quietHours, ...patch.quietHours } } : {}),
	}));
}

export async function preparationState(sql: Sql, accountId: string): Promise<PreparationState> {
	const settings = await preparationSettings(sql, accountId);
	const rules = (await approvalSettings(sql, accountId)).rules ?? "";
	return {
		...settings,
		timeZone: (await readAccount(sql, accountId)).timeZone || "UTC",
		policy: fingerprint([settings.rule.trim(), rules.trim()]),
	};
}

export function fingerprint(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

const MINUTE = 60_000;

export function isQuietTime(state: Pick<PreparationState, "quietHours" | "timeZone">, now = new Date()): boolean {
	const { enabled, start, end } = state.quietHours;
	if (!enabled || start === end) return false;
	const current = clock(state.timeZone).format(now);
	return start < end ? current >= start && current < end : current >= start || current < end;
}

export function deliveryTime(state: Pick<PreparationState, "quietHours" | "timeZone">, now: number): Date | null {
	for (let time = now - (now % MINUTE); time < now + 2880 * MINUTE; time += MINUTE)
		if (!isQuietTime(state, new Date(time))) return new Date(Math.max(time, now));
	return null;
}

const clocks = new Map<string, Intl.DateTimeFormat>();

function clock(timeZone: string): Intl.DateTimeFormat {
	let format = clocks.get(timeZone);
	if (!format) {
		try {
			format = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
		} catch {
			format = new Intl.DateTimeFormat("en-GB", {
				timeZone: "UTC",
				hour: "2-digit",
				minute: "2-digit",
				hourCycle: "h23",
			});
		}
		clocks.set(timeZone, format);
	}
	return format;
}

export function ownerTimes(records: readonly { data: Record<string, unknown> }[], timeZone: string) {
	const values =
		JSON.stringify(records.map(({ data }) => data)).match(
			/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})\b/g,
		) ?? [];
	return [...new Set(values)]
		.slice(0, 64)
		.filter((value) => !Number.isNaN(new Date(value).getTime()))
		.map((value) => {
			const date = new Date(value);
			const parts = new Intl.DateTimeFormat("en-CA", {
				timeZone,
				year: "numeric",
				month: "2-digit",
				day: "2-digit",
				hour: "2-digit",
				minute: "2-digit",
				hourCycle: "h23",
				timeZoneName: "longOffset",
			}).formatToParts(date);
			const part = (type: string) => parts.find((item) => item.type === type)?.value ?? "";
			const offset = part("timeZoneName").replace("GMT", "") || "+00:00";
			return {
				instant: value,
				local: `${part("year")}-${part("month")}-${part("day")}T${part("hour")}:${part("minute")}${offset}`,
				weekday: new Intl.DateTimeFormat("en", { timeZone, weekday: "long" }).format(date),
			};
		});
}
