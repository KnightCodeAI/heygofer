export async function answerWithin<T>(
	service: string,
	seconds: number,
	ask: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
	const signal = AbortSignal.timeout(seconds * 1_000);
	try {
		return await ask(signal);
	} catch (error) {
		if (!signal.aborted) throw error;
		throw new Error(`${service} did not answer within ${seconds} seconds`, { cause: error });
	}
}
