import {
	type ExecResult,
	HttpResponseReader,
	LOCAL_OFFLINE,
	OFFLINE,
	requestBytes,
	type ScreenRequest,
	type ScreenResult,
} from "@heygofer/core/desktop";
import { inAccount, topics } from "@heygofer/db";
import type pg from "pg";
import { DesktopGone, type DesktopRelay, type DesktopRequest } from "./relay.ts";

export async function desktopOnline(pool: pg.Pool, accountId: string): Promise<boolean> {
	const held = await inAccount(pool, accountId, (db) =>
		db.query("SELECT 1 FROM leases WHERE key = $1 AND expires_at > clock_timestamp()", [topics.desktop(accountId)]),
	);
	return (held.rowCount ?? 0) > 0;
}

async function askOnce<T>(
	relay: DesktopRelay,
	accountId: string,
	request: DesktopRequest,
): Promise<T | { ok: false; error: string; own: true }> {
	try {
		let text = "";
		for await (const piece of relay.ask(accountId, request, { timeoutMs: 11 * 60_000 })) text += piece;
		return JSON.parse(text) as T;
	} catch (error) {
		if (error instanceof DesktopGone)
			return { ok: false, own: true, error: /not reachable/.test(error.message) ? OFFLINE : error.message };
		throw error;
	}
}

export const desktopExec = (
	relay: DesktopRelay,
	accountId: string,
	input: { botId: string; session: string; command: string },
): Promise<ExecResult> => askOnce<ExecResult>(relay, accountId, { kind: "exec", ...input });

export const desktopScreen = (relay: DesktopRelay, accountId: string, input: ScreenRequest): Promise<ScreenResult> =>
	askOnce<ScreenResult>(relay, accountId, { kind: "screen", ...input });

export async function desktopFetch(
	relay: DesktopRelay,
	accountId: string,
	url: URL,
	init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal; background?: boolean },
): Promise<Response> {
	const cancelled = new AbortController();
	const request = Buffer.from(requestBytes(url, init)).toString("base64");
	const pieces = relay
		.ask(
			accountId,
			url.protocol === "https:"
				? { kind: "tunnel", target: `${url.hostname}:${url.port || 443}`, request, tls: true }
				: {
						kind: "tunnel",
						target: `${url.hostname}:${url.port || 80}`,
						request,
						...(init.background ? { background: true } : {}),
					},
			{
				timeoutMs: 60 * 60_000,
				signal: init.signal ? AbortSignal.any([init.signal, cancelled.signal]) : cancelled.signal,
			},
		)
		[Symbol.asyncIterator]();
	let controller!: ReadableStreamDefaultController<Uint8Array>;
	let answer!: (response: Response) => void;
	let fail!: (error: Error) => void;
	const answered = new Promise<Response>((resolve, reject) => ((answer = resolve), (fail = reject)));
	let started = false;
	const body = new ReadableStream<Uint8Array>({
		start: (control) => void (controller = control),
		cancel: () => cancelled.abort(),
	});
	const reader = new HttpResponseReader({
		head: (status, headers) => {
			started = true;
			for (const name of ["content-length", "transfer-encoding", "connection", "keep-alive"]) headers.delete(name);
			answer(new Response([204, 205, 304].includes(status) ? null : body, { status, headers }));
		},
		body: (bytes) => controller.enqueue(bytes),
		end: () => controller.close(),
		error: (reason) => {
			if (started) controller.error(new Error(reason));
			else fail(new Error(reason));
		},
	});
	void (async () => {
		try {
			while (true) {
				const next = await pieces.next();
				if (next.done) break;
				reader.feed(new Uint8Array(Buffer.from(next.value, "base64")));
			}
			reader.closed("end");
		} catch (error) {
			const message =
				error instanceof DesktopGone && /not reachable/.test(error.message)
					? LOCAL_OFFLINE
					: error instanceof Error
						? error.message
						: String(error);
			if (started) reader.closed(message);
			else fail(error instanceof DesktopGone ? new DesktopGone(message) : new Error(message));
		}
	})();
	return answered;
}
