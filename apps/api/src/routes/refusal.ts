import { neverConnected } from "@heygofer/core/web";
import { Unreadable } from "@heygofer/core/vault";
import { DatabaseUnavailable } from "@heygofer/db";
import { HttpError } from "./index.ts";

const chainOf = (error: unknown): { code?: unknown; severity?: unknown; name?: unknown }[] => {
	const chain = [];
	for (let at = error; at && typeof at === "object" && chain.length < 5; at = (at as { cause?: unknown }).cause) chain.push(at);
	return chain;
};

const NETWORK = /^(E(CONN\w*|HOSTUNREACH|NETUNREACH|AI_AGAIN|NOTFOUND|PIPE|TIMEDOUT)|UND_ERR_\w+)$/;

const PROGRAM_ERRORS = [TypeError, SyntaxError, RangeError, ReferenceError, DOMException];

export function refusal(error: unknown, code: string, status = 400, unanswered?: string): unknown {
	if (error instanceof HttpError) return error;
	const chain = chainOf(error);
	if (chain.some((one) => one.severity !== undefined || one instanceof DatabaseUnavailable || one instanceof Unreadable)) return error;
	if (chain[0]?.code === "ERR_INVALID_URL") return new HttpError(400, code, "That is not a web address.");
	if (chain.some((one) => one.name === "TimeoutError" || NETWORK.test(String(one.code)))) {
		console.error(`${code}: not reached`, error);
		return new HttpError(
			502,
			code,
			unanswered ??
				(neverConnected(error)
					? "The other service could not be reached. Try again in a moment."
					: "The other service stopped answering. Check whether it worked before you try again."),
		);
	}
	if (PROGRAM_ERRORS.some((kind) => error instanceof kind)) return error;
	if (chain.length > 1) console.error(`${code}: refused`, error);
	return new HttpError(status, code, (error instanceof Error ? error.message : String(error)).slice(0, 300));
}

export const refusing = <T>(code: string, work: () => Promise<T>, status?: number, unanswered?: string): Promise<T> =>
	Promise.resolve()
		.then(work)
		.catch((error: unknown) => {
			throw refusal(error, code, status, unanswered);
		});
