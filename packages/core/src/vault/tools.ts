import type { VaultItem } from "@heygofer/protocol";
import { defineTool } from "@knightcode/durable";
import { bool, obj, opt, str, union, lit } from "@knightcode/schema";
import { END_TURN } from "../actions/action-tools.ts";
import { type FetchPolicy, guardedFetch, neverConnected } from "../web/guarded-fetch.ts";
import { ASKED_OWNER } from "../threads/model-reply.ts";
import { classifyApiFailure, secretFailureNote } from "./secret-failure.ts";
import { brief, ownWords, withOwnWords } from "../web/own-words.ts";

const RESPONSE_MAX = 20_000;
export const SCRUBBED = "[secret removed]";

const utf8 = (text: string) => new TextEncoder().encode(text);
const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const base64url = (bytes: Uint8Array) => base64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

export function encodings(value: string): string[] {
	const bytes = utf8(value);
	const forms = new Set([
		value,
		base64(bytes),
		base64(bytes).replace(/=+$/, ""),
		base64url(bytes),
		encodeURIComponent(value),
		hex(bytes),
		JSON.stringify(value).slice(1, -1),
	]);
	return [...forms].filter((form) => form.length >= 4).sort((a, b) => b.length - a.length);
}

export function scrub(text: string, secrets: string[]): string {
	let out = text;
	for (const secret of secrets) for (const form of encodings(secret)) out = out.split(form).join(SCRUBBED);
	return out;
}

export interface VaultAccess {
	write?(request: {
		name: string;
		method: string;
		url: string;
		body?: string;
	}): Promise<{ ok: boolean; text: string; asked?: boolean; own?: boolean; after?: string }>;
	list(): Promise<VaultItem[]>;
	reveal(id: string): Promise<string>;
	forget(id: string): Promise<void>;
	put?(input: { kind: "login"; name: string; origin: string; value: string }): Promise<VaultItem>;
	allowSite?(item: VaultItem, origin: string): Promise<{ text: string; asked?: boolean }>;
	request(input: { name: string; origin: string; kind: VaultItem["kind"] | "code" }): Promise<void>;
	localOrigins?: string[];
	transport?: FetchPolicy["fetch"];
}

export const devVaultOrigins = (env: { BOTS_DEV_SEED?: string; BOTS_DEV_VAULT_ORIGINS?: string }) =>
	env.BOTS_DEV_SEED === "1" ? (env.BOTS_DEV_VAULT_ORIGINS ?? "").split(",").filter(Boolean) : [];

export function injection(item: VaultItem, value: string): { headers: Record<string, string>; secrets: string[] } {
	if (item.injection === "header" && item.header) return { headers: { [item.header]: value }, secrets: [value] };
	if (item.injection === "basic") {
		return {
			headers: { authorization: `Basic ${base64(utf8(value))}` },
			secrets: [value, ...value.split(":").filter((part) => part.length >= 4)],
		};
	}
	return { headers: { authorization: `Bearer ${value}` }, secrets: [value] };
}

export function generatePassword(): string {
	const sets = ["abcdefghijkmnopqrstuvwxyz", "ABCDEFGHJKLMNPQRSTUVWXYZ", "23456789", "!@#$%^&*-_"];
	const all = sets.join("");
	const pick = (alphabet: string) => {
		const limit = 256 - (256 % alphabet.length);
		for (;;) {
			const byte = crypto.getRandomValues(new Uint8Array(1))[0]!;
			if (byte < limit) return alphabet[byte % alphabet.length]!;
		}
	};
	const chars = [...sets.map(pick), ...Array.from({ length: 20 }, () => pick(all))];
	for (let i = chars.length - 1; i > 0; i--) {
		const j = crypto.getRandomValues(new Uint8Array(1))[0]! % (i + 1);
		[chars[i], chars[j]] = [chars[j]!, chars[i]!];
	}
	return chars.join("");
}

const text = (value: string, isError = false) => ({
	output: [{ type: "text" as const, text: value }],
	...(isError ? { isError } : {}),
});

