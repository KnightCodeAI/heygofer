import { viewParam } from "./routes.ts";

let shared: string | undefined;

export function sharedText(params: URLSearchParams): string | undefined {
	const [title, text, url] = ["title", "text", "url"].map((name) => (params.get(name) ?? "").trim());
	const parts = [title, text, url && !text!.includes(url) ? url : ""].filter(Boolean);
	return parts.length > 0 ? parts.join("\n").slice(0, 8_000) : undefined;
}

export function takeShareFromLocation(): string | undefined {
	if (typeof location === "undefined" || location.pathname !== "/share") return undefined;
	shared = sharedText(
		new URLSearchParams(
			["title", "text", "url"].flatMap((name) => {
				const value = viewParam(name);
				return value === null ? [] : [[name, value]];
			}),
		),
	);
	history.replaceState(null, "", "/");
	return shared;
}

export function clearShare(): void {
	shared = undefined;
}
