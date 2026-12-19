import { HttpError } from "./index.ts";

const chainOf = (error: unknown): { code?: unknown; severity?: unknown; name?: unknown }[] => {
	const chain = [];
	for (let at = error; at && typeof at === "object" && chain.length < 5; at = (at as { cause?: unknown }).cause) chain.push(at);
	return chain;
};

const NETWORK = /^(E(CONN\w*|HOSTUNREACH|NETUNREACH|AI_AGAIN|NOTFOUND|PIPE|TIMEDOUT)|UND_ERR_\w+)$/;

export function refusal(error: unknown, code: string, status = 400): unknown {
	if (error instanceof HttpError) return error;
	const chain = chainOf(error);
	if (chain.some((one) => one.severity !== undefined)) return error;
	if (chain.some((one) => one.code === "ERR_INVALID_URL")) return new HttpError(400, code, "That is not a web address.");
	if (chain.some((one) => one.name === "TimeoutError" || NETWORK.test(String(one.code)))) {
		console.error(`${code}: not reached`, error);
		return new HttpError(502, code, "The other service did not answer. Try again in a moment.");
	}
	if (error instanceof TypeError || error instanceof SyntaxError || error instanceof RangeError || error instanceof ReferenceError) return error;
	return new HttpError(status, code, (error instanceof Error ? error.message : String(error)).slice(0, 300));
}

export const refusing = <T>(code: string, work: () => Promise<T>, status?: number): Promise<T> =>
	Promise.resolve()
		.then(work)
		.catch((error: unknown) => {
			throw refusal(error, code, status);
		});
