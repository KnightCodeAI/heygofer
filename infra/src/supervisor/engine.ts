import http from "node:http";

export interface EngineAnswer {
	status: number;
	body: unknown;
}

export interface Engine {
	call(method: string, path: string, body?: unknown): Promise<EngineAnswer>;
}

const WRITTEN_FOR = "1.43";
const newer = (version: string, than: string) => version.localeCompare(than, "en", { numeric: true }) > 0;

const refusesVersion = ({ status, body }: EngineAnswer) =>
	status === 400 && /^client version .* is too old/.test((body as { message?: string } | undefined)?.message ?? "");

export function dockerEngine(host: string): Engine {
	const target = host.startsWith("unix://")
		? { socketPath: host.slice("unix://".length) }
		: { host: new URL(host).hostname, port: new URL(host).port };
	const send = (method: string, path: string, body?: unknown) =>
		new Promise<EngineAnswer>((resolve, reject) => {
			const payload = body === undefined ? undefined : JSON.stringify(body);
			const request = http.request(
				{
					...target,
					method,
					path,
					headers: payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {},
				},
				(response) => {
					const chunks: Buffer[] = [];
					response.on("data", (chunk: Buffer) => chunks.push(chunk));
					response.on("end", () => {
						const text = Buffer.concat(chunks).toString("utf8");
						resolve({ status: response.statusCode ?? 0, body: parsed(text) });
					});
					response.on("error", reject);
				},
			);
			request.on("error", reject);
			request.end(payload);
		});
	const acceptedVersion = async () => {
		const answer = await send("GET", "/version");
		expectStatus(answer, "asking Docker which API versions it accepts", 200);
		const oldest = (answer.body as { MinAPIVersion?: string } | undefined)?.MinAPIVersion;
		return oldest && newer(oldest, WRITTEN_FOR) ? oldest : WRITTEN_FOR;
	};
	let version: string | undefined;
	return {
		call: async (method, path, body) => {
			version ??= await acceptedVersion();
			const answer = await send(method, `/v${version}${path}`, body);
			if (!refusesVersion(answer)) return answer;
			version = await acceptedVersion();
			return send(method, `/v${version}${path}`, body);
		},
	};
}

function parsed(text: string): unknown {
	if (!text) return undefined;
	try {
		return JSON.parse(text);
	} catch {
		return { message: text };
	}
}

export function expectStatus(answer: EngineAnswer, what: string, ...ok: number[]): void {
	if (ok.includes(answer.status)) return;
	const message = (answer.body as { message?: string } | undefined)?.message ?? "";
	throw new Error(`${what} failed (${answer.status})${message ? `: ${message}` : ""}`);
}
