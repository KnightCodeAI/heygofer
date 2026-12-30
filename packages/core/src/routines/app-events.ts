import type { Trigger } from "@heygofer/protocol";
import type { Sql } from "@heygofer/ports";
import { hmacHex, sameSignature } from "../auth/util.ts";
import type { TriggerMatch } from "./triggers.ts";

/** Composio's V3 payload, the version our subscription is created with. It names no toolkit: the connected account does. */
type ComposioV3 = {
	type?: string;
	metadata?: Record<string, unknown> & { trigger_slug?: string; connected_account_id?: string };
	data?: unknown;
};

export type AppDelivery =
	| { kind: "event"; connectedAccount: string; slug: string; data: unknown }
	| { kind: "expired"; connectedAccount: string }
	| { kind: "disabled"; connectedAccount: string; slug?: string }
	| { kind: "none" };

export async function appDelivery(
	input: { id: string; timestamp: string; signature: string; raw: string },
	secret: string | undefined,
	now = Date.now(),
): Promise<AppDelivery | undefined> {
	if (!secret || !input.id || !/^\d+$/.test(input.timestamp) || Math.abs(now / 1000 - Number(input.timestamp)) > 300)
		return undefined;
	const hex = await hmacHex(secret, `${input.id}.${input.timestamp}.${input.raw}`);
	const expected = btoa(String.fromCharCode(...(hex.match(/../g) ?? []).map((pair) => Number.parseInt(pair, 16))));
	if (!input.signature.split(" ").some((part) => sameSignature(part.replace(/^v1,/, ""), expected))) return undefined;
	const body = JSON.parse(input.raw) as ComposioV3;
	const text = (...values: unknown[]) =>
		values.find((value): value is string => typeof value === "string" && value.length > 0);
	const metadata = body.metadata ?? {};
	const data = (body.data ?? {}) as Record<string, unknown>;
	if (body.type === "composio.trigger.message") {
		const account = metadata.connected_account_id;
		const slug = metadata.trigger_slug?.toUpperCase();
		if (!account || !slug) {
			console.warn("app webhook: a trigger message that is not the V3 shape was dropped");
			return { kind: "none" };
		}
		return { kind: "event", connectedAccount: account, slug, data: body.data };
	}
	// Composio documents no payload for its notices, so the ids are read from wherever a V3 body may carry them.
	if (body.type === "composio.connected_account.expired") {
		const account = text(metadata.connected_account_id, data.connected_account_id, data.id);
		return account ? { kind: "expired", connectedAccount: account } : { kind: "none" };
	}
	if (body.type === "composio.trigger.disabled") {
		const account = text(metadata.connected_account_id, data.connected_account_id);
		const slug = text(metadata.trigger_slug, data.trigger_slug, data.trigger_name)?.toUpperCase();
		return account ? { kind: "disabled", connectedAccount: account, ...(slug ? { slug } : {}) } : { kind: "none" };
	}
	return { kind: "none" };
}

export async function connectionOwner(
	sql: Sql,
	connectedAccount: string,
): Promise<{ accountId: string; appId: string } | undefined> {
	const { rows } = await sql.query<{ account_id: string; app_id: string }>(
		"SELECT account_id, app_id FROM integration_accounts i WHERE connected_account_id = $1 AND approved AND NOT EXISTS (SELECT 1 FROM deleted_accounts d WHERE d.account_id = i.account_id)",
		[connectedAccount],
	);
	return rows[0] && { accountId: rows[0].account_id, appId: rows[0].app_id };
}

const ENCODED = /^[A-Za-z0-9+/_=-]{120,}$/;
const HTML = /<(?:html|body|table|div|p|br|td|span)\b[^>]*>/i;

function htmlText(html: string): string {
	return html
		.replace(/<(style|script|head)\b[\s\S]*?<\/\1>/gi, " ")
		.replace(/<br\s*\/?>|<\/(?:p|div|tr|li|h\d)>/gi, "\n")
		.replace(/<[^>]+>/g, " ")
		.replace(/&nbsp;/g, " ")
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/[ \t]+/g, " ")
		.replace(/\s*\n\s*/g, "\n")
		.trim();
}

export function readableEvent(data: unknown): string {
	const lines: string[] = [];
	const add = (key: string, value: unknown, depth: number) => {
		if (value === null || value === undefined || value === "") return;
		if (typeof value === "string") {
			const text = HTML.test(value) ? htmlText(value) : value;
			if (!ENCODED.test(text) && text) lines.push(`${key}: ${text.length > 4000 ? `${text.slice(0, 4000)}…` : text}`);
		} else if (typeof value === "number" || typeof value === "boolean") lines.push(`${key}: ${value}`);
		else if (Array.isArray(value)) {
			if (value.length > 0 && value.every((item) => typeof item !== "object"))
				lines.push(`${key}: ${value.slice(0, 20).join(", ")}`);
		} else if (typeof value === "object" && depth < 1)
			for (const [child, inner] of Object.entries(value)) add(`${key}.${child}`, inner, depth + 1);
	};
	if (data && typeof data === "object" && !Array.isArray(data))
		for (const [key, value] of Object.entries(data)) add(key, value, 0);
	return lines.join("\n");
}

export const appEventMatches: TriggerMatch<"composio"> = (trigger: Extract<Trigger, { kind: "composio" }>, event) =>
	trigger.event.toUpperCase() === event.fields.event;
