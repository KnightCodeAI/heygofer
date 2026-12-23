import { createHash } from "node:crypto";
import type { CatalogCategory, CatalogEntry } from "@heygofer/protocol";
import { DEFAULT_PERMISSIONS } from "@heygofer/core/connectors";
import type {
	IntegrationKeyField,
	IntegrationProvider,
	IntegrationTool,
	IntegrationTriggerInstance,
	IntegrationTriggerType,
} from "@heygofer/ports";
import { answerWithin } from "../../answer-within.ts";

export const COMPOSIO_NOTICE =
	"Connected through Composio, which holds this app's sign-in and passes the bot's requests on.";

export interface ComposioOptions {
	apiKey: string;
	baseUrl?: string;
	fetch?: typeof fetch;
	uploadFetch?: (url: URL, init: RequestInit) => Promise<Response>;
	wait?: (ms: number) => Promise<void>;
}

const ANSWER_WAIT_S = 30;
const BUSY = new Set([429, 503]);
const BUSY_WAIT_MAX_MS = 5_000;

function busyWait(response?: Response): number {
	const seconds = Number(response?.headers.get("retry-after"));
	return Number.isFinite(seconds) && seconds > 0
		? Math.min(seconds * 1_000, BUSY_WAIT_MAX_MS)
		: 1_000 + Math.floor(Math.random() * 1_000);
}

type Executed = { data: unknown; successful: boolean; error?: string | null; logId?: string };

const RATE_LIMITED = /rate.?limit.?exceeded|ratelimited|RESOURCE_EXHAUSTED|ThrottleExceeded|too many requests/i;
const QUOTA_SPENT = /\b(?:per day|daily|monthly|per month)\b/i;

const said = (value: unknown) => (typeof value === "string" ? value : value == null ? "" : JSON.stringify(value));

function appBusy(body: Executed): number | undefined {
	if (body.successful) return undefined;
	const data = (body.data && typeof body.data === "object" ? body.data : {}) as Record<string, unknown>;
	const inner = (data.error && typeof data.error === "object" ? data.error : {}) as Record<string, unknown>;
	const texts = [body.error, data.error, data.message, data.http_error].map((value) => said(value).trim());
	if (texts.some((text) => QUOTA_SPENT.test(text))) return undefined;
	const status = [data.status_code, data.status, data.code, inner.code, inner.status]
		.map(Number)
		.find((value) => value >= 400 && value < 600);
	if (status !== undefined && BUSY.has(status)) return status;
	if (status !== undefined && status !== 403) return undefined;
	if (texts.some((text) => RATE_LIMITED.test(text))) return 429;
	const line = texts.map((text) => /^(?:error:?\s*|HTTP\s*|status\s+)?(429|503)\b/i.exec(text)).find(Boolean);
	return line ? Number(line[1]) : undefined;
}

type Toolkit = {
	slug: string;
	name: string;
	auth_schemes?: string[];
	composio_managed_auth_schemes?: string[];
	meta?: { logo?: string; description?: string; categories?: { name: string }[] };
};

export const toolkitAuth = (
	toolkit: Pick<Toolkit, "auth_schemes" | "composio_managed_auth_schemes">,
): "oauth" | "api_key" | undefined =>
	toolkit.composio_managed_auth_schemes?.length
		? "oauth"
		: toolkit.auth_schemes?.includes("API_KEY")
			? "api_key"
			: undefined;

export type ComposioTool = IntegrationTool;
export type ComposioTriggerType = IntegrationTriggerType;
export type ComposioTriggerInstance = IntegrationTriggerInstance;

const CATEGORY: Record<string, CatalogCategory> = {
	"developer tools": "developer",
	productivity: "productivity",
	crm: "crm-sales",
	sales: "crm-sales",
	marketing: "marketing-social",
	"social media": "marketing-social",
	support: "support",
	"human resources": "hr",
	hr: "hr",
	finance: "finance",
	accounting: "finance",
	analytics: "data",
	data: "data",
	seo: "seo",
};

export class ComposioClient implements IntegrationProvider {
	readonly #options: ComposioOptions;

	constructor(options: ComposioOptions) {
		this.#options = options;
	}

