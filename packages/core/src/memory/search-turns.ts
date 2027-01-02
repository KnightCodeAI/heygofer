const AT_ONCE = 3;
const OF_ONE_ACCOUNT = 2;

type Searches = { running: number; waiting: (() => void)[] };

const searches = new Map<string, Searches>();

function startNext(): void {
	const all = [...searches];
	if (all.reduce((sum, [, { running }]) => sum + running, 0) >= AT_ONCE) return;
	const [next] = all
		.filter(([, { running, waiting }]) => waiting.length > 0 && running < OF_ONE_ACCOUNT)
		.sort(([, a], [, b]) => a.running - b.running);
	if (!next) return;
	const [accountId, account] = next;
	searches.delete(accountId);
	searches.set(accountId, account);
	account.running++;
	account.waiting.shift()?.();
}

export async function searchInTurn<T>(accountId: string, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
	signal?.throwIfAborted();
	const account = searches.get(accountId) ?? { running: 0, waiting: [] };
	searches.set(accountId, account);
	const forget = () => {
		if (account.running === 0 && account.waiting.length === 0) searches.delete(accountId);
	};
	await new Promise<void>((start, stop) => {
		const leave = () => {
			account.waiting.splice(account.waiting.indexOf(begin), 1);
			forget();
			stop(signal?.reason);
		};
		const begin = () => {
			signal?.removeEventListener("abort", leave);
			start();
		};
		signal?.addEventListener("abort", leave, { once: true });
		account.waiting.push(begin);
		startNext();
	});
	try {
		return await work();
	} finally {
		account.running--;
		forget();
		startNext();
	}
}
