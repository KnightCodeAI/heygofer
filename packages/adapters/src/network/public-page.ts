import { isIP } from "node:net";
import { isPublicHost } from "@heygofer/core/web";
import { publicOnlyFetch } from "./public-fetch.ts";

const WATCH_MAX_BYTES = 2 * 1024 * 1024;
const WATCH_TIMEOUT_MS = 15_000;
const WATCH_MAX_REDIRECTS = 5;

export async function readPublicPage(url: string): Promise<string> {
	const fetchPublic = publicOnlyFetch();
	const signal = AbortSignal.timeout(WATCH_TIMEOUT_MS);
	let target = new URL(url);
	let response: Response;
	for (let hops = 0; ; hops++) {
		if (target.protocol !== "https:" && target.protocol !== "http:")
			throw new Error("only web addresses can be watched");
		const host = target.hostname.replace(/^\[|\]$/g, "");
		if (isIP(host) && !isPublicHost(host))
			throw new Error(`${host} is a private address; only public pages can be watched`);
		response = await fetchPublic(target, {
			redirect: "manual",
			signal,
			headers: {
				"user-agent": "HeyGofer-Watch/1.0",
				accept: "text/html,application/xhtml+xml,application/xml,*/*",
			},
		});
		const location = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
		if (!location) break;
		await response.body?.cancel();
		if (hops >= WATCH_MAX_REDIRECTS) throw new Error("the site redirected too many times");
		target = new URL(location, target);
	}
	if (!response.ok) throw new Error(`the site answered ${response.status}`);
	const reader = response.body?.getReader();
	if (!reader) return "";
	const chunks: Uint8Array[] = [];
	let size = 0;
	while (size < WATCH_MAX_BYTES) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks.push(value);
		size += value.byteLength;
	}
	await reader.cancel().catch(() => undefined);
	return new TextDecoder().decode(Buffer.concat(chunks).subarray(0, WATCH_MAX_BYTES));
}