	#wait(ms: number): Promise<void> {
		return this.#options.wait ? this.#options.wait(ms) : new Promise((resolve) => setTimeout(resolve, ms));
	}

	async #call<T>(path: string, init: RequestInit = {}, again = (init.method ?? "GET") === "GET"): Promise<T> {
		const send = () =>
			(this.#options.fetch ?? fetch)(`${this.#options.baseUrl ?? "https://backend.composio.dev/api/v3"}${path}`, {
				...init,
				headers: { "x-api-key": this.#options.apiKey, "content-type": "application/json", ...init.headers },
			});
		let response = await send();
		if (again && BUSY.has(response.status)) {
			await response.body?.cancel();
			await this.#wait(busyWait(response));
			response = await send();
		}
		if (!response.ok) await response.body?.cancel();
		if (BUSY.has(response.status))
			throw new Error(
				again
					? `Composio, the service that connects apps, is busy (it answered ${response.status}); this was tried twice. Try again in a minute.`
					: `Composio, the service that connects apps, is busy (it answered ${response.status}), so this may not have gone through. Check before trying it again.`,
			);
		if (!response.ok) throw new Error(`Composio answered ${response.status}`);
		return (await response.json()) as T;
	}

	#delete(path: string): Promise<Response> {
		return answerWithin("Composio", ANSWER_WAIT_S, (signal) =>
			(this.#options.fetch ?? fetch)(`${this.#options.baseUrl ?? "https://backend.composio.dev/api/v3"}${path}`, {
				method: "DELETE",
				headers: { "x-api-key": this.#options.apiKey },
				signal,
			}),
		);
	}

	async deleteConnection(id: string): Promise<boolean> {
		const response = await this.#delete(`/connected_accounts/${encodeURIComponent(id)}`);
		return response.ok || response.status === 404;
	}

	async catalog(): Promise<CatalogEntry[]> {
		const entries: CatalogEntry[] = [];
		let cursor: string | undefined;
		for (let page = 0; page < 20; page++) {
			const body = await this.#call<{ items: Toolkit[]; next_cursor?: string | null }>(
				`/toolkits?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
			);
			for (const toolkit of body.items) {
				const auth = toolkitAuth(toolkit);
				if (!auth) continue;
				const category =
					toolkit.meta?.categories?.map((c) => CATEGORY[c.name.toLowerCase()]).find(Boolean) ?? "productivity";
				entries.push({
					id: toolkit.slug,
					name: toolkit.name,
					maker: toolkit.name,
					category,
					icon: toolkit.meta?.logo ?? "",
					description: toolkit.meta?.description ?? "",
					auth,
					skills: [],
					permissions: DEFAULT_PERMISSIONS,
					notice: COMPOSIO_NOTICE,
				});
			}
			cursor = body.next_cursor ?? undefined;
			if (!cursor) break;
		}
		return entries;
	}

	async connect(
		toolkit: string,
		userId: string,
		callbackUrl: string,
	): Promise<{ connectionId: string; redirectUrl: string }> {
		const configs = await this.#call<{
			items: { id: string; status: string; is_composio_managed: boolean; toolkit?: { slug: string } }[];
		}>(`/auth_configs?toolkit_slug=${encodeURIComponent(toolkit)}`);
		let authConfigId = configs.items.find(
			(config) => config.toolkit?.slug === toolkit && config.status === "ENABLED" && config.is_composio_managed,
		)?.id;
		if (!authConfigId) {
			const created = await this.#call<{ auth_config: { id: string } }>("/auth_configs", {
				method: "POST",
				body: JSON.stringify({ toolkit: { slug: toolkit }, auth_config: { type: "use_composio_managed_auth" } }),
			});
			authConfigId = created.auth_config.id;
		}
		const body = await this.#call<{ connected_account_id: string; redirect_url: string }>("/connected_accounts/link", {
			method: "POST",
			body: JSON.stringify({ auth_config_id: authConfigId, user_id: userId, callback_url: callbackUrl }),
		});
		return { connectionId: body.connected_account_id, redirectUrl: body.redirect_url };
	}

	async #keyFields(toolkit: string): Promise<{ name: string; fields: IntegrationKeyField[] }> {
		const detail = await this.#call<{
			name: string;
			auth_config_details?: {
				mode: string;
				fields?: {
					connected_account_initiation?: {
						required?: { name: string; displayName?: string; isSecret?: boolean; is_secret?: boolean }[];
					};
				};
			}[];
		}>(`/toolkits/${encodeURIComponent(toolkit)}`);
		const required =
			detail.auth_config_details?.find((mode) => mode.mode === "API_KEY")?.fields?.connected_account_initiation
				?.required ?? [];
		return {
			name: detail.name,
			fields: required.map((field) => ({
				name: field.name,
				label: field.displayName ?? field.name,
				secret: (field.isSecret ?? field.is_secret) !== false,
			})),
		};
	}

	async keyFields(toolkit: string): Promise<IntegrationKeyField[]> {
		return (await this.#keyFields(toolkit)).fields;
	}

	async connectWithKey(
		toolkit: string,
		userId: string,
		key: string | Record<string, string>,
	): Promise<{ connectionId: string }> {
		const { name, fields } = await this.#keyFields(toolkit);
		if (!fields.length) throw new Error(`${name} cannot be connected with an API key.`);
		const given: Record<string, string> =
			typeof key !== "string" ? key : fields.length === 1 ? { [fields[0]!.name]: key } : {};
		const missing = fields.filter((field) => !given[field.name]?.trim());
		if (missing.length) throw new Error(`${name} needs ${missing.map((field) => field.label).join(", ")} to connect.`);
		const val = Object.fromEntries(fields.map((field) => [field.name, given[field.name]!.trim()]));
		const configs = await this.#call<{
			items: {
				id: string;
				status: string;
				is_composio_managed: boolean;
				auth_scheme?: string;
				toolkit?: { slug: string };
			}[];
		}>(`/auth_configs?toolkit_slug=${encodeURIComponent(toolkit)}`);
		let authConfigId = configs.items.find(
			(config) =>
				config.toolkit?.slug === toolkit &&
				config.status === "ENABLED" &&
				!config.is_composio_managed &&
				config.auth_scheme === "API_KEY",
		)?.id;
		if (!authConfigId) {
			const created = await this.#call<{ auth_config: { id: string } }>("/auth_configs", {
				method: "POST",
				body: JSON.stringify({
					toolkit: { slug: toolkit },
					auth_config: { type: "use_custom_auth", authScheme: "API_KEY", credentials: {} },
				}),
			});
			authConfigId = created.auth_config.id;
		}
		const body = await this.#call<{ id: string }>("/connected_accounts", {
			method: "POST",
			body: JSON.stringify({
				auth_config: { id: authConfigId },
				connection: { user_id: userId, state: { authScheme: "API_KEY", val } },
			}),
		});
		return { connectionId: body.id };
	}

	async connectionStatus(id: string): Promise<string> {
		const body = await this.#call<{ status: string }>(`/connected_accounts/${encodeURIComponent(id)}`);
		return body.status;
	}

	async tools(toolkit: string): Promise<ComposioTool[]> {
		const tools: ComposioTool[] = [];
		let cursor: string | undefined;
		for (let page = 0; page < 20; page++) {
			const body = await this.#call<{ items: ComposioTool[]; next_cursor?: string | null }>(
				`/tools?toolkit_slug=${encodeURIComponent(toolkit)}&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
			);
			tools.push(...body.items);
			cursor = body.next_cursor ?? undefined;
			if (!cursor) break;
		}
		return tools;
	}

	async #all<T>(path: string, again = true, init: RequestInit = {}): Promise<T[]> {
		const items: T[] = [];
		let cursor: string | undefined;
		for (let page = 0; page < 20; page++) {
			const body = await this.#call<{ items: T[]; next_cursor?: string | null }>(
				`${path}&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
				init,
				again,
			);
			items.push(...body.items);
			cursor = body.next_cursor ?? undefined;
			if (!cursor) break;
		}
		return items;
	}

	async triggerTypes(toolkit: string): Promise<ComposioTriggerType[]> {
		const items = await this.#all<{
			slug: string;
			name: string;
			description?: string;
			toolkit?: { slug?: string };
			config?: { required?: string[] };
		}>(`/triggers_types?toolkit_slugs=${encodeURIComponent(toolkit)}`);
		const prefix = `${toolkit.toUpperCase()}_`;
		return items
			.filter((item) =>
				item.toolkit?.slug ? item.toolkit.slug.toLowerCase() === toolkit.toLowerCase() : item.slug.startsWith(prefix),
			)
			.map((item) => ({
				slug: item.slug,
				name: item.name,
				description: item.description ?? "",
				requiresConfig: (item.config?.required?.length ?? 0) > 0,
			}));
	}

	async triggerInstances(userId: string): Promise<ComposioTriggerInstance[]> {
		const items = await answerWithin("Composio", ANSWER_WAIT_S, (signal) =>
			this.#all<{
				id: string;
				trigger_name: string;
				connected_account_id: string;
				user_id?: string;
				disabled_at?: string | null;
			}>(`/trigger_instances/active?user_ids=${encodeURIComponent(userId)}`, false, { signal }),
		);
		return items
			.filter((item) => item.user_id === userId)
			.map((item) => ({
				id: item.id,
				slug: item.trigger_name,
				connectedAccountId: item.connected_account_id,
				disabled: !!item.disabled_at,
			}));
	}

	async upsertTrigger(slug: string, input: { connectedAccountId: string; userId: string }): Promise<string> {
		const body = await this.#call<{ trigger_id: string }>(`/trigger_instances/${encodeURIComponent(slug)}/upsert`, {
			method: "POST",
			body: JSON.stringify({
				connected_account_id: input.connectedAccountId,
				user_id: input.userId,
				trigger_config: {},
			}),
		});
		return body.trigger_id;
	}

	async deleteTrigger(id: string): Promise<boolean> {
		const response = await this.#delete(`/trigger_instances/manage/${encodeURIComponent(id)}`);
		return response.ok || response.status === 404 || response.status === 410;
	}

	async tool(slug: string): Promise<ComposioTool> {
		return this.#call<ComposioTool>(`/tools/${encodeURIComponent(slug)}`);
	}

	async execute(
		tool: string,
		input: { connectionId: string; userId: string; args: Record<string, unknown>; version?: string; read?: boolean },
	): Promise<unknown> {
		const run = () =>
			this.#call<Executed>(
				`/tools/execute/${encodeURIComponent(tool)}`,
				{
					method: "POST",
					body: JSON.stringify({
						connected_account_id: input.connectionId,
						user_id: input.userId,
						arguments: input.args,
						...(input.version ? { version: input.version } : {}),
					}),
				},
				input.read === true,
			);
		let body = await run();
		if (input.read && appBusy(body)) {
			await this.#wait(busyWait());
			body = await run();
			const status = appBusy(body);
			if (status)
				throw new Error(
					`${tool}: the app is busy (it answered ${status}); this was tried twice. ${composioFailure(tool, body)}`,
				);
		}
		if (!body.successful) throw new Error(composioFailure(tool, body));
		return body.data;
	}

	/**
	 * Stages a file for a tool's file parameter as Composio's SDK does: a presigned upload for the file's MD5, the bytes
	 * put there, and `{ name, mimetype, s3key }` for the tool. Files API is on v3.1.
	 */
	async upload(input: {
		toolkit: string;
		tool: string;
		name: string;
		mimeType: string;
		bytes: Uint8Array;
	}): Promise<Record<string, unknown>> {
		const base = this.#options.baseUrl ?? "https://backend.composio.dev/api/v3";
		const response = await (this.#options.fetch ?? fetch)(`${base.replace(/\/v3$/, "/v3.1")}/files/upload/request`, {
			method: "POST",
			headers: { "x-api-key": this.#options.apiKey, "content-type": "application/json" },
			body: JSON.stringify({
				filename: input.name,
				mimetype: input.mimeType,
				md5: createHash("md5").update(input.bytes).digest("hex"),
				tool_slug: input.tool,
				toolkit_slug: input.toolkit,
			}),
		});
		if (!response.ok) throw new Error(`Composio answered ${response.status} to the file upload`);
		const staged = (await response.json()) as { key?: string; new_presigned_url?: string };
		if (!staged.key || !staged.new_presigned_url) throw new Error("Composio gave no place to upload the file");
		const target = new URL(staged.new_presigned_url);
		if (target.protocol !== "https:" && target.protocol !== new URL(base).protocol)
			throw new Error("Composio gave an upload address that is not HTTPS");
		const put = await (this.#options.uploadFetch ?? this.#options.fetch ?? fetch)(target, {
			method: "PUT",
			headers: { "content-type": input.mimeType },
			body: input.bytes as Uint8Array<ArrayBuffer>,
		});
		if (!put.ok) throw new Error(`The file upload answered ${put.status}`);
		return { name: input.name, mimetype: input.mimeType, s3key: staged.key };
	}
}

export function composioFailure(tool: string, body: { data?: unknown; error?: string | null; logId?: string }): string {
	const data = body.data && typeof body.data === "object" ? (body.data as Record<string, unknown>) : {};
	const detail = [...new Set([body.error, data.error, data.message].map(said).filter(Boolean))].join("; ");
	const scopes = ["needed", "provided"].flatMap((field) => {
		const value = said(data[field]);
		return value ? [`${field}: ${value.slice(0, 500)}`] : [];
	});
	const text = [...scopes, detail || "the Composio call failed"].join("; ").slice(0, 2000);
	const missingScope =
		/\b(?:missing_scope|insufficient_scope|ACCESS_TOKEN_SCOPE_INSUFFICIENT)\b|insufficient (?:authentication )?scopes/i.test(
			detail,
		);
	if (!missingScope) return `${tool} failed: ${text}`;
	return `${tool} failed: the app is connected without a permission this action needs (${text}). Trying again will not help. Tell the owner: connecting the app again in Connect apps and granting that permission fixes it; if its sign-in does not ask for it, the app's sign-in settings must add it first.`;
}
