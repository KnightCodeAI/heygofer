import { WebSocket } from "ws";
import { BRIDGE_PORT, type BridgeSocket, BridgedComputerProvider } from "../../../computers/bridged.ts";
import type { SnapshotHandle } from "@heygofer/core/computers";
import { answerWithin } from "../../answer-within.ts";
export {
	buildE2BTemplate,
	computerImageFor,
	ensureE2BTemplate,
	type ManagedTemplate,
	managedTemplateName,
} from "./template.ts";

const SANDBOX_TIMEOUT_S = 10 * 60;
const KEEP_AWAKE_MS = 60_000;
const READY_TIMEOUT_MS = 60_000;
const RECHECK_MS = 30_000;
const REMOVED_WITHIN_S = 60;

export interface E2BHandle {
	sandboxId: string;
	domain?: string;
	trafficToken?: string;
}

export interface E2BOptions {
	apiKey: string | undefined;
	template: string;
	apiUrl?: string;
	bridgeToken(): Promise<string>;
	env?(): Promise<Record<string, string>>;
	load(): Promise<E2BHandle | undefined>;
	save(handle: E2BHandle | undefined): Promise<void>;
}

type Sandbox = { sandboxID: string; domain?: string | null; trafficAccessToken?: string | null; state?: string };

export class E2BComputerProvider extends BridgedComputerProvider {
	readonly keepsMemory = true;
	readonly #options: E2BOptions;
	#cached: { handle: E2BHandle | undefined } | undefined;

	constructor(options: E2BOptions) {
		super();
		this.#options = options;
	}

