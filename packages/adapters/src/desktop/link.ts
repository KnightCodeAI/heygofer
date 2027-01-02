import { type DesktopFrame, type ExecResult, OFFLINE, type ScreenResult } from "@heygofer/core/desktop";
import { LeaseHeldError, withLease } from "@heygofer/db";
import { topics } from "@heygofer/db";
import type pg from "pg";
import { type DesktopRelay, type DesktopRequest, mayHaveHappened } from "./relay.ts";

const EXEC_TIMEOUT_MS = 10 * 60_000;
const SESSION_RECHECK_MS = 30_000;
const LEASE_MS = 30_000;
const LEASE_RETRY_MS = 2_000;

export interface DesktopLinkDeps {
	pool: pg.Pool;
	relay: DesktopRelay;
	verifyTicket(ticket: string): Promise<{ accountId: string; sessionId: string } | undefined>;
	sessionLive(accountId: string, sessionId: string): Promise<boolean>;
	sessionRecheckMs?: number;
	answerWithinMs?: number;
}

export interface DesktopSocket {
	send(text: string): void;
	close(code: number, reason: string): void;
}

export function desktopLink(
	deps: DesktopLinkDeps,
	accountId: string,
	socket: DesktopSocket,
): { message(text: string): Promise<void>; sessionId(): string | undefined; closed(): void } {
	let linked: { sessionId: string; checkedAt: number; tls: boolean } | undefined;
	let open = true;
	type Answer = Extract<DesktopFrame, { kind: "exec-result" | "screen-result" }>;
	const pending = new Map<string, (answer: Answer | "cut") => void>();
	const tunnels = new Map<string, { data(base64: string): void; closed(reason?: string): void }>();
	let stopHolding: (() => void) | undefined;

	const close = (code: number, reason: string) => {
		if (!open) return;
		open = false;
		socket.close(code, reason);
		ended();
	};
	const ended = () => {
		open = false;
		stopHolding?.();
		for (const settle of pending.values()) settle("cut");
		pending.clear();
		for (const tunnel of tunnels.values()) tunnel.closed("offline");
		tunnels.clear();
	};
	const stillSignedIn = async () => {
		if (!linked) return false;
		if (Date.now() - linked.checkedAt < (deps.sessionRecheckMs ?? SESSION_RECHECK_MS)) return true;
		if (await deps.sessionLive(accountId, linked.sessionId)) {
			linked.checkedAt = Date.now();
			return true;
		}
		close(4401, "session ended");
		return false;
	};
	const answer = (request: DesktopRequest, signal: AbortSignal): AsyncIterable<string> =>
		request.kind === "exec"
			? execOnDesktop(request)
			: request.kind === "screen"
				? screenOnDesktop(request)
				: tunnelThroughDesktop(request, signal);
	const gone = () => {
		if (!open) throw new Error(OFFLINE);
	};

	const ask = async (
		frame: Extract<DesktopFrame, { kind: "exec" | "screen" }>,
	): Promise<Answer | "late" | "cut" | undefined> => {
		gone();
		if (!(await stillSignedIn()) || !open) return undefined;
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				pending.delete(frame.id);
				resolve("late");
			}, deps.answerWithinMs ?? EXEC_TIMEOUT_MS);
			pending.set(frame.id, (settled) => {
				clearTimeout(timer);
				resolve(settled);
			});
			socket.send(JSON.stringify(frame satisfies DesktopFrame));
		});
	};
	const unanswered = (why: "late" | "cut", request: DesktopRequest) => ({
		ok: false as const,
		own: true as const,
		error: `${why === "late" ? "The owner's computer did not answer in time." : "The connection to the owner's computer ended before it answered."}${mayHaveHappened(request)}`,
	});

	async function* execOnDesktop(request: Extract<DesktopRequest, { kind: "exec" }>): AsyncIterable<string> {
		const { botId, session, command } = request;
		const answer = await ask({ kind: "exec", id: crypto.randomUUID(), botId, session, command });
		const result: ExecResult =
			answer === undefined
				? { ok: false, own: true, error: OFFLINE }
				: answer === "late" || answer === "cut"
					? unanswered(answer, request)
					: answer.kind !== "exec-result"
						? { ok: false, own: true, error: "The desktop app answered something else." }
						: answer.refused
							? { ok: false, own: true, error: "The owner declined this command on their computer." }
							: answer.error
								? { ok: false, error: answer.error }
								: { ok: true, output: answer.output ?? "", exitCode: answer.exitCode ?? 0 };
		yield JSON.stringify(result);
	}

	async function* screenOnDesktop(request: Extract<DesktopRequest, { kind: "screen" }>): AsyncIterable<string> {
		const { botId, session, actions, keptOut } = request;
		const answer = await ask({ kind: "screen", id: crypto.randomUUID(), botId, session, actions, keptOut });
		const result: ScreenResult =
			answer === undefined
				? { ok: false, own: true, error: OFFLINE }
				: answer === "late" || answer === "cut"
					? unanswered(answer, request)
					: answer.kind !== "screen-result"
						? { ok: false, own: true, error: "The desktop app answered something else." }
						: answer.result.ok
							? answer.result
							: { ok: false, error: answer.result.error };
		yield JSON.stringify(result);
	}

	async function* tunnelThroughDesktop(
		request: Extract<DesktopRequest, { kind: "tunnel" }>,
		signal: AbortSignal,
	): AsyncIterable<string> {
		gone();
		if (!(await stillSignedIn()) || !open) throw new Error(OFFLINE);
		signal.throwIfAborted();
		if (request.tls && !linked?.tls) throw new Error("update the desktop app to load https pages through it");
		const [host, port] = splitTarget(request.target);
		const id = crypto.randomUUID();
		const pieces: string[] = [];
		const state: { done?: string } = {};
		let wake: (() => void) | undefined;
		tunnels.set(id, {
			data: (base64) => {
				pieces.push(base64);
				wake?.();
			},
			closed: (reason) => {
				state.done = reason ?? "end";
				wake?.();
			},
		});
		const stop = () => {
			state.done ??= (signal.reason as Error).message;
			wake?.();
		};
		signal.addEventListener("abort", stop, { once: true });
		socket.send(
			JSON.stringify({
				kind: "proxy-open",
				id,
				host,
				port,
				...(request.tls ? { tls: true } : {}),
			} satisfies DesktopFrame),
		);
		socket.send(JSON.stringify({ kind: "proxy-data", id, data: request.request } satisfies DesktopFrame));
		try {
			while (true) {
				while (pieces.length > 0) yield pieces.shift()!;
				if (state.done !== undefined) {
					if (state.done !== "end")
						throw new Error(
							state.done.startsWith("refused") ? "the desktop app would not connect to that address" : state.done,
						);
					return;
				}
				await new Promise<void>((resolve) => (wake = resolve));
			}
		} finally {
			signal.removeEventListener("abort", stop);
			if (tunnels.delete(id)) socket.send(JSON.stringify({ kind: "proxy-close", id } satisfies DesktopFrame));
		}
	}

	const hold = async () => {
		while (open) {
			try {
				await withLease(deps.pool, topics.desktop(accountId), { ttlMs: LEASE_MS }, async (lease) => {
					stopHolding = deps.relay.hold(accountId, lease, answer);
					await new Promise<void>((resolve) => {
						const done = () => resolve();
						lease.signal.addEventListener("abort", done, { once: true });
						const check = setInterval(() => {
							if (!open) {
								clearInterval(check);
								done();
							}
						}, 500);
					});
					stopHolding?.();
				});
			} catch (error) {
				if (!(error instanceof LeaseHeldError)) console.error(`desktop ${accountId}: holding the link`, error);
			}
			if (open) await new Promise((resolve) => setTimeout(resolve, LEASE_RETRY_MS));
		}
	};

	return {
		message: async (text) => {
			let frame: DesktopFrame;
			try {
				frame = JSON.parse(text) as DesktopFrame;
			} catch {
				return close(4400, "bad frame");
			}
			if (!linked) {
				const principal = frame.kind === "auth" ? await deps.verifyTicket(frame.ticket) : undefined;
				if (!principal || principal.accountId !== accountId) return close(4401, "unauthorized");
				linked = {
					sessionId: principal.sessionId,
					checkedAt: Date.now(),
					tls: frame.kind === "auth" && frame.tls === true,
				};
				void hold();
				return;
			}
			if (!(await stillSignedIn())) return;
			if (frame.kind === "proxy-data") return tunnels.get(frame.id)?.data(frame.data);
			if (frame.kind === "proxy-close") {
				const tunnel = tunnels.get(frame.id);
				tunnels.delete(frame.id);
				return tunnel?.closed(frame.reason);
			}
			if (frame.kind !== "exec-result" && frame.kind !== "screen-result") return;
			const settle = pending.get(frame.id);
			if (!settle) return;
			pending.delete(frame.id);
			settle(frame);
		},
		sessionId: () => linked?.sessionId,
		closed: ended,
	};
}

function splitTarget(target: string): [string, number] {
	const at = target.lastIndexOf(":");
	return [target.slice(0, at).replace(/^\[|\]$/g, ""), Number(target.slice(at + 1))];
}
