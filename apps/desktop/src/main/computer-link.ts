import { exec } from "node:child_process";
import { lookup } from "node:dns/promises";
import { connect as connectTcp, isIP, type Socket, type TcpNetConnectOpts } from "node:net";
import { connect as connectTls } from "node:tls";
import { type EgressPolicy, egressAllowed } from "./egress-proxy.ts";
import { handleScreen, type ScreenDeps, type ScreenFrame, type ScreenResult } from "./screen/screen.ts";

export const ACCESS_WARNING =
	"HeyGofer will run commands and read and write files on this computer with your full access. There is no sandbox. You can turn this off at any time.";

export class LocalComputerPolicy {
	#sessionsAllowed = new Set<string>();
	#appsAllowed = new Set<string>();
	#everywhere = false;

	decide(input: { botId: string; session: string; app?: string }): "ask" | "run" {
		if (this.#everywhere) return "run";
		if (!this.#sessionsAllowed.has(`${input.botId}:${input.session}`)) return "ask";
		if (input.app && !this.#appsAllowed.has(`${input.botId}:${input.app}`)) return "ask";
		return "run";
	}

	allow(input: { botId: string; session: string; app?: string; onThisComputer?: boolean }): void {
		if (input.onThisComputer) this.#everywhere = true;
		this.#sessionsAllowed.add(`${input.botId}:${input.session}`);
		if (input.app) this.#appsAllowed.add(`${input.botId}:${input.app}`);
	}

	reset(): void {
		this.#everywhere = false;
		this.#sessionsAllowed.clear();
		this.#appsAllowed.clear();
	}
}

export type ExecAnswer = "allow" | "allow-on-this-computer" | "deny";

export async function handleExec(
	frame: { id: string; botId: string; session: string; command: string },
	policy: LocalComputerPolicy,
	deps: {
		ask(input: { botId: string; command: string }, signal?: AbortSignal): Promise<ExecAnswer>;
		run(command: string): Promise<{ output: string; exitCode: number }>;
	},
	signal?: AbortSignal,
): Promise<LinkFrame> {
	if (policy.decide(frame) === "ask") {
		const answer = await deps.ask(frame, signal);
		if (answer === "deny" || signal?.aborted) return { kind: "exec-result", id: frame.id, refused: true };
		policy.allow({ ...frame, onThisComputer: answer === "allow-on-this-computer" });
	}
	try {
		return { kind: "exec-result", id: frame.id, ...(await deps.run(frame.command)) };
	} catch (error) {
		return { kind: "exec-result", id: frame.id, error: error instanceof Error ? error.message : String(error) };
	}
}

export type LinkFrame =
	| { kind: "auth"; ticket: string; tls?: boolean }
	| { kind: "exec"; id: string; botId: string; session: string; command: string }
	| { kind: "exec-result"; id: string; output?: string; exitCode?: number; refused?: boolean; error?: string }
	| ({ kind: "screen" } & ScreenFrame)
	| { kind: "screen-result"; id: string; result: ScreenResult }
	| { kind: "env"; session: string; data: string }
	| { kind: "env-close"; session: string }
	| { kind: "proxy-open"; id: string; host: string; port: number; tls?: boolean }
	| { kind: "proxy-data"; id: string; data: string }
	| { kind: "proxy-close"; id: string; reason?: string };

export const LINK_FRAME_BYTES = 1024 * 1024;
const FRAME_ROOM = 4 * 1024;
const HIGH_SURROGATE = /[\ud800-\udbff]$/;
const LOW_SURROGATE = /^[\udc00-\udfff]/;

const fits = (frame: LinkFrame) => Buffer.byteLength(JSON.stringify(frame)) <= LINK_FRAME_BYTES - FRAME_ROOM;

function shortened(text: string, fitsWith: (text: string) => boolean): string {
	const cut = (keep: number) => {
		const head = text.slice(0, keep).replace(HIGH_SURROGATE, "");
		const tail = text.slice(text.length - keep).replace(LOW_SURROGATE, "");
		const left = Buffer.byteLength(text) - Buffer.byteLength(head) - Buffer.byteLength(tail);
		return `${head}\n[${left} bytes of output were left out here, because the whole output is too long to send]\n${tail}`;
	};
	let low = 0;
	let high = Math.floor(text.length / 2);
	while (low < high) {
		const keep = Math.ceil((low + high) / 2);
		if (fitsWith(cut(keep))) low = keep;
		else high = keep - 1;
	}
	return cut(low);
}

export function fitted(frame: LinkFrame): LinkFrame {
	if (fits(frame)) return frame;
	if (frame.kind === "exec-result") {
		const { output, error, ...rest } = frame;
		const short: LinkFrame = {
			...rest,
			...(error === undefined ? {} : { error: shortened(error, (text) => fits({ ...rest, error: text })) }),
		};
		if (output === undefined) return short;
		return { ...short, output: shortened(output, (text) => fits({ ...short, output: text })) };
	}
	if (frame.kind === "screen-result" && frame.result.ok) {
		const { tree: _tree, ...shot } = frame.result;
		const withoutTree: LinkFrame = { ...frame, result: shot };
		if (fits(withoutTree)) return withoutTree;
		const error = "The screenshot was too large to send. Close some windows and look again.";
		return { ...frame, result: { ok: false, error } };
	}
	return frame;
}

export interface LinkSettings {
	onFor?: string;
}

export function linkSettings(text: string): LinkSettings {
	try {
		const stored = JSON.parse(text) as LinkSettings | null;
		return typeof stored?.onFor === "string" ? { onFor: stored.onFor } : {};
	} catch {
		return {};
	}
}

export interface LinkDeps {
	settings: { read(): LinkSettings; write(settings: LinkSettings): void };
	account(): string | undefined;
	confirm(message: string, signal: AbortSignal): Promise<boolean>;
	open(dropped: () => void): Promise<{ close(): void }>;
	retryMs?: number;
}

export class ComputerLink {
	readonly #deps: LinkDeps;
	#socket: { close(): void } | undefined;
	#turn = 0;
	#asking = new AbortController();
	#offUnsaved = false;
	#savingOff: NodeJS.Timeout | undefined;

	constructor(deps: LinkDeps) {
		this.#deps = deps;
	}

	get enabled(): boolean {
		return !this.#offUnsaved && this.#savedOn();
	}

	get onAtNextStart(): boolean {
		this.saveOff();
		return this.#savedOn();
	}

	#savedOn(): boolean {
		try {
			const { onFor } = this.#deps.settings.read();
			return onFor !== undefined && (this.#offUnsaved || onFor === this.#deps.account());
		} catch (error) {
			console.error("computer link: its setting, or the account it is for, could not be read", error);
			return this.#offUnsaved;
		}
	}

	async enable(): Promise<boolean> {
		const account = this.#deps.account();
		if (!account) throw new Error("Sign in to HeyGofer first.");
		const { signal } = this.#asking;
		const allowed = await this.#deps.confirm(ACCESS_WARNING, signal);
		if (!allowed || signal.aborted || this.enabled || this.#deps.account() !== account) return this.enabled;
		this.#deps.settings.write({ onFor: account });
		this.#offUnsaved = false;
		await this.#open().catch((error: unknown) => {
			if (!this.enabled) throw error;
			console.error("computer link: not connected yet", error);
		});
		return this.enabled;
	}

	async #open(): Promise<void> {
		const turn = ++this.#turn;
		const socket = await this.#deps
			.open(() => {
				if (this.#socket !== socket) return;
				this.#socket = undefined;
				this.#again(turn);
			})
			.catch((error: unknown) => {
				this.#again(turn);
				throw error;
			});
		if (turn !== this.#turn) return socket.close();
		this.#socket = socket;
	}

	#again(turn: number): void {
		setTimeout(() => {
			if (turn === this.#turn && this.enabled && !this.#socket) this.#open().catch(() => undefined);
		}, this.#deps.retryMs ?? 10_000).unref?.();
	}

	disable(): void {
		this.#turn++;
		this.#asking.abort();
		this.#asking = new AbortController();
		this.#socket?.close();
		this.#socket = undefined;
		this.#offUnsaved = true;
		try {
			this.#deps.settings.write({});
			this.#offUnsaved = false;
		} catch (error) {
			this.#saveOffLater();
			throw error;
		}
	}

	#saveOffLater(): void {
		clearTimeout(this.#savingOff);
		this.#savingOff = setTimeout(() => {
			this.saveOff();
			if (this.#offUnsaved) this.#saveOffLater();
		}, this.#deps.retryMs ?? 10_000);
		this.#savingOff.unref?.();
	}

	saveOff(): void {
		if (!this.#offUnsaved) return;
		try {
			this.#deps.settings.write({});
			this.#offUnsaved = false;
		} catch (error) {
			console.error("computer link: that it is off is still not saved", error);
		}
	}

	async start(): Promise<void> {
		this.saveOff();
		if (this.enabled && !this.#socket) await this.#open();
	}
}

export interface LinkSocket {
	send(data: string): void;
	close(): void;
	addEventListener(type: "open" | "close", listener: () => void): void;
	addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
}

export async function connectComputerLink(input: {
	origin: string;
	accountId: string;
	ticket(): Promise<string>;
	policy: LocalComputerPolicy;
	ask(input: { botId: string; command: string }, signal?: AbortSignal): Promise<ExecAnswer>;
	run(command: string): Promise<{ output: string; exitCode: number }>;
	socket?: (url: string) => LinkSocket;
	egress?: { policy(): Promise<EgressPolicy>; localAddress?: string };
	screen?: { deps: ScreenDeps; policy: LocalComputerPolicy };
	dropped?: () => void;
	allowed?: () => boolean;
	checkMs?: number;
}): Promise<{ close(): void }> {
	const url = `${input.origin.replace(/^http/, "ws")}/api/desktop/${encodeURIComponent(input.accountId)}/link`;
	const ticket = await input.ticket();
	const socket = (input.socket ?? ((target) => new WebSocket(target) as unknown as LinkSocket))(url);
	socket.addEventListener("open", () => socket.send(JSON.stringify({ kind: "auth", ticket, tls: true } satisfies LinkFrame)));
	socket.addEventListener("message", (event) => {
		if (ended.signal.aborted) return;
		let frame: LinkFrame;
		try {
			frame = JSON.parse(String(event.data)) as LinkFrame;
		} catch {
			return;
		}
		if (["exec", "screen", "proxy-open"].includes(frame.kind) && !stillAllowed()) return;
		if (frame.kind === "proxy-open") {
			const { id } = frame;
			opening.set(id, []);
			return void openTunnel(id, frame.host, frame.port, frame.tls === true).catch((error: unknown) => {
				console.error("computer link: a connection through this computer could not be opened", error);
				refuse(id, "this computer could not open the connection");
			});
		}
		if (frame.kind === "proxy-data") {
			const bytes = Buffer.from(frame.data, "base64");
			const open = tunnels.get(frame.id);
			if (open) open.write(bytes);
			else opening.get(frame.id)?.push(bytes);
			return;
		}
		if (frame.kind === "proxy-close") {
			opening.delete(frame.id);
			tunnels.get(frame.id)?.destroy();
			tunnels.delete(frame.id);
			return;
		}
		if (frame.kind === "screen") {
			const { id } = frame;
			const answered = input.screen
				? handleScreen(
						frame,
						input.screen.policy,
						{ ...input.screen.deps, ask: askThenCheck(input.screen.deps.ask) },
						ended.signal,
					)
				: Promise.resolve<ScreenResult>({ ok: false, error: "This desktop app cannot use the screen." });
			return void answered.then((result) => send({ kind: "screen-result", id, result }));
		}
		if (frame.kind !== "exec") return;
		void handleExec(frame, input.policy, { ask: askThenCheck(input.ask), run: input.run }, ended.signal).then(send);
	});
	const ended = new AbortController();
	const tunnels = new Map<string, Socket>();
	const opening = new Map<string, Buffer[]>();
	const send = (frame: LinkFrame) => socket.send(JSON.stringify(fitted(frame)));
	const stillAllowed = (): boolean => {
		if (ended.signal.aborted) return false;
		try {
			if (input.allowed?.() !== false) return true;
		} catch (error) {
			console.error("computer link: closed, since it could not be read whether access is on", error);
		}
		end();
		socket.close();
		return false;
	};
	const askThenCheck =
		<Question>(ask: (question: Question, signal?: AbortSignal) => Promise<ExecAnswer>) =>
		async (question: Question, signal?: AbortSignal): Promise<ExecAnswer> => {
			const answer = await ask(question, signal);
			return stillAllowed() ? answer : "deny";
		};
	const refuse = (id: string, reason: string) => {
		opening.delete(id);
		send({ kind: "proxy-close", id, reason });
	};
	async function openTunnel(id: string, host: string, port: number, tls: boolean): Promise<void> {
		if (!input.egress) return refuse(id, "home routing is off on this computer");
		const addresses = isIP(host)
			? [host]
			: (await lookup(host, { all: true }).catch(() => [])).map((entry) => entry.address);
		if (!egressAllowed(host, port, addresses, await input.egress.policy()))
			return refuse(id, "refused: not a public address");
		const waiting = opening.get(id);
		if (!waiting) return;
		opening.delete(id);
		const options: TcpNetConnectOpts = {
			host,
			port,
			...(addresses.length
				? {
						autoSelectFamily: true,
						lookup: (
							_name: string,
							_options: unknown,
							done: (error: null, found: { address: string; family: number }[]) => void,
						) =>
							done(
								null,
								addresses.map((address) => ({ address, family: isIP(address) })),
							),
					}
				: {}),
			...(input.egress.localAddress ? { localAddress: input.egress.localAddress } : {}),
		};
		const connection = tls
			? connectTls({ ...options, ...(isIP(host) ? {} : { servername: host }) })
			: connectTcp(options);
		tunnels.set(id, connection);
		for (const bytes of waiting) connection.write(bytes);
		const finish = (reason: string) => {
			if (tunnels.delete(id)) send({ kind: "proxy-close", id, reason });
		};
		connection.on("data", (chunk: Buffer) => send({ kind: "proxy-data", id, data: chunk.toString("base64") }));
		connection.on("end", () => finish("end"));
		connection.on("close", () => finish("end"));
		connection.on("error", (error) => finish(error.message));
	}
	let closing = false;
	const watch = setInterval(() => tunnels.size > 0 && stillAllowed(), input.checkMs ?? 10_000);
	watch.unref?.();
	const end = () => {
		clearInterval(watch);
		ended.abort();
		for (const connection of tunnels.values()) connection.destroy();
		tunnels.clear();
		opening.clear();
	};
	socket.addEventListener("close", () => {
		if (closing) return;
		end();
		input.dropped?.();
	});
	return {
		close: () => {
			closing = true;
			end();
			socket.close();
		},
	};
}

export function runInShell(
	command: string,
	options: { cwd: string; timeoutMs?: number },
): Promise<{ output: string; exitCode: number }> {
	return new Promise((resolve) => {
		exec(
			command,
			{ cwd: options.cwd, timeout: options.timeoutMs ?? 10 * 60_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
			(error, stdout, stderr) => {
				const code =
					error && typeof (error as { code?: unknown }).code === "number"
						? (error as { code: number }).code
						: error
							? 1
							: 0;
				resolve({ output: `${stdout}${stderr}`, exitCode: code });
			},
		);
	});
}
