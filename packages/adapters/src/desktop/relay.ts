import { randomUUID } from "node:crypto";
import { assertLeaseHeld, type Fanout, type HeldLease, inAccount, publish, type Signal, topics } from "@heygofer/db";
import type pg from "pg";
import { actsOnOwnersComputer } from "@heygofer/core/approvals";
import type { ScreenRequest } from "@heygofer/core/desktop";

export type DesktopRequest =
	| { kind: "exec"; botId: string; session: string; command: string }
	| { kind: "tunnel"; target: string; request: string; tls?: boolean }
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
const NOTIFIED_MAX = 6_500;
const notifiedBytes = (text: string) => Buffer.byteLength(JSON.stringify(JSON.stringify(text)));

export interface DesktopRelay {
	ask(accountId: string, request: DesktopRequest, options?: { timeoutMs?: number }): AsyncIterable<string>;
	hold(accountId: string, lease: HeldLease, answer: (request: DesktopRequest) => AsyncIterable<string>): () => void;
}

export class DesktopGone extends Error {
	override readonly name = "DesktopGone";
}

export function createDesktopRelay(pool: pg.Pool, fanout: Fanout): DesktopRelay {
	const forget = (accountId: string, id: string) =>
		inAccount(pool, accountId, (db) => db.query("DELETE FROM desktop_requests WHERE id = $1", [id])).then(
			() => true,
			(error: unknown) => (console.error(`desktop relay ${accountId}: a request was not removed`, error), false),
		);
	return {
		async *ask(accountId, request, options = {}) {
			const held = await inAccount(pool, accountId, (db) =>
				db.query("SELECT 1 FROM leases WHERE key = $1 AND expires_at > clock_timestamp()", [topics.desktop(accountId)]),
			);
			if (!held.rowCount) throw new DesktopGone("Your computer is not reachable: the desktop app is not running.");
			const id = randomUUID();
			const queue: ReplyChunk[] = [];
			let wake: (() => void) | undefined;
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
				const neverTaken = () =>
					inAccount(pool, accountId, (db) =>
						db.query("DELETE FROM desktop_requests WHERE id = $1 AND state = 'queued'", [id]),
					).then(
						(removed) => removed.rowCount === 1,
						(error: unknown) => (console.error(`desktop relay ${accountId}: request ${id}`, error), false),
					);
				while (true) {
					queue.sort((a, b) => a.seq - b.seq);
					while (queue[0]?.seq === next) {
						const chunk = queue.shift()!;
						next++;
						dropped = false;
						lastChecked = Date.now();
						if ("error" in chunk) throw new DesktopGone(chunk.error);
						if ("end" in chunk) return;
						yield chunk.data;
					}
					if (Date.now() > deadline)
						throw new DesktopGone(
							`Your computer did not answer in time.${(await neverTaken()) ? "" : mayHaveHappened(request)}`,
						);
					if (Date.now() - lastChecked > LEASE_CHECK_MS) {
						const checked = await inAccount(pool, accountId, (db) =>
							db.query<{ served: boolean | null; state: string | null }>(
								`SELECT r.taken_fence = l.fence AS served, r.state FROM leases l
								 LEFT JOIN desktop_requests r ON r.id = $2
								 WHERE l.key = $1 AND l.expires_at > clock_timestamp()`,
								[topics.desktop(accountId), id],
							),
						).catch((error: unknown) =>
							console.error(`desktop relay ${accountId}: request ${id} was not checked`, error),
						);
						lastChecked = Date.now();
						if (!checked) continue;
						const seen = checked.rows[0];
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
					}
					await new Promise<void>((resolve) => {
						wake = resolve;
						setTimeout(resolve, 250);
					});
					wake = undefined;
				}
			} finally {
				unsubscribe();
				await forget(accountId, id);
			}
		},

		hold(accountId, lease, answer) {
			let stopped = false;
			let taking = inAccount(pool, accountId, (db) =>
				db.query(
					`DELETE FROM desktop_requests WHERE account_id = $1 AND CASE WHEN state = 'queued'
					 THEN created_at < now() - $2 * interval '1 millisecond' ELSE COALESCE(taken_fence, 0) < $3 END`,
					[accountId, 2 * TAKE_WITHIN_MS, lease.fence],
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
			const serve = async (id: string, request: DesktopRequest) => {
				let seq = 0;
				const send = async (chunk: Omit<ReplyChunk, "seq">) => {
					await publish(pool, { topic: topics.desktopReply(id), detail: JSON.stringify({ seq, ...chunk }) }).catch(
						(error: unknown) => {
							console.error(`desktop relay ${accountId}: an answer to request ${id} was not sent`, error);
							throw new Error(`The answer from your computer was lost.${mayHaveHappened(request)}`);
						},
					);
					seq++;
				};
				try {
					for await (const piece of answer(request)) {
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
				}
				while (!(await forget(accountId, id)) && !stopped && !lease.signal.aborted)
					await new Promise((resolve) => setTimeout(resolve, LEASE_CHECK_MS));
			};
			const unsubscribe = fanout.subscribe(topics.desktop(accountId), take);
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