export async function callWithSecret(
	item: VaultItem,
	value: string,
	request: { method: string; url: string; body?: string },
	localOrigins: readonly string[] = [],
	transport?: FetchPolicy["fetch"],
): Promise<{ ok: boolean; text: string; unknown?: true }> {
	const { headers, secrets } = injection(item, value);
	let sends = 0;
	let answered = false;
	try {
		const response = await guardedFetch(
			request.url,
			{
				method: request.method,
				headers: { ...headers, ...(request.body ? { "content-type": "application/json" } : {}) },
				...(request.body ? { body: request.body } : {}),
			},
			{
				allowPrivate: localOrigins.includes(new URL(request.url).origin) ? [new URL(request.url).host] : [],
				sameOrigin: true,
				fetch: async (url, init) => {
					sends++;
					const response = await (transport ?? fetch)(url, init);
					answered = true;
					return response;
				},
			},
		);
		const body = (await response.text()).slice(0, RESPONSE_MAX);
		const type = response.headers.get("content-type");
		return {
			ok: response.ok,
			...(sends > 1 || response.status >= 500 || response.status === 408 ? { unknown: true } : {}),
			text: scrub(`HTTP ${response.status}${type ? `\ncontent-type: ${type}` : ""}\n\n${body}`, secrets),
		};
	} catch (error) {
		return {
			ok: false,
			text: scrub(error instanceof Error ? error.message : String(error), secrets),
			...(answered || (sends > 0 && !neverConnected(error)) ? { unknown: true } : {}),
		};
	}
}

