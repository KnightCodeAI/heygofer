import { createServer, type IncomingMessage } from "node:http";

export async function allowApp(client: { get(path: string): Promise<Response> }, authorizeUrl: string): Promise<Response> {
	const back = (await fetch(`${authorizeUrl}&allow=1`, { redirect: "manual" })).headers.get("location")!;
	return client.get(new URL(back).pathname);
}

export const COMPOSIO_TEST_KEY = "composio-test-key";

const TOOLKITS = [
	{ slug: "gmail", name: "Gmail", auth_schemes: ["OAUTH2"], composio_managed_auth_schemes: ["OAUTH2"], meta: { logo: "https://logos.example/gmail.png", description: "Email from Google.", categories: [{ name: "Productivity" }] } },
	{ slug: "workday", name: "Workday", auth_schemes: ["OAUTH2", "API_KEY"], composio_managed_auth_schemes: ["OAUTH2"], meta: { logo: "https://logos.example/workday.png", description: "HR and payroll.", categories: [{ name: "Human Resources" }] } },
	{ slug: "xero", name: "Xero", auth_schemes: ["OAUTH2"], composio_managed_auth_schemes: ["OAUTH2"], meta: { logo: "https://logos.example/xero.png", description: "Accounting.", categories: [{ name: "Accounting" }] } },
	{ slug: "github_mcp", name: "GitHub MCP", auth_schemes: ["API_KEY"], composio_managed_auth_schemes: [], meta: { description: "GitHub over MCP.", categories: [{ name: "Developer Tools" }] } },
	{ slug: "deskly", name: "Deskly", auth_schemes: ["API_KEY"], composio_managed_auth_schemes: [], meta: { description: "A help desk.", categories: [{ name: "Support" }] } },
	{ slug: "ownclient", name: "Own Client", auth_schemes: ["OAUTH2"], composio_managed_auth_schemes: [], meta: { description: "Needs its own OAuth app." } },
];

const KEY_FIELDS: Record<string, { name: string; displayName: string; isSecret: boolean }[]> = {
	github_mcp: [{ name: "generic_api_key", displayName: "GitHub Personal Access Token", isSecret: true }],
	deskly: [
		{ name: "subdomain", displayName: "Subdomain", isSecret: false },
		{ name: "generic_api_key", displayName: "API Key", isSecret: true },
	],
};

const TOOLS = [
	{ slug: "WORKDAY_LIST_WORKERS", name: "List Workers", description: "List the connected Workday account's workers.", toolkit: { slug: "workday" }, input_parameters: { type: "object", properties: { limit: { type: "integer" } } }, tags: ["readOnlyHint"], version: "test-version" },
	{ slug: "GMAIL_GET_PROFILE", name: "Get Profile", description: "Read the connected Gmail user's profile.", toolkit: { slug: "gmail" }, input_parameters: { type: "object", properties: { user_id: { type: "string" } } }, tags: ["readOnlyHint"], version: "test-version" },
	{ slug: "GMAIL_FETCH_MESSAGE_BY_THREAD_ID", name: "Fetch Thread", description: "Read one conversation's messages.", toolkit: { slug: "gmail" }, input_parameters: { type: "object", properties: { thread_id: { type: "string" } } }, tags: ["readOnlyHint"], version: "test-version" },
	{ slug: "GMAIL_FETCH_EMAILS", name: "Fetch Emails", description: "List emails in the mailbox.", toolkit: { slug: "gmail" }, input_parameters: { type: "object", properties: { query: { type: "string" }, max_results: { type: "integer" } } }, tags: ["readOnlyHint"], version: "test-version" },
	{ slug: "GMAIL_SEND_EMAIL", name: "Send Email", description: "Send an email through Gmail.", toolkit: { slug: "gmail" }, input_parameters: { type: "object", properties: { to: { type: "string" } } }, tags: [], version: "test-version" },
];

const TRIGGER_TYPES: { slug: string; name: string; description: string; toolkit: { slug: string; name: string }; config: { required?: string[]; properties?: unknown } }[] = [
	{ slug: "GMAIL_NEW_GMAIL_MESSAGE", name: "New Gmail Message", description: "A new message arrives in the mailbox.", toolkit: { slug: "gmail", name: "gmail" }, config: { properties: { labelIds: { type: "string", default: "INBOX" } } } },
	{ slug: "GMAIL_EMAIL_SENT_TRIGGER", name: "Email Sent", description: "The user sends a message.", toolkit: { slug: "gmail", name: "gmail" }, config: {} },
	{ slug: "GMAIL_LABEL_CHANGED", name: "Label Changed", description: "A chosen label changes.", toolkit: { slug: "gmail", name: "gmail" }, config: { required: ["label"] } },
	{ slug: "SLACK_RECEIVE_MESSAGE", name: "New Message", description: "A message is posted.", toolkit: { slug: "slack", name: "slack" }, config: {} },
];

