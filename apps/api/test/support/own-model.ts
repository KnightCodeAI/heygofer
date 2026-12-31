import { connect, type Socket } from "node:net";
import type { LocalModels } from "@heygofer/protocol";
import { expect } from "vitest";
import { WebSocket } from "ws";
import { type Browser, socketTicket } from "./api-harness.ts";

export interface OwnComputer {
	asked: { request: string; held: boolean; closed: boolean }[];
	holds(text: string | undefined): void;
	close(): void;
}

export async function linkOwnComputer(front: string, client: Browser, accountId: string): Promise<OwnComputer> {
	const socket = new WebSocket(`${front.replace(/^http/, "ws")}/api/desktop/${accountId}/link`);
	const asked = new Map<string, OwnComputer["asked"][number] & { host: string; port: number; connection?: Socket }>();
	let hold: string | undefined;
	const send = (frame: object) => socket.readyState === WebSocket.OPEN && socket.send(JSON.stringify(frame));
	socket.on("message", (data) => {
		const frame = JSON.parse(data.toString()) as { kind: string; id: string; host: string; port: number; data: string };
		if (frame.kind === "proxy-open") asked.set(frame.id, { request: "", held: false, closed: false, host: frame.host, port: frame.port });
		const tunnel = asked.get(frame.id);
		if (!tunnel) return;
		if (frame.kind === "proxy-close") {
			tunnel.closed = true;
			tunnel.connection?.destroy();
		}
		if (frame.kind !== "proxy-data") return;
		const bytes = Buffer.from(frame.data, "base64");
		tunnel.request += bytes.toString();
		tunnel.held = hold !== undefined && tunnel.request.includes(hold);
		if (tunnel.held) return;
		const connection = connect({ host: tunnel.host, port: tunnel.port });
		tunnel.connection = connection;
		connection.on("data", (chunk) => send({ kind: "proxy-data", id: frame.id, data: chunk.toString("base64") }));
		connection.on("end", () => send({ kind: "proxy-close", id: frame.id, reason: "end" }));
		connection.on("error", (error) => send({ kind: "proxy-close", id: frame.id, reason: error.message }));
		connection.write(bytes);
	});
	await new Promise((resolve) => socket.on("open", resolve));
	send({ kind: "auth", ticket: await socketTicket(client) });
	await expect.poll(async () => (await localModelsOf(client)).desktopOnline, { timeout: 15_000 }).toBe(true);
	return {
		get asked() {
			return [...asked.values()];
		},
		holds: (text) => void (hold = text),
		close: () => socket.close(1000, "app closed"),
	};
}

const localModelsOf = async (client: Browser) => (await (await client.get("/api/settings/local-models")).json()) as LocalModels;

export async function useOwnModel(client: Browser, url: string, botIds: readonly string[]): Promise<void> {
	const saved = (await (await client.put("/api/settings/local-models", { name: "Ollama", url, models: ["fake-model"] })).json()) as LocalModels;
	const model = { provider: `local-${saved.servers[0]!.id}`, modelId: "fake-model" };
	for (const botId of botIds) expect((await client.patch(`/api/bots/${botId}`, { model })).status).toBe(200);
}
