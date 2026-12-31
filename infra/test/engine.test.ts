import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it } from "vitest";
import { dockerEngine } from "../src/supervisor/engine.ts";

let daemon: http.Server;
let asked: string[];

async function docker(oldest: string, newest: string, busy = 0) {
	asked = [];
	daemon = http.createServer((request, response) => {
		asked.push(request.url ?? "");
		const used = /^\/v1\.(\d+)\//.exec(request.url ?? "")?.[1];
		const answer = (status: number, body: unknown) => {
			response.writeHead(status, { "content-type": "application/json" });
			response.end(JSON.stringify(body));
		};
		if (busy-- > 0) return answer(503, { message: "the daemon is starting" });
		if (request.url === "/version") return answer(200, { ApiVersion: newest, MinAPIVersion: oldest });
		if (Number(used) < Number(oldest.slice(2)))
			return answer(400, {
				message: `client version 1.${used} is too old. Minimum supported API version is ${oldest}`,
			});
		if (Number(used) > Number(newest.slice(2)))
			return answer(400, {
				message: `client version 1.${used} is too new. Maximum supported API version is ${newest}`,
			});
		answer(200, { ok: true });
	});
	await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve));
	return dockerEngine(`http://127.0.0.1:${(daemon.address() as AddressInfo).port}`);
}

afterEach(() => new Promise((resolve) => daemon.close(resolve)));

it.each([
	["24", "1.12", "1.43", "/v1.43/info"],
	["28", "1.24", "1.51", "/v1.43/info"],
	["29", "1.44", "1.52", "/v1.44/info"],
	["later", "1.100", "1.120", "/v1.100/info"],
])("speaks a version that Docker %s accepts, and asks for it once", async (_, oldest, newest, path) => {
	const engine = await docker(oldest, newest);
	expect((await engine.call("GET", "/info")).status).toBe(200);
	expect((await engine.call("GET", "/info")).status).toBe(200);
	expect(asked).toEqual(["/version", path, path]);
});

it("asks again when Docker could not say yet", async () => {
	const engine = await docker("1.44", "1.52", 1);
	await expect(engine.call("GET", "/info")).rejects.toThrow("the daemon is starting");
	expect((await engine.call("GET", "/info")).status).toBe(200);
});
