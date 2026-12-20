import type { ChannelDelivery } from "@heygofer/core/channels";

export const WAIT_MS = 5_000;

export function askedWait(response: Response): number {
	const header = response.headers.get("retry-after");
	if (!header) return WAIT_MS;
	const ms = /^[\d.]+$/.test(header) ? Number(header) * 1_000 : Date.parse(header) - Date.now();
	return Number.isFinite(ms) ? Math.max(0, ms) : WAIT_MS;
}

export function refused(app: string, response: Response, posted: boolean, why = ""): ChannelDelivery {
	return {
		ok: false,
		error: `${app} answered ${response.status}${why}`,
		retryable: response.status >= 500 || response.status === 429,
		...(posted
			? { posted: "partly" as const }
			: response.status === 429
				? { waitMs: askedWait(response) }
				: response.status >= 500 || (response.ok && !why)
					? { posted: "maybe" as const }
					: {}),
	};
}