const read =(request: IncomingMessage) =>
	new Promise<string>((resolve) => {
		let body = "";
		request.on("data", (chunk) => (body += chunk));
		request.on("end", () => resolve(body));
	});

export async function startComposio(): Promise<{ url: string; close(): Promise<void> }> {
	let connections = 0;
	const deleted = new Set<string>();
	const active = new Set<string>();
	const expired = new Set<string>();
	const owners = new Map<string, string>();
	const keys = new Map<string, Record<string, string>>();
	let failDeletes = 0;
	let failExecutes = { count: 0, retryAfter: 1 };
	const instances = new Map<string, { trigger_name: string; connected_account_id: string; user_id: string }>();
	let triggers = 0;
	const failTriggers = new Map<string, number>();
	const failing = (user: string | undefined) => {
		const left = failTriggers.get(user ?? "") ?? 0;
		if (left > 0) failTriggers.set(user!, left - 1);
		return left > 0;
	};
	const executed: { tool: string; connected_account_id: string; arguments: Record<string, unknown> }[] = [];
	let receivedLabels = ["INBOX", "UNREAD"];
	const origin = () => `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	const server = createServer(async (request, response) => {
		const json = (status: number, body: unknown) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
		const url = new URL(request.url ?? "/", "http://composio");
		const page = /^\/connect\/(ca_\d+)$/.exec(url.pathname);
		if (request.method === "GET" && page) {
			const next = url.searchParams.get("next") ?? "/";
			if (url.searchParams.get("allow") === "1") {
				active.add(page[1]!);
				return response.writeHead(302, { location: next }).end();
			}
			const allow = `${origin()}/connect/${page[1]}?allow=1&next=${encodeURIComponent(next)}`;
			const safe = allow.replace(/[&"<>]/g, (c) => `&#${c.charCodeAt(0)};`);
			return response.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><title>Connect</title><a href="${safe}">Allow</a>`);
		}
		if (request.headers["x-api-key"] !== COMPOSIO_TEST_KEY) return json(401, { error: "bad key" });
		if (request.method === "GET" && url.pathname === "/api/v3/__executed") return json(200, { executed });
		if (request.method === "POST" && url.pathname === "/api/v3.1/files/upload/request") {
			const { md5 } = JSON.parse(await read(request)) as { md5: string };
			return json(200, { key: `uploads/${md5}`, new_presigned_url: `${origin()}/uploads/${md5}` });
		}
		if (request.method === "POST" && url.pathname === "/api/v3/__received") {
			receivedLabels = (JSON.parse(await read(request)) as { labelIds: string[] }).labelIds;
			return json(200, { ok: true });
		}
		if (request.method === "GET" && url.pathname === "/api/v3/toolkits") {
			const second = url.searchParams.get("cursor") === "page-2";
			return json(200, second ? { items: TOOLKITS.slice(2), next_cursor: null } : { items: TOOLKITS.slice(0, 2), next_cursor: "page-2" });
		}
		const toolkitPath = /^\/api\/v3\/toolkits\/([^/]+)$/.exec(url.pathname);
		if (request.method === "GET" && toolkitPath) {
			const found = TOOLKITS.find((toolkit) => toolkit.slug === toolkitPath[1]);
			if (!found) return json(404, { error: "not found" });
			const fields = KEY_FIELDS[found.slug];
			return json(200, { ...found, auth_config_details: fields ? [{ mode: "API_KEY", fields: { connected_account_initiation: { required: fields, optional: [] } } }] : [{ mode: "OAUTH2", fields: {} }] });
		}
		if (request.method === "GET" && url.pathname === "/api/v3/auth_configs") {
			const toolkit = url.searchParams.get("toolkit_slug")!;
			const managed = TOOLKITS.find((candidate) => candidate.slug === toolkit)?.composio_managed_auth_schemes.length !== 0;
			return json(200, { items: managed ? [{ id: `ac_${toolkit}`, status: "ENABLED", is_composio_managed: true, toolkit: { slug: toolkit } }] : [] });
		}
		if (request.method === "POST" && url.pathname === "/api/v3/auth_configs") {
			const body = JSON.parse(await read(request)) as { toolkit: { slug: string }; auth_config: { type: string; authScheme?: string } };
			const found = TOOLKITS.find((toolkit) => toolkit.slug === body.toolkit.slug);
			if (!found || (body.auth_config.type === "use_composio_managed_auth" && found.composio_managed_auth_schemes.length === 0)) return json(400, { error: "no managed auth for this toolkit" });
			if (body.auth_config.type === "use_custom_auth" && body.auth_config.authScheme !== "API_KEY") return json(400, { error: "unsupported scheme" });
			return json(201, { toolkit: { slug: found.slug }, auth_config: { id: `ackey_${found.slug}`, auth_scheme: body.auth_config.authScheme ?? "OAUTH2", is_composio_managed: body.auth_config.type !== "use_custom_auth" } });
		}
		if (request.method === "POST" && url.pathname === "/api/v3/connected_accounts") {
			const body = JSON.parse(await read(request)) as { auth_config: { id: string }; connection: { user_id: string; state: { authScheme: string; val: Record<string, string> } } };
			const fields = KEY_FIELDS[body.auth_config.id.replace(/^ackey_/, "")];
			if (!body.auth_config.id.startsWith("ackey_") || !fields || !body.connection.user_id || body.connection.state.authScheme !== "API_KEY") return json(400, { error: "invalid auth config or user" });
			if (fields.some((field) => !body.connection.state.val[field.name])) return json(400, { error: "missing fields" });
			const id = `ca_${++connections}`;
			owners.set(id, body.connection.user_id);
			active.add(id);
			keys.set(id, body.connection.state.val);
			return json(201, { id, status: "ACTIVE", redirect_url: null });
		}
		if (request.method === "GET" && url.pathname === "/api/v3/__keys") return json(200, { keys: Object.fromEntries(keys) });
		if (request.method === "POST" && url.pathname === "/api/v3/connected_accounts/link") {
			const body = JSON.parse(await read(request)) as { auth_config_id: string; user_id: string; callback_url: string };
			if (!body.auth_config_id.startsWith("ac_") || !body.user_id) return json(400, { error: "invalid auth config or user" });
			const id = `ca_${++connections}`;
			owners.set(id, body.user_id);
			return json(201, { connected_account_id: id, redirect_url: `${origin()}/connect/${id}?next=${encodeURIComponent(body.callback_url)}` });
		}
		if (request.method === "POST" && url.pathname === "/api/v3/__expire") {
			expired.add((JSON.parse(await read(request)) as { id: string }).id);
			return json(200, { ok: true });
		}
		if (request.method === "POST" && url.pathname === "/api/v3/__fail_deletes") {
			failDeletes = (JSON.parse(await read(request)) as { count: number }).count;
			return json(200, { ok: true });
		}
		if (request.method === "POST" && url.pathname === "/api/v3/__fail_executes") {
			failExecutes = JSON.parse(await read(request)) as typeof failExecutes;
			return json(200, { ok: true });
		}
		if (request.method === "GET" && url.pathname === "/api/v3/triggers_types") {
			const second = url.searchParams.get("cursor") === "page-2";
			return json(200, second ? { items: TRIGGER_TYPES.slice(2), next_cursor: null } : { items: TRIGGER_TYPES.slice(0, 2), next_cursor: "page-2" });
		}
		if (request.method === "POST" && url.pathname === "/api/v3/__fail_triggers") {
			const body = JSON.parse(await read(request)) as { count: number; user_id: string };
			failTriggers.set(body.user_id, body.count);
			return json(200, { ok: true });
		}
		if (url.pathname.startsWith("/api/v3/trigger_instances/")) {
			if (request.method === "GET" && url.pathname === "/api/v3/trigger_instances/active") {
				const users = url.searchParams.get("user_ids")?.split(",");
				if (users?.some(failing)) return json(503, { error: "unavailable" });
				const items = [...instances].filter(([, instance]) => !users || users.includes(instance.user_id)).map(([id, instance]) => ({ id, ...instance, disabled_at: null }));
				return json(200, { items, next_cursor: null });
			}
			const upsert = /^\/api\/v3\/trigger_instances\/([^/]+)\/upsert$/.exec(url.pathname);
			if (request.method === "POST" && upsert) {
				const body = JSON.parse(await read(request)) as { connected_account_id: string; user_id: string; trigger_config?: unknown };
				if (failing(body.user_id)) return json(503, { error: "unavailable" });
				const slug = decodeURIComponent(upsert[1]!);
				const type = TRIGGER_TYPES.find((candidate) => candidate.slug === slug);
				if (!type || type.config.required?.length) return json(400, { error: "unknown trigger or missing config" });
				if (!active.has(body.connected_account_id) || deleted.has(body.connected_account_id) || owners.get(body.connected_account_id) !== body.user_id)
					return json(400, { error: "no active connected account for this user" });
				const existing = [...instances].find(([, instance]) => instance.trigger_name === slug && instance.connected_account_id === body.connected_account_id);
				const id = existing?.[0] ?? `ti_${++triggers}`;
				instances.set(id, { trigger_name: slug, connected_account_id: body.connected_account_id, user_id: body.user_id });
				return json(200, { trigger_id: id, type: "poll" });
			}
			const manage = /^\/api\/v3\/trigger_instances\/manage\/([^/]+)$/.exec(url.pathname);
			if (request.method === "DELETE" && manage) return instances.delete(decodeURIComponent(manage[1]!)) ? json(200, { trigger_id: manage[1] }) : json(410, { error: "gone" });
		}
		const account = /^\/api\/v3\/connected_accounts\/([^/]+)$/.exec(url.pathname);
		if (account) {
			const id = decodeURIComponent(account[1]!);
			if (deleted.has(id) || !/^ca_\d+$/.test(id) || Number(id.slice(3)) > connections) return json(404, { error: "not found" });
			if (request.method === "DELETE") {
				if (failDeletes > 0 && failDeletes--) return json(503, { error: "unavailable" });
				deleted.add(id);
				return json(200, { success: true });
			}
			if (request.method === "GET") return json(200, { id, status: expired.has(id) ? "EXPIRED" : active.has(id) ? "ACTIVE" : "INITIATED" });
		}
		if (request.method === "GET" && url.pathname === "/api/v3/tools") return json(200, { items: TOOLS.filter((tool) => tool.toolkit.slug === url.searchParams.get("toolkit_slug")), next_cursor: null });
		const definition = /^\/api\/v3\/tools\/([^/]+)$/.exec(url.pathname);
		if (request.method === "GET" && definition) {
			const found = TOOLS.find((tool) => tool.slug === decodeURIComponent(definition[1]!));
			return found ? json(200, found) : json(404, { error: "unknown tool" });
		}
		const tool = /^\/api\/v3\/tools\/execute\/([^/]+)$/.exec(url.pathname);
		if (request.method === "POST" && tool) {
			const body = JSON.parse(await read(request)) as { connected_account_id: string; user_id: string; arguments: Record<string, unknown>; version?: string };
			if (!active.has(body.connected_account_id) || owners.get(body.connected_account_id) !== body.user_id) return json(200, { data: null, successful: false, error: "no active connected account for this user" });
			const definition = TOOLS.find((candidate) => candidate.slug === tool[1]);
			if (definition && body.version !== definition.version) return json(200, { data: null, successful: false, error: "tool version is required" });
			executed.push({ tool: decodeURIComponent(tool[1]!), connected_account_id: body.connected_account_id, arguments: body.arguments });
			if (failExecutes.count > 0) {
				failExecutes.count--;
				return response.writeHead(502, { "retry-after": String(failExecutes.retryAfter) }).end("Bad Gateway");
			}
			const received = { messageId: "m-204", threadId: "t-204", sender: "ana@client.example", to: "owner@acme.com", subject: "Invoice INV-204", messageTimestamp: "2026-11-20T09:00:00Z", messageText: "Hi, invoice INV-204 for EUR 1,400 is now 14 days overdue. Could you confirm when it will be paid?", labelIds: receivedLabels };
			if (tool[1] === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID")
				return json(200, { data: { messages: body.arguments.thread_id === "t-204" ? [received] : [] }, successful: true, error: null });
			if (tool[1] === "GMAIL_FETCH_EMAILS" && !String(body.arguments.query ?? "").includes("in:sent"))
				return json(200, { data: { messages: [received] }, successful: true, error: null });
			if (tool[1] === "GMAIL_FETCH_EMAILS")
				return json(200, { data: { messages: [
					{ sender: "owner@acme.com", to: "bob@acme.com", messageText: `Hi Bob,\n\nAll set for Friday (${body.user_id}).\n\nCheers\n\nOn Mon, Bob wrote:\n> Are we on?`, labelIds: ["SENT"] },
					{ sender: "owner@acme.com", to: "list@news.example", messageText: "Weekly digest", labelIds: ["SENT", "CATEGORY_UPDATES"] },
				] }, successful: true, error: null });
			if (body.arguments.user_id === "nobody") return json(200, { data: { status_code: 404 }, successful: false, error: "Requested entity was not found." });
			if (body.arguments.to === "not an address") return json(200, { data: { status_code: 400 }, successful: false, error: "Invalid To header" });
			if (tool[1] === "GMAIL_GET_PROFILE") return json(200, { data: { response_data: { emailAddress: "owner@example.com", messagesTotal: 12, threadsTotal: 8 } }, successful: true, error: null });
			return json(200, { data: { tool: decodeURIComponent(tool[1]!), echo: body.arguments }, successful: true, error: null });
		}
		return json(404, { error: "not found" });
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as { port: number };
	return { url: `http://127.0.0.1:${port}/api/v3`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}
