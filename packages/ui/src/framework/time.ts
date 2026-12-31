const FORMATS = {
	date: ["en-CA", { year: "numeric", month: "2-digit", day: "2-digit" }],
	day: ["en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }],
	time: ["en-US", { hour: "numeric", minute: "2-digit" }],
} satisfies Record<string, [string, Intl.DateTimeFormatOptions]>;

let zoneNow: string | undefined;

export function timeZoneName(): string {
	if (zoneNow === undefined) {
		zoneNow = new Intl.DateTimeFormat().resolvedOptions().timeZone;
		queueMicrotask(() => {
			zoneNow = undefined;
		});
	}
	return zoneNow;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

export function dateFormat(name: keyof typeof FORMATS, timeZone?: string): Intl.DateTimeFormat {
	const key = `${name} ${timeZone ?? timeZoneName()}`;
	const known = formatters.get(key);
	if (known) return known;
	const [locale, options] = FORMATS[name];
	const made = new Intl.DateTimeFormat(locale, { ...options, timeZone });
	formatters.set(key, made);
	return made;
}

export function formatDay(at: number, timeZone?: string): string {
	const parts = dateFormat("day", timeZone).formatToParts(at);
	const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? "";
	return `${get("weekday")}, ${get("month")} ${get("day")} ${get("hour")}:${get("minute")} ${get("dayPeriod")}`;
}

export function formatStamp(at: number, now = Date.now(), timeZone?: string): string {
	const day = dateFormat("date", timeZone);
	if (day.format(at) === day.format(now)) return `Today ${formatTime(at, timeZone)}`;
	if (day.format(at) === day.format(now - 86_400_000)) return `Yesterday ${formatTime(at, timeZone)}`;
	return formatDay(at, timeZone);
}

export function formatAge(at: number, now = Date.now()): string {
	const seconds = Math.max(0, Math.floor((now - at) / 1000));
	const day = 86_400;
	if (seconds < 60) return "now";
	if (seconds < 3_600) return `${Math.floor(seconds / 60)}m`;
	if (seconds < day) return `${Math.floor(seconds / 3_600)}h`;
	if (seconds < 30 * day) return `${Math.floor(seconds / day)}d`;
	if (seconds < 365 * day) return `${Math.floor(seconds / (30 * day))}mo`;
	return `${Math.floor(seconds / (365 * day))}y`;
}

export function libraryGroup(at: number, now = Date.now()): "today" | "week" | "older" {
	const midnight = (daysAgo: number) => {
		const start = new Date(now);
		start.setDate(start.getDate() - daysAgo);
		return start.setHours(0, 0, 0, 0);
	};
	return at >= midnight(0) ? "today" : at >= midnight(6) ? "week" : "older";
}

export function formatTime(at: number, timeZone?: string): string {
	return dateFormat("time", timeZone).format(at);
}

export function delay(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(signal.reason);
		const abort = () => {
			clearTimeout(timer);
			reject(signal?.reason);
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", abort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", abort, { once: true });
	});
}

export function withTimeout<T>(work: Promise<T>, ms: number, error: () => Error): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(error()), ms);
	});
	return Promise.race([work, late]).finally(() => clearTimeout(timer));
}
