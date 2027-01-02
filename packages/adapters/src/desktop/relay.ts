import { randomUUID } from "node:crypto";
import { assertLeaseHeld, type Fanout, type HeldLease, inAccount, publish, type Signal, topics } from "@heygofer/db";
import type pg from "pg";
import { actsOnOwnersComputer } from "@heygofer/core/approvals";
import { LOCAL_BUSY, type ScreenRequest } from "@heygofer/core/desktop";

export type DesktopRequest =
	| { kind: "exec"; botId: string; session: string; command: string }
	| { kind: "tunnel"; target: string; request: string; tls?: boolean; background?: boolean }
	| ({ kind: "screen" } & ScreenRequest);

export const mayHaveHappened = (request: DesktopRequest): string =>
	request.kind === "exec" ||
	(request.kind === "screen" && actsOnOwnersComputer("my_screen_act", { actions: request.actions }))
		? " It may have happened: look before doing it again."
		: "";

export type ReplyChunk = { seq: number; data: string } | { seq: number; end: true } | { seq: number; error: string };

/** NOTIFY carries at most 8000 bytes; chunks stay below it with room for the envelope. */
export const CHUNK_BYTES = 6_000;
export const LEASE_CHECK_MS = 1_000;
const TAKE_WITHIN_MS = 60_000;
const STOP = "stop:";
const NOTIFIED_MAX = 6_500;
const notifiedBytes = (text: string) => Buffer.byteLength(JSON.stringify(JSON.stringify(text)));

export interface DesktopRelay {
	ask(
		accountId: string,
		request: DesktopRequest,
		options?: { timeoutMs?: number; signal?: AbortSignal },
	): AsyncIterable<string>;
	hold(
		accountId: string,
		lease: HeldLease,
		answer: (request: DesktopRequest, signal: AbortSignal) => AsyncIterable<string>,
	): () => void;
}

export class DesktopGone extends Error {
	override readonly name = "DesktopGone";
}

