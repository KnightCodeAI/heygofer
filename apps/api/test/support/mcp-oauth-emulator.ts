import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export interface OAuthSeen {
	register?: Record<string, unknown>;
	token?: URLSearchParams;
	revoked: { token: string | null; hint: string | null; client: string | null; authorization?: string }[];
}

export async function startOAuthMcpServer({ registers = true }: { registers?: boolean } = {}): Promise<{
	answerRevocation(status: number | "not offered", error?: string): void;
	expireUntil(renewed: Promise<void> | undefined): void;
	listToolsAfter(ready: Promise<void> | undefined): void;
	listed(): number;
	accept(access: string): void;
	paths: string[];
	answerRegistration(status: number, client?: string): void;
	sentSecret(): string | undefined;
	origin: string;
	seen: OAuthSeen;
	close(): Promise<void>;
}> {
	const seen: OAuthSeen = { revoked: [] };
	let revocation: number | undefined = 200;
	let refusedWith: string | undefined;
	let held: Promise<void> | undefined;
	let listing: Promise<void> | undefined;
	let listed = 0;
	const paths: string[] = [];
	let origin = "";
	let accepted = "access-1";
	let refusal = 0;
	let registered = "client-1";
	let basic: string | undefined;
	const json = (response: ServerResponse, status: number, body: unknown) =>
		response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
	const server: Server = createServer(async (request, response) => {
		const { pathname } = new URL(request.url ?? "/", origin);
		paths.push(pathname);
		if (pathname.startsWith("/.well-known/oauth-protected-resource"))
			return json(response, 200, { resource: `${origin}/mcp`, authorization_servers: [origin] });
		if (pathname.startsWith("/.well-known/oauth-authorization-server"))
			return json(response, 200, {
				issuer: origin,
				authorization_endpoint: `${origin}/authorize`,
				token_endpoint: `${origin}/token`,
				...(registers ? { registration_endpoint: `${origin}/register` } : {}),
				...(revocation ? { revocation_endpoint: `${origin}/revoke` } : {}),
				response_types_supported: ["code"],
				code_challenge_methods_supported: ["S256"],
			});
		if (pathname === "/register" && refusal) return json(response, refusal, { error: "refused" });
		if (pathname === "/register") {
			seen.register = JSON.parse(await read(request)) as Record<string, unknown>;
			return json(response, 201, { ...seen.register, client_id: registered });
		}
		if (pathname === "/token") {
			basic = request.headers.authorization;
			const asked = new URLSearchParams(await read(request));
			seen.token = asked;
			await held;
			return json(response, 200, { access_token: accepted, token_type: "Bearer", expires_in: 3600, refresh_token: asked.get("grant_type") === "refresh_token" ? "refresh-2" : "refresh-1" });
		}
		if (pathname === "/revoke") {
			const sent = new URLSearchParams(await read(request));
			const { authorization } = request.headers;
			seen.revoked.push({ token: sent.get("token"), hint: sent.get("token_type_hint"), client: sent.get("client_id"), ...(authorization ? { authorization } : {}) });
			return response.writeHead(revocation ?? 404, { location: `${origin}/elsewhere` }).end(refusedWith && JSON.stringify({ error: refusedWith }));
		}
		if (pathname === "/mcp") {
			if (held || request.headers.authorization !== `Bearer ${accepted}`)
				return response
					.writeHead(401, {
						"www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
					})
					.end();
			const message = JSON.parse(await read(request)) as { id?: number; method: string; params?: { protocolVersion?: string } };
			if (message.id === undefined) return response.writeHead(202).end();
			if (message.method === "tools/list") {
				listed++;
				await listing;
			}
			const result =
				message.method === "initialize"
					? { protocolVersion: message.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "oauth-test", version: "1" } }
					: message.method === "tools/list"
						? { tools: [{ name: "whoami", description: "Who is signed in.", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } }] }
						: { content: [{ type: "text", text: "signed in as owner" }] };
			return json(response, 200, { jsonrpc: "2.0", id: message.id, result });
		}
		response.writeHead(404).end();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	const sentSecret = () => seen.token?.get("client_secret") ?? (basic ? Buffer.from(basic.slice(6), "base64").toString().split(":")[1] : undefined);
	return { origin, seen, sentSecret, answerRegistration: (status, client = "client-1") => void ([refusal, registered] = [status, client]), answerRevocation: (status, error) => void ([revocation, refusedWith] = [status === "not offered" ? undefined : status, error]), expireUntil: (renewed) => void (held = renewed), listToolsAfter: (ready) => void (listing = ready), listed: () => listed, accept: (access) => void (accepted = access), paths, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

function read(request: IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		let body = "";
		request.on("data", (chunk) => (body += chunk));
		request.on("end", () => resolve(body));
		request.on("error", reject);
	});
}
