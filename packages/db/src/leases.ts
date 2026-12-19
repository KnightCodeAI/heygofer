import type pg from "pg";

export type LeaseQueries = Pick<pg.Pool | pg.PoolClient, "query">;

export interface HeldLease {
	readonly key: string;
	readonly fence: number;
	readonly signal: AbortSignal;
}

export interface LeaseOptions {
	ttlMs: number;
	signal?: AbortSignal;
}

export class LeaseHeldError extends Error {
	override readonly name = "LeaseHeldError";
	readonly key: string;

	constructor(key: string) {
		super(`Another process holds the lease on ${key}`);
		this.key = key;
	}
}

export class LeaseLostError extends Error {
	override readonly name = "LeaseLostError";
	readonly key: string;

	constructor(key: string, options?: { cause?: unknown }) {
		super(`Lost the lease on ${key}`, options);
		this.key = key;
	}
}

export async function withLease<T>(
	db: LeaseQueries,
	key: string,
	options: LeaseOptions,
	work: (lease: HeldLease) => Promise<T>,
): Promise<T> {
	options.signal?.throwIfAborted();
	let takenAt = Date.now();
	const fence = await takeLease(db, key, options.ttlMs);
	if (fence === undefined) throw new LeaseHeldError(key);
	if (options.signal?.aborted) {
		await releaseQuietly(db, key, fence);
		throw options.signal.reason;
	}
	if (Date.now() - takenAt > options.ttlMs / 5) {
		const confirmedAt = Date.now();
		const confirmed = await renewLease(db, key, fence, options.ttlMs).catch(async (error: unknown) => {
			await releaseQuietly(db, key, fence);
			throw error;
		});
		if (!confirmed) throw new LeaseLostError(key);
		takenAt = confirmedAt;
	}
	const lost = new AbortController();
	const stopRenewing = new AbortController();
	const signal = options.signal ? AbortSignal.any([options.signal, lost.signal]) : lost.signal;
	const renewing = keepRenewed(db, key, fence, options.ttlMs, takenAt, lost, stopRenewing.signal);
	const running = Promise.resolve().then(() => work({ key, fence, signal }));
	let settled = false;
	const released = running
		.then(
			() => undefined,
			() => undefined,
		)
		.then(async () => {
			settled = true;
			stopRenewing.abort();
			await renewing;
			await releaseQuietly(db, key, fence);
		});
	try {
		return await raceAbort(running, signal);
	} finally {
		stopRenewing.abort();
		if (settled || !signal.aborted) await released;
	}
}

export async function assertLeaseHeld(
	tx: { query(text: string, values: (string | number)[]): Promise<{ rowCount: number | null }> },
	lease: Pick<HeldLease, "key" | "fence">,
): Promise<void> {
	const { rowCount } = await tx.query(
		"SELECT 1 FROM leases WHERE key = $1 AND fence = $2 AND expires_at > clock_timestamp() FOR SHARE",
		[lease.key, lease.fence],
	);
	if (!rowCount) throw new LeaseLostError(lease.key);
}

async function takeLease(db: LeaseQueries, key: string, ttlMs: number): Promise<number | undefined> {
	const { rows } = await db.query<{ fence: string }>(
		`INSERT INTO leases (key, fence, expires_at)
		VALUES ($1, nextval('leases_fence_seq'), clock_timestamp() + $2::float8 * interval '1 millisecond')
		ON CONFLICT (key) DO UPDATE
			SET fence = EXCLUDED.fence, expires_at = EXCLUDED.expires_at
			WHERE leases.expires_at <= clock_timestamp()
		RETURNING fence`,
		[key, ttlMs],
	);
	return rows[0] && Number(rows[0].fence);
}

async function renewLease(db: LeaseQueries, key: string, fence: number, ttlMs: number): Promise<boolean> {
	const { rowCount } = await db.query(
		`UPDATE leases SET expires_at = clock_timestamp() + $3::float8 * interval '1 millisecond'
		WHERE key = $1 AND fence = $2 AND expires_at > clock_timestamp()`,
		[key, fence, ttlMs],
	);
	return (rowCount ?? 0) > 0;
}

async function releaseLease(db: LeaseQueries, key: string, fence: number): Promise<void> {
	await db.query("DELETE FROM leases WHERE key = $1 AND fence = $2", [key, fence]);
}

async function releaseQuietly(db: LeaseQueries, key: string, fence: number): Promise<void> {
	await releaseLease(db, key, fence).catch((error: unknown) => console.warn(`lease ${key}: release failed`, error));
}

async function keepRenewed(
	db: LeaseQueries,
	key: string,
	fence: number,
	ttlMs: number,
	takenAt: number,
	lost: AbortController,
	stop: AbortSignal,
): Promise<void> {
	const everyMs = ttlMs / 5;
	let keptUntil = takenAt + ttlMs - everyMs;
	while (!stop.aborted) {
		await delay(everyMs, stop);
		if (stop.aborted) return;
		const sentAt = Date.now();
		let renewed: boolean | undefined;
		let failure: unknown;
		while (renewed === undefined && !stop.aborted && Date.now() < keptUntil) {
			try {
				renewed = await renewLease(db, key, fence, ttlMs);
			} catch (error) {
				failure = error;
				console.warn(`lease ${key}: renewal failed, trying again`, error);
				await delay(Math.min(1_000, everyMs / 4), stop);
			}
		}
		if (stop.aborted) return;
		if (renewed !== true) {
			lost.abort(new LeaseLostError(key, failure === undefined ? undefined : { cause: failure }));
			return;
		}
		keptUntil = sentAt + ttlMs - everyMs;
	}
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted) return resolve();
		const done = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal.addEventListener("abort", done, { once: true });
	});
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) return Promise.reject(signal.reason);
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error: unknown) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}