export function createDesktopRelay(pool: pg.Pool, fanout: Fanout): DesktopRelay {
	const forget = (accountId: string, id: string) =>
		inAccount(pool, accountId, (db) =>
			db.query<{ state: string }>("DELETE FROM desktop_requests WHERE id = $1 RETURNING state", [id]),
		).catch((error: unknown) => console.error(`desktop relay ${accountId}: a request was not removed`, error));
	const leave = async (accountId: string, id: string, answered: boolean) => {
		const left = await forget(accountId, id);
		if (!answered && left?.rows[0]?.state === "taken")
			await publish(pool, { topic: topics.desktop(accountId), detail: `${STOP}${id}` }).catch((error: unknown) =>
				console.error(`desktop relay ${accountId}: a request was not stopped`, error),
			);
	};
	return {
		async *ask(accountId, request, options = {}) {
			const held = await inAccount(pool, accountId, (db) =>
				db.query("SELECT 1 FROM leases WHERE key = $1 AND expires_at > clock_timestamp()", [topics.desktop(accountId)]),
			);
			if (!held.rowCount) throw new DesktopGone("Your computer is not reachable: the desktop app is not running.");
			const id = randomUUID();
			const queue: ReplyChunk[] = [];
			let wake: (() => void) | undefined;
			let answered = false;
			const stopped = () => wake?.();
			options.signal?.addEventListener("abort", stopped, { once: true });
			const unsubscribe = fanout.subscribe(topics.desktopReply(id), (signal: Signal) => {
				if (signal.detail === undefined) return;
				queue.push(JSON.parse(signal.detail) as ReplyChunk);
				wake?.();
			});
			try {
				await inAccount(pool, accountId, async (db) => {
					await db.query("INSERT INTO desktop_requests (id, account_id, kind, request) VALUES ($1, $2, $3, $4)", [
						id,
						accountId,
						request.kind,
						JSON.stringify(request),
					]);
					await publish(db, { topic: topics.desktop(accountId), detail: id });
				});
				const asked = Date.now();
				const deadline = asked + (options.timeoutMs ?? 5 * 60_000);
				let next = 0;
				let dropped = false;
				let lastChecked = Date.now();
				const neverTaken = async () =>
					(
						await inAccount(pool, accountId, (db) =>
							db.query("DELETE FROM desktop_requests WHERE id = $1 AND state = 'queued'", [id]),
						)
					).rowCount === 1;
				while (true) {
					if (options.signal?.aborted) throw new DesktopGone("The request was stopped.");
					queue.sort((a, b) => a.seq - b.seq);
					while (queue[0]?.seq === next) {
						const chunk = queue.shift()!;
						next++;
						dropped = false;
						lastChecked = Date.now();
						answered = "error" in chunk || "end" in chunk;
						if ("error" in chunk) throw new DesktopGone(chunk.error);
						if ("end" in chunk) return;
						yield chunk.data;
					}
					if (Date.now() > deadline)
						throw new DesktopGone(
							`Your computer did not answer in time.${(await neverTaken()) ? "" : mayHaveHappened(request)}`,
						);
					if (Date.now() - lastChecked > LEASE_CHECK_MS) {
						const {
							rows: [seen],
						} = await inAccount(pool, accountId, (db) =>
							db.query<{ served: boolean | null; state: string | null }>(
								`SELECT r.taken_fence = l.fence AS served, r.state FROM leases l
								 LEFT JOIN desktop_requests r ON r.id = $2
								 WHERE l.key = $1 AND l.expires_at > clock_timestamp()`,
								[topics.desktop(accountId), id],
							),
						);
						const waiting = seen?.state === "queued";
						if (!seen && (await neverTaken()))
							throw new DesktopGone("Your computer stopped answering before it got the request.");
						if (!seen || (!waiting && !seen.served && dropped))
							throw new DesktopGone(
								`Your computer stopped answering. The request was not sent again.${mayHaveHappened(request)}`,
							);
						dropped = !waiting && !seen.served;
						if (waiting && Date.now() - asked > TAKE_WITHIN_MS && (await neverTaken()))
							throw new DesktopGone("Your computer did not answer in time.");
						lastChecked = Date.now();
					}
					await new Promise<void>((resolve) => {
						wake = resolve;
						setTimeout(resolve, 250);
					});
					wake = undefined;
				}
			} finally {
				unsubscribe();
				options.signal?.removeEventListener("abort", stopped);
				await leave(accountId, id, answered);
			}
		},

		hold(accountId, lease, answer) {
			let stopped = false;
			const running = new Map<string, AbortController>();
			const stoppedEarly = new Set<string>();
			const turns = new Map<string, number>();
			const helpers = new Map<AbortController, string>();
			let taking = inAccount(pool, accountId, (db) =>
				db.query(
					`DELETE FROM desktop_requests WHERE account_id = $1 AND CASE WHEN state = 'queued'
					 THEN created_at < now() - $2 * interval '1 millisecond' ELSE COALESCE(taken_fence, 0) < $3 END`,
					[accountId, TAKE_WITHIN_MS, lease.fence],
				),
			).then(
				() => undefined,
				(error: unknown) => console.error(`desktop relay ${accountId}: old requests were not removed`, error),
			);
			const take = () => {
				taking = taking
					.then(async () => {
						while (!stopped && !lease.signal.aborted) {
							const taken = await inAccount(pool, accountId, async (db) => {
								await assertLeaseHeld(db, lease);
								const { rows } = await db.query<{ id: string; request: string }>(
									`UPDATE desktop_requests SET state = 'taken', taken_fence = $2
									 WHERE id = (SELECT id FROM desktop_requests WHERE account_id = $1 AND state = 'queued'
									               AND created_at > now() - $3 * interval '1 millisecond'
									             ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
									 RETURNING id, request`,
									[accountId, lease.fence, TAKE_WITHIN_MS],
								);
								return rows[0];
							});
							if (!taken) return;
							void serve(taken.id, JSON.parse(taken.request) as DesktopRequest);
						}
					})
					.catch((error: unknown) => console.error(`desktop relay ${accountId}: taking requests failed`, error));
			};
			const stopRequest = (id: string) => {
				const serving = running.get(id);
				if (serving) serving.abort(new Error("The request was stopped."));
				else stoppedEarly.add(id);
			};
			const takeTurn = (target: string) => {
				turns.set(target, (turns.get(target) ?? 0) + 1);
				for (const [helper, at] of helpers) if (at === target) helper.abort(new Error(LOCAL_BUSY));
				return () => {
					const left = turns.get(target)! - 1;
					if (left > 0) turns.set(target, left);
					else turns.delete(target);
				};
			};
			const serve = async (id: string, request: DesktopRequest) => {
				if (stoppedEarly.delete(id)) return;
				const stop = new AbortController();
				running.set(id, stop);
				let done: (() => void) | undefined;
				let seq = 0;
				const send = async (chunk: Omit<ReplyChunk, "seq">) => {
					await publish(pool, { topic: topics.desktopReply(id), detail: JSON.stringify({ seq, ...chunk }) });
					seq++;
				};
				try {
					if (request.kind === "tunnel" && request.background) {
						if (turns.has(request.target)) throw new Error(LOCAL_BUSY);
						helpers.set(stop, request.target);
					} else if (request.kind === "tunnel") done = takeTurn(request.target);
					for await (const piece of answer(request, stop.signal)) {
						for (let at = 0, size = 0; at < piece.length; at += size) {
							size = CHUNK_BYTES;
							while (notifiedBytes(piece.slice(at, at + size)) > NOTIFIED_MAX) size = Math.floor(size / 2);
							await send({ data: piece.slice(at, at + size) });
						}
					}
					await send({ end: true });
				} catch (error) {
					await send({ error: (error instanceof Error ? error.message : String(error)).slice(0, 500) }).catch(
						() => undefined,
					);
				} finally {
					done?.();
					helpers.delete(stop);
					running.delete(id);
				}
				await forget(accountId, id);
			};
			const unsubscribe = fanout.subscribe(topics.desktop(accountId), ({ detail }: Signal) =>
				detail?.startsWith(STOP) ? stopRequest(detail.slice(STOP.length)) : take(),
			);
			const unresync = fanout.onReconnect(take);
			take();
			return () => {
				stopped = true;
				unsubscribe();
				unresync();
			};
		},
	};
}
