import { WebSocket } from "ws";
import { type BridgeSocket, BridgedComputerProvider } from "../../../computers/bridged.ts";
import type { SnapshotHandle } from "@heygofer/core/computers";
import { answerWithin } from "../../answer-within.ts";

const READY_TIMEOUT_MS = 120_000;
const REMOVED_WITHIN_S = 60;

export interface DockerOptions {
	supervisorUrl: string;
	supervisorToken: string;
	computer: string;
	bridgeToken(): Promise<string>;
	env?(): Promise<Record<string, string>>;
}

export class DockerComputerProvider extends BridgedComputerProvider {
	readonly #options: DockerOptions;

	constructor(options: DockerOptions) {
		super();
		this.#options = options;
	}

	#url(path: string): string {
		return `${this.#options.supervisorUrl}/computers/${encodeURIComponent(this.#options.computer)}${path}`;
	}

	#supervisor(path: string, init: RequestInit = {}): Promise<Response> {
		const headers = new Headers(init.headers);
		headers.set("authorization", `Bearer ${this.#options.supervisorToken}`);
		return fetch(this.#url(path), { ...init, headers });
	}

	async #managed(init: RequestInit = {}): Promise<Response> {
		try {
			return await this.#supervisor("", init);
		} catch (error) {
			throw new Error(
				"The computer supervisor does not answer. With COMPUTER_PROVIDER=docker, the server's owner starts it by " +
					'running the installer with --docker-computers: infra/README.md, "Computers".',
				{ cause: error },
			);
		}
	}

	async bridge(path: string, init: RequestInit = {}): Promise<Response> {
		const headers = new Headers(init.headers);
		headers.set("x-bridge-token", await this.#options.bridgeToken());
		return this.#supervisor(`/bridge${path}`, { ...init, headers });
	}

	async bridgeSocket(path: string): Promise<BridgeSocket> {
		return new WebSocket(this.#url(`/bridge${path}`).replace(/^http/, "ws"), {
			headers: {
				authorization: `Bearer ${this.#options.supervisorToken}`,
				"x-bridge-token": await this.#options.bridgeToken(),
			},
		}) as unknown as BridgeSocket;
	}

	async #ready(): Promise<void> {
		const deadline = Date.now() + READY_TIMEOUT_MS;
		for (;;) {
			try {
				if ((await this.bridge("/health")).ok) return;
			} catch {}
			if (Date.now() > deadline) throw new Error("the computer did not start");
			await new Promise((resolve) => setTimeout(resolve, 500));
		}
	}

	async provision(_id: string): Promise<void> {
		const env = { ...(await this.#options.env?.()), BRIDGE_TOKEN: await this.#options.bridgeToken() };
		const started = await this.#managed({ method: "PUT", body: JSON.stringify({ env }) });
		if (!started.ok) throw new Error(`the computer did not start: ${await started.text()}`);
		await this.#ready();
	}

	async reconnect(_id: string): Promise<boolean> {
		const answer = await this.#managed();
		if (!answer.ok) throw new Error(`the computer supervisor is unavailable (${answer.status})`);
		if (!((await answer.json()) as { running: boolean }).running) return false;
		if (!(await this.bridge("/health")).ok) throw new Error("the computer bridge is unavailable");
		return true;
	}

	async stop(_id: string): Promise<void> {
		const answer = await answerWithin("the computer supervisor", REMOVED_WITHIN_S, (signal) =>
			this.#supervisor("", { method: "DELETE", signal }),
		);
		if (!answer.ok) throw new Error(`the computer did not stop: ${(await answer.text()).slice(0, 200)}`);
	}

	async destroy(id: string): Promise<void> {
		await this.stop(id);
	}

	snapshot(_id: string, _generation: number): Promise<SnapshotHandle> {
		return Promise.reject(new Error("Docker computers keep no snapshots"));
	}

	restoreSnapshot(_id: string, _handle: SnapshotHandle): Promise<void> {
		return Promise.reject(new Error("Docker computers keep no snapshots"));
	}
}
