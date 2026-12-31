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
	const declared = new Set(fieldsOf(Clean(response, structuredClone(answer))));
	const extra = [...new Set(fieldsOf(answer))].filter((field) => !declared.has(field));
	return extra.length ? `${name}: not in its schema: ${extra.join(", ")}` : undefined;
}

function fieldsOf(value: unknown, at = ""): string[] {
	if (Array.isArray(value)) return value.flatMap((item) => fieldsOf(item, `${at}[]`));
	if (typeof value !== "object" || value === null) return [];
	return Object.entries(value).flatMap(([key, item]) => [`${at}.${key}`, ...fieldsOf(item, `${at}.${key}`)]);
}