export function vaultTools(vault: VaultAccess) {
	const refused = new Set<string>();
	return [
		defineTool({
			name: "call_with_secret",
			description: "Call an HTTPS API with a vault credential (by name) added for you; you never see the value.",
			deferred: true,
			parameters: obj({
				name: str(),
				url: str(),
				method: opt(union([lit("GET"), lit("POST"), lit("PUT"), lit("PATCH"), lit("DELETE")])),
				body: opt(str()),
			}),
			execute: async (args) => {
				const item = (await vault.list()).find((candidate) => candidate.name === args.name && candidate.kind === "api");
				if (!item?.origin)
					return ownWords(`No API credential named "${brief(args.name)}". Ask the owner with request_secret.`);
				let url: URL;
				try {
					url = new URL(args.url);
				} catch {
					return ownWords("That is not a URL.");
				}
				const local = vault.localOrigins?.includes(url.origin) === true;
				if ((url.protocol !== "https:" && !local) || url.origin !== new URL(item.origin).origin)
					return ownWords(`${args.name} is for ${item.origin}; it is never sent anywhere else.`);
				const method = args.method ?? "GET";
				if (method !== "GET") {
					if (!vault.write)
						return ownWords("Writes with a credential need the owner's approval, which is not available here.");
					const result = await vault.write({
						name: item.name,
						method,
						url: url.href,
						...(args.body ? { body: args.body } : {}),
					});
					if (result.asked) return { ...ownWords(result.text, false), control: END_TURN };
					return result.own
						? ownWords(result.text)
						: withOwnWords(text(result.text, !result.ok), result.after ? { after: result.after } : {});
				}
				const result = await callWithSecret(
					item,
					await vault.reveal(item.id),
					{ method, url: url.href },
					vault.localOrigins,
					vault.transport,
				);
				if (result.ok) return text(result.text);
				const status = /^HTTP (\d{3})/.exec(result.text)?.[1];
				const verdict = classifyApiFailure({ ...(status ? { status: Number(status) } : {}), message: result.text });
				if (verdict === "invalid") refused.add(item.name);
				return withOwnWords(text(result.text, true), { after: secretFailureNote(verdict, item.name) });
			},
		}),
		defineTool({
			name: "list_secrets",
			description:
				"List the owner's vault items you can use: names, kinds, sites, ids and a login's field names. Never values.",
			deferred: true,
			parameters: obj({}),
			execute: async () => {
				const items = await vault.list();
				if (items.length === 0)
					return text(
						"The vault is empty. Ask the owner with request_secret, or make a login for a new account with create_login.",
					);
				return text(
					items
						.map(
							(item) =>
								`- ${item.name} (${item.kind}${item.origin ? `, ${item.origin}` : ""}) id ${item.id}${item.fields ? `, fields: ${item.fields.join(", ")}` : ""}`,
						)
						.join("\n"),
				);
			},
		}),
		...(vault.put
			? [
					defineTool({
						name: "create_login",
						description:
							"When you sign up for a new account on a site: makes a strong password you never see and saves it in the vault with the username. Fill it with browser_act (vaultItem + field).",
						deferred: true,
						parameters: obj({ name: str(), origin: str({ description: "https://site.example" }), username: str() }),
						execute: async (args) => {
							let origin: string;
							try {
								origin = new URL(args.origin).origin;
							} catch {
								return text("That is not a site address.", true);
							}
							if ((await vault.list()).some((item) => item.name === args.name))
								return text(`The vault already has an item named ${args.name}. Use it, or pick another name.`, true);
							try {
								const item = await vault.put!({
									kind: "login",
									name: args.name,
									origin,
									value: JSON.stringify({ username: args.username, password: generatePassword() }),
								});
								return text(
									`Saved "${item.name}" (id ${item.id}) for ${origin} with fields username and password. Fill both from the vault; you cannot read the password.`,
								);
							} catch (error) {
								return text(error instanceof Error ? error.message : String(error), true);
							}
						},
					}),
				]
			: []),
		...(vault.allowSite
			? [
					defineTool({
						name: "allow_login_site",
						description:
							"Ask the owner to let a saved login fill on another site too, when its site signs in through that one (single sign-on, as a shop signing in on its parent company's page). They decide on a card; until they allow it, the login fills only on its own site.",
						deferred: true,
						parameters: obj({
							login: str({ description: "the login's name or vault item id" }),
							site: str({ description: "https://accounts.example" }),
						}),
						execute: async (args) => {
							const item = (await vault.list()).find(
								(candidate) =>
									candidate.kind === "login" && (candidate.id === args.login || candidate.name === args.login),
							);
							if (!item?.origin) return ownWords(`No saved login named "${brief(args.login)}".`);
							let origin: string;
							try {
								origin = new URL(args.site).origin;
							} catch {
								return ownWords("That is not a site address.");
							}
							if (!origin.startsWith("https://") && !vault.localOrigins?.includes(origin))
								return ownWords("A login only fills over https.");
							if (origin === new URL(item.origin).origin || item.alsoOrigins?.includes(origin))
								return ownWords(`${item.name} already fills on ${origin}.`, false);
							const result = await vault.allowSite!(item, origin);
							return { ...ownWords(result.text, false), ...(result.asked ? { control: END_TURN } : {}) };
						},
					}),
				]
			: []),
		defineTool({
			name: "request_secret",
			description:
				"Ask the owner for a credential for an origin in a protected card: an API key, a variable, a login (a sign-in form, where they may also pick a saved login or sign in on your screen themselves), or a one-time code a site sent them (it goes straight into the page with browser_act; you never see it).",
			deferred: true,
			parameters: obj({ name: str(), origin: str(), kind: union([lit("api"), lit("login"), lit("env"), lit("code")]) }),
			execute: async (args) => {
				await vault.request(args);
				return { ...ownWords(`The owner is asked in a protected card. ${ASKED_OWNER}`, false), control: END_TURN };
			},
		}),
		defineTool({
			name: "forget_secret",
			description:
				"Remove a vault credential by name: only when the owner asked you to (ownerAsked), or when a service said the credential itself is wrong. A rate limit, an outage or an unclear failure never is a reason.",
			deferred: true,
			parameters: obj({ name: str(), ownerAsked: opt(bool()) }),
			execute: async (args) => {
				const item = (await vault.list()).find((candidate) => candidate.name === args.name);
				if (!item) return text(`No credential named ${args.name}.`, true);
				if (!args.ownerAsked && !refused.has(item.name))
					return text(
						`Kept ${args.name}: nothing in this task showed it is wrong. Remove a credential only when the owner asks or a service says it is wrong; a failure that may be temporary keeps it.`,
						true,
					);
				await vault.forget(item.id);
				return text(`Removed ${args.name}.`);
			},
		}),
	];
}
