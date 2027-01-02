import { Clean } from "typebox/value";
import { matchRoute } from "../api.ts";
import { parse } from "../validate.ts";

export function wrongAnswer(method: string, pathname: string, answer: unknown): string | undefined {
	const match = matchRoute(method, pathname);
	if (!match) return undefined;
	const { name, response } = match.route;
	try {
		parse(response, answer);
	} catch (error) {
		return `${name}: ${error instanceof Error ? error.message : String(error)}`;
	}
	const extra = new Set(undeclared(answer, Clean(response, structuredClone(answer))));
	return extra.size ? `${name}: not in its schema: ${[...extra].join(", ")}` : undefined;
}

function undeclared(value: unknown, cleaned: unknown, at = ""): string[] {
	if (typeof value !== "object" || value === null) return [];
	const kept = Object(cleaned) as Record<string, unknown>;
	return Object.entries(value).flatMap(([key, item]) => {
		const path = Array.isArray(value) ? `${at}[]` : `${at}.${key}`;
		return [...(Object.hasOwn(kept, key) ? [] : [path]), ...undeclared(item, kept[key], path)];
	});
}
