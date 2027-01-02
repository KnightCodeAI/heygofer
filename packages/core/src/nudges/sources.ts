import { holdsSecret, redactedStart, redactSecrets } from "../memory/redact.ts";

export interface ObservationSource {
	id: string;
	label: string;
	description: string;
	revision: string;
	readable: boolean;
	pollIntervalMs?: number;
	changeToken?: string;
	tools?: boolean;
}

export interface ObservationQuery {
	revision?: string;
	ids?: string[];
	since?: string;
	cursor?: string;
	asOf?: string;
	query?: string;
	tool?: string;
	args?: Record<string, unknown>;
}

export interface ObservationRecord {
	id: string;
	version: string;
	available: boolean;
	error?: "unavailable";
	url?: string;
	data: Record<string, unknown>;
}

export interface ObservationBatch {
	records: ObservationRecord[];
	nextCursor?: string;
}

export interface ObservationProvider {
	id: string;
	sources(options: { tokens: boolean }): Promise<ObservationSource[]>;
	read(sourceId: string, query: ObservationQuery, signal: AbortSignal): Promise<ObservationBatch>;
}

export class ObservationCursorExpired extends Error {}

export class SourceReadFailed extends Error {
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

export interface Observations {
	sources(options?: { tokens: boolean }): Promise<ObservationSource[]>;
	read(
		input: ObservationQuery & { sourceId: string },
		signal: AbortSignal,
	): Promise<ObservationBatch & { checkedAt: string }>;
}

const MAX_RECORDS = 20;
const SECRET_KEY =
	/^(?:password|passcode|pin|secret|client_secret|token|access_token|refresh_token|id_token|api_?key|authorization|cookie|set-cookie|private_key|otp|cvv|cvc)$/i;

export function observations(providers: readonly ObservationProvider[]): Observations {
	const byId = new Map(providers.map((provider) => [provider.id, provider]));
	async function sources(options = { tokens: false }): Promise<ObservationSource[]> {
		const groups = await Promise.all(
			providers.map(async (provider) =>
				(await provider.sources(options)).map((source) => {
					if (
						source.pollIntervalMs !== undefined &&
						!(source.pollIntervalMs > 0 && Number.isFinite(source.pollIntervalMs))
					)
						throw new Error("A source returned an invalid check interval.");
					return {
						...source,
						id: `${provider.id}:${identifier(source.id)}`,
						label: redactSecrets(source.label),
						description: redactSecrets(source.description),
						revision: identifier(source.revision),
						readable: source.readable === true,
						...(source.changeToken !== undefined ? { changeToken: identifier(source.changeToken) } : {}),
					};
				}),
			),
		);
		const all = groups.flat();
		if (new Set(all.map((source) => source.id)).size !== all.length) throw new Error("Source ids must be unique.");
		return all;
	}
	async function read(input: ObservationQuery & { sourceId: string }, signal: AbortSignal) {
		signal.throwIfAborted();
		const source = (await sources()).find((candidate) => candidate.id === input.sourceId && candidate.readable);
		if (!source) throw new Error("This source is unavailable.");
		if (input.revision !== undefined && input.revision !== source.revision)
			throw new Error("The source changed before its read.");
		const separator = input.sourceId.indexOf(":");
		const provider = byId.get(input.sourceId.slice(0, separator));
		if (!provider) throw new Error("This source provider is unavailable.");
		const { sourceId: _, ...query } = input;
		const batch = await provider.read(
			input.sourceId.slice(separator + 1),
			{ ...query, revision: source.revision },
			signal,
		);
		signal.throwIfAborted();
		const result = sanitize(batch);
		if (
			!(await sources()).some(
				(current) => current.id === source.id && current.readable && current.revision === source.revision,
			)
		)
			throw new Error("The source changed during its read.");
		return { ...result, checkedAt: new Date().toISOString() };
	}
	return { sources, read };
}

export function sanitize(batch: ObservationBatch): ObservationBatch {
	if (!Array.isArray(batch.records) || batch.records.length > MAX_RECORDS)
		throw new Error("The source returned an invalid observation batch.");
	const budget = Math.floor(100_000 / Math.max(1, batch.records.length));
	return {
		...(batch.nextCursor ? { nextCursor: identifier(batch.nextCursor) } : {}),
		records: batch.records.map(({ id, version, available, error, url, data }) => ({
			id: identifier(id),
			version: identifier(version),
			available: available === true,
			...(error ? { error } : {}),
			...(url?.startsWith("https://") && redactSecrets(url) === url && url.length <= 2048 ? { url } : {}),
			data: bounded(clean(data) as Record<string, unknown>, budget),
		})),
	};
}

function identifier(value: string): string {
	if (typeof value !== "string" || !value || holdsSecret(value))
		throw new Error("A source returned a private identifier.");
	return value;
}

function clean(value: unknown, depth = 0): unknown {
	if (typeof value === "string") return redactedStart(value, 64_000);
	if (value === null || typeof value !== "object" || depth > 12) return typeof value === "object" ? null : value;
	if (Array.isArray(value)) return value.map((item) => clean(item, depth + 1));
	return Object.fromEntries(
		Object.entries(value as Record<string, unknown>)
			.filter(([key]) => !SECRET_KEY.test(key))
			.map(([key, item]) => [key, clean(item, depth + 1)]),
	);
}

export function bounded(data: Record<string, unknown>, budget: number): Record<string, unknown> {
	const json = JSON.stringify(data);
	if (json.length <= budget) return data;
	return { truncated: true, preview: json.slice(0, Math.max(0, budget - 100)) };
}
