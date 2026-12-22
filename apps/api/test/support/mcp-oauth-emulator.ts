import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export interface OAuthSeen {
	register?: Record<string, unknown>;
	token?: URLSearchParams;
	revoked: { token: string | null; hint: string | null; client: string | null; authorization?: string }[];
}

export async function startOAuthMcpServer({ registers = true }: { registers?: boolean } = {}): Promise<{
	answerRevocation(status: number | "not offered"): void;
	answerRegistration(status: number): void;
	sentSecret(): string | undefined;
	origin: string;
	seen: OAuthSeen;
	close(): Promise<void>;
}> {
	const seen: OAuthSeen = { revoked: [] };
	let revocation: number | undefined = 200;
	let origin = "";
	let refusal = 0;
	let basic: string | undefined;
	const json = (response: ServerResponse, status: number, body: unknown) =>
		response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
	const server: Server = createServer(async (request, response) => {
		const { pathname } = new URL(request.url ?? "/", origin);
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
			return json(response, 201, { ...seen.register, client_id: "client-1" });
		}
		if (pathname === "/token") {
			basic = request.headers.authorization;
			seen.token = new URLSearchParams(await read(request));
			return json(response, 200, { access_token: "access-1", token_type: "Bearer", expires_in: 3600, refresh_token: "refresh-1" });
		}
		if (pathname === "/revoke") {
			const sent = new URLSearchParams(await read(request));
			const { authorization } = request.headers;
			seen.revoked.push({ token: sent.get("token"), hint: sent.get("token_type_hint"), client: sent.get("client_id"), ...(authorization ? { authorization } : {}) });
			return response.writeHead(revocation ?? 404, { location: `${origin}/elsewhere` }).end();
		}
		if (pathname === "/mcp") {
			if (request.headers.authorization !== "Bearer access-1")
				return response
					.writeHead(401, {
						"www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
					})
					.end();
			const message = JSON.parse(await read(request)) as { id?: number; method: string; params?: { protocolVersion?: string } };
			if (message.id === undefined) return response.writeHead(202).end();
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
	return { origin, seen, sentSecret, answerRegistration: (status) => void (refusal = status), answerRevocation: (status) => void (revocation = status === "not offered" ? undefined : status), close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

function read(request: IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		let body = "";
		request.on("data", (chunk) => (body += chunk));
		request.on("end", () => resolve(body));
		request.on("error", reject);
	});
}
