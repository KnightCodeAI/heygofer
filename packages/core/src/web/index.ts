export { htmlToText } from "./html-text.ts";
export {
	clip,
	decodeBody,
	parseExa,
	SEARCH_UNAVAILABLE_WITH_COMPUTER,
	SearchUnavailable,
	type WebAccess,
	webFetch,
	webSearch,
	webTools,
} from "./web-tools.ts";
export {
	BlockedAddress,
	type FetchPolicy,
	guardedFetch,
	guardedFetcher,
	isPublicHost,
	resolveOverHttps,
	neverConnected,
} from "./guarded-fetch.ts";
export { fenceSafe, fenceSource } from "./outside-fence.ts";
export { brief, ownWords, type Refused, refusedWith, withOwnWords } from "./own-words.ts";