	async #load(): Promise<E2BHandle | undefined> {
		this.#cached ??= { handle: await this.#options.load() };
		return this.#cached.handle;
	}

	async #store(handle: E2BHandle | undefined): Promise<void> {
		this.#cached = { handle };
		await this.#options.save(handle);
	}

	async #api(path: string, init: RequestInit = {}): Promise<Response> {
		if (!this.#options.apiKey)
			throw new Error(
				"The computer is not configured. The server's owner sets E2B_API_KEY, or runs the installer with " +
					'--docker-computers (COMPUTER_PROVIDER=docker): infra/README.md, "Computers".',
			);
		const headers = new Headers(init.headers);
		headers.set("x-api-key", this.#options.apiKey);
		if (init.body) headers.set("content-type", "application/json");
		return fetch(`${this.#options.apiUrl ?? "https://api.e2b.app"}${path}`, { ...init, headers });
	}

	async #handle(): Promise<E2BHandle> {
		const handle = await this.#load();
		if (!handle) throw new Error("the computer is not running");
		return handle;
	}

	async #headers(handle: E2BHandle): Promise<Record<string, string>> {
		return {
			"x-bridge-token": await this.#options.bridgeToken(),
			...(handle.trafficToken ? { "e2b-traffic-access-token": handle.trafficToken } : {}),
		};
	}

	async bridge(path: string, init: RequestInit = {}): Promise<Response> {
		const handle = await this.#handle();
		const headers = new Headers(init.headers);
		for (const [name, value] of Object.entries(await this.#headers(handle))) headers.set(name, value);
		return fetch(`https://${BRIDGE_PORT}-${handle.sandboxId}.${handle.domain ?? "e2b.app"}${path}`, {
			...init,
			headers,
		});
	}

	async bridgeSocket(path: string): Promise<BridgeSocket> {
		const handle = await this.#handle();
		return new WebSocket(`wss://${BRIDGE_PORT}-${handle.sandboxId}.${handle.domain ?? "e2b.app"}${path}`, {
			headers: await this.#headers(handle),
		}) as unknown as BridgeSocket;
	}

	#adopt(sandbox: Sandbox): Promise<void> {
		return this.#store({
			sandboxId: sandbox.sandboxID,
			...(sandbox.domain ? { domain: sandbox.domain } : {}),
			...(sandbox.trafficAccessToken ? { trafficToken: sandbox.trafficAccessToken } : {}),
		});
	}

	async #forget(sandboxId: string): Promise<void> {
		this.#cached = undefined;
		if ((await this.#load())?.sandboxId === sandboxId) await this.#store(undefined);
	}

	async #stateOf(sandboxId: string): Promise<string> {
		const info = await this.#api(`/sandboxes/${sandboxId}`);
		if (info.status === 404) {
			await this.#forget(sandboxId);
			return "gone";
		}
		if (!info.ok) throw new Error(`the computer is unavailable (${info.status})`);
		return ((await info.json()) as Sandbox).state ?? "unknown";
	}

	async #ready(): Promise<void> {
		const deadline = Date.now() + READY_TIMEOUT_MS;
		for (;;) {
			try {
				if ((await this.bridge("/health")).ok) break;
			} catch {}
			if (Date.now() > deadline) throw new Error("the computer did not start");
			await new Promise((resolve) => setTimeout(resolve, 500));
		}
		const response = await this.bridge("/bootstrap", {
			method: "POST",
			body: JSON.stringify({ env: (await this.#options.env?.()) ?? {} }),
		});
		if (!response.ok) throw new Error(`the computer refused its token (${response.status})`);
	}

	async resume(_id: string): Promise<boolean> {
		const handle = await this.#load();
		if (!handle) return false;
		const response = await this.#api(`/v2/sandboxes/${handle.sandboxId}/connect`, {
			method: "POST",
			body: JSON.stringify({ timeout: SANDBOX_TIMEOUT_S }),
		});
		if (response.status === 404) {
			await this.#forget(handle.sandboxId);
			return false;
		}
		if (!response.ok)
			throw new Error(`the computer did not wake (${response.status}): ${(await response.text()).slice(0, 200)}`);
		await this.#adopt((await response.json()) as Sandbox);
		await this.#ready();
		return true;
	}

	async provision(id: string): Promise<void> {
		const response = await this.#api("/v2/sandboxes", {
			method: "POST",
			body: JSON.stringify({
				templateID: this.#options.template,
				timeout: SANDBOX_TIMEOUT_S,
				autoPause: true,
				allow_internet_access: true,
				network: { allowPublicTraffic: false },
				metadata: { account: id },
			}),
		});
		if (!response.ok)
			throw new Error(`the computer did not start (${response.status}): ${(await response.text()).slice(0, 200)}`);
		const sandbox = (await response.json()) as Sandbox;
		await this.#adopt(sandbox);
		try {
			await this.#ready();
		} catch (error) {
			await this.#api(`/sandboxes/${sandbox.sandboxID}`, { method: "DELETE" }).then(
				(removed) =>
					removed.ok ||
					removed.status === 404 ||
					console.error("e2b: a failed start's sandbox was not removed", sandbox.sandboxID, removed.status),
				(failure: unknown) =>
					console.error("e2b: a failed start's sandbox was not removed", sandbox.sandboxID, failure),
			);
			await this.#forget(sandbox.sandboxID);
			throw error;
		}
	}

	async keepAlive(_id: string): Promise<boolean> {
		const handle = await this.#load();
		if (!handle) return false;
		if ((await this.#stateOf(handle.sandboxId)) !== "running") return false;
		const response = await this.#api(`/sandboxes/${handle.sandboxId}/timeout`, {
			method: "POST",
			body: JSON.stringify({ timeout: SANDBOX_TIMEOUT_S }),
		});
		if (response.ok) return true;
		if ((await this.#stateOf(handle.sandboxId)) !== "running") return false;
		throw new Error(`the computer's deadline was not moved (${response.status})`);
	}

	async reconnect(id: string): Promise<boolean> {
		const handle = await this.#load();
		if (!handle) return false;
		if (this.#checked?.sandboxId === handle.sandboxId && Date.now() - this.#checked.at < RECHECK_MS) return true;
		if (!(await this.keepAlive(id))) return false;
		if (!(await this.bridge("/health")).ok) throw new Error("the computer bridge is unavailable");
		this.#checked = { sandboxId: handle.sandboxId, at: Date.now() };
		return true;
	}

	#checked: { sandboxId: string; at: number } | undefined;

	async #whileAwake<T>(id: string, work: Promise<T>): Promise<T> {
		const stop = this.#keepAwake(id);
		try {
			return await work;
		} finally {
			stop();
		}
	}

	#keepAwake(id: string): () => void {
		const timer = setInterval(() => void this.keepAlive(id).catch(() => undefined), KEEP_AWAKE_MS);
		return () => clearInterval(timer);
	}

	override importWorkspace(id: string, data: AsyncIterable<Uint8Array>): Promise<void> {
		return this.#whileAwake(id, super.importWorkspace(id, data));
	}

	override runSetup(id: string, script: string): Promise<{ code: number; output: string }> {
		return this.#whileAwake(id, super.runSetup(id, script));
	}

	override async *exportWorkspace(id: string): AsyncIterable<Uint8Array> {
		const stop = this.#keepAwake(id);
		try {
			yield* super.exportWorkspace(id);
		} finally {
			stop();
		}
	}

	async stop(_id: string): Promise<void> {
		this.#checked = undefined;
		const handle = await this.#load();
		if (!handle) return;
		const response = await this.#api(`/sandboxes/${handle.sandboxId}/pause`, {
			method: "POST",
			body: JSON.stringify({ memory: true }),
		});
		if (response.status === 404) await this.#forget(handle.sandboxId);
		// 409: already paused.
		else if (!response.ok && response.status !== 409)
			throw new Error(`the computer did not pause (${response.status})`);
	}

	async destroy(_id: string): Promise<void> {
		const handle = await this.#load();
		if (!handle) return;
		const response = await answerWithin("E2B", REMOVED_WITHIN_S, (signal) =>
			this.#api(`/sandboxes/${handle.sandboxId}`, { method: "DELETE", signal }),
		);
		if (!response.ok && response.status !== 404) throw new Error(`the computer was not removed (${response.status})`);
		await this.#forget(handle.sandboxId);
	}

	async snapshot(): Promise<SnapshotHandle> {
		throw new Error("a paused E2B sandbox is its own snapshot");
	}

	async restoreSnapshot(): Promise<void> {
		throw new Error("a paused E2B sandbox is its own snapshot");
	}
}
