import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createApiClient } from "@heygofer/protocol";
import {
	ComputerLink,
	connectComputerLink,
	type ExecAnswer,
	LocalComputerPolicy,
	runInShell,
} from "./computer-link.ts";
import type { SignInQuestion } from "../shared/host-protocol.ts";
import { browserInteraction, connectProviders } from "./connect.ts";
import type { ScreenDeps } from "./screen/screen.ts";
import { HOSTED_ORIGIN } from "./server.ts";
import { BotsSession, type Keychain } from "./session.ts";

const SIGN_IN_TIMEOUT_MS = 60 * 60_000;

export interface BotsStatus {
	signedIn: boolean;
	accountId?: string;
	origin: string;
}

interface ProviderSignIn {
	done: Promise<void>;
	stop: AbortController;
	answer?: (value: string) => void;
	asked?: (question: SignInQuestion) => void;
}

export class DesktopBots {
	readonly #session: BotsSession;
	readonly #accountFile: string;
	readonly #dir: string;
	readonly #openExternal: (url: string) => Promise<void>;
	readonly #showCode: (code: string) => void;
	readonly #fetch: typeof fetch;
	#pending: { state: string; resolve: (status: BotsStatus) => void; reject: (error: Error) => void } | undefined;
	readonly #providerSignIns = new Map<string, ProviderSignIn>();
	readonly #origin: string;
	#leftFake = false;

	constructor(input: {
		dir: string;
		keychain: Keychain;
		openExternal: (url: string) => Promise<void>;
		showCode: (code: string) => void;
		origin?: string;
		fetch?: typeof fetch;
	}) {
		this.#fetch = input.fetch ?? fetch;
		this.#origin = input.origin ?? HOSTED_ORIGIN;
		this.#session = new BotsSession({
			path: join(input.dir, "bots-session"),
			keychain: input.keychain,
			origin: this.#origin,
			fetch: this.#fetch,
		});
		this.#accountFile = join(input.dir, "bots-account");
		this.#dir = input.dir;
		this.#openExternal = input.openExternal;
		this.#showCode = input.showCode;
	}

	status(): BotsStatus {
		if (process.env.HEYGOFER_FAKE === "1") return { signedIn: !this.#leftFake, origin: "fake" };
		const accountId =
			this.#session.signedIn && existsSync(this.#accountFile) ? readFileSync(this.#accountFile, "utf8") : undefined;
		return { signedIn: accountId !== undefined, ...(accountId ? { accountId } : {}), origin: this.#origin };
	}

	signIn(): Promise<BotsStatus> {
		this.#pending?.reject(new Error("a newer sign-in started"));
		const state = randomBytes(24).toString("base64url");
		const done = new Promise<BotsStatus>((resolve, reject) => {
			this.#pending = { state, resolve, reject };
			setTimeout(() => {
				if (this.#pending?.state !== state) return;
				this.#pending = undefined;
				reject(new Error("the sign-in was not finished"));
			}, SIGN_IN_TIMEOUT_MS).unref?.();
		});
		this.#openExternal(`${this.#origin}/auth/desktop?state=${state}`).catch((error: unknown) => {
			console.error("sign-in: the browser did not open", error);
			if (this.#pending?.state !== state) return;
			this.#pending.reject(new Error("Your browser could not be opened."));
			this.#pending = undefined;
		});
		return done;
	}

	async complete(link: string): Promise<void> {
		const url = new URL(link);
		const code = url.searchParams.get("code");
		const state = url.searchParams.get("state");
		const pending = this.#pending;
		if (!pending || !code || state !== pending.state) return;
		this.#pending = undefined;
		try {
			const response = await this.#fetch(`${this.#origin}/auth/desktop/exchange`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ code, state }),
			});
			if (!response.ok) throw new Error(`HeyGofer answered ${response.status}`);
			const { token, accountId } = (await response.json()) as { token: string; accountId: string };
			this.#session.save(token);
			writeFileSync(this.#accountFile, accountId, { mode: 0o600 });
			pending.resolve(this.status());
		} catch (error) {
			pending.reject(error instanceof Error ? error : new Error(String(error)));
		}
	}

	connectProvider(provider: string): Promise<{ question?: SignInQuestion }> {
		this.cancelProvider(provider);
		const run: ProviderSignIn = { done: Promise.resolve(), stop: new AbortController() };
		const ask = (question: SignInQuestion) =>
			new Promise<string>((resolve) => {
				run.answer = resolve;
				run.asked?.(question);
			});
		run.done = this.#signInTo(provider, ask, run.stop.signal).finally(() => {
			if (this.#providerSignIns.get(provider) === run) this.#providerSignIns.delete(provider);
		});
		this.#providerSignIns.set(provider, run);
		return this.#untilAsked(run);
	}

	answerProvider(provider: string, value: string): Promise<{ question?: SignInQuestion }> {
		const run = this.#providerSignIns.get(provider);
		const answer = run?.answer;
		if (!run || !answer) return Promise.reject(new Error("This sign-in is not waiting for an answer."));
		run.answer = undefined;
		const next = this.#untilAsked(run);
		answer(value);
		return next;
	}

	cancelProvider(provider: string): void {
		this.#providerSignIns.get(provider)?.stop.abort(new Error("Sign-in cancelled"));
	}

	async providerEnded(provider: string): Promise<void> {
		await this.#providerSignIns.get(provider)?.done;
	}

	#untilAsked(run: ProviderSignIn): Promise<{ question?: SignInQuestion }> {
		return new Promise((resolve, reject) => {
			run.asked = (question) => resolve({ question });
			run.done.then(() => resolve({}), reject);
		});
	}

	async #signInTo(
		provider: string,
		ask: (question: SignInQuestion) => Promise<string>,
		signal: AbortSignal,
	): Promise<void> {
		const { builtinModels } = await import("@knightcode/ai/providers/all");
		const api = createApiClient(
			async (input, init) =>
				this.#fetch(input, {
					...init,
					headers: {
						...Object.fromEntries(new Headers(init?.headers)),
						authorization: `Ticket ${(await this.ticket("api")).ticket}`,
					},
				}),
			this.#origin,
		);
		const [result] = await connectProviders([{ id: provider, kind: "oauth" }], {
			login: (sink, id) =>
				builtinModels({ credentials: sink }).login(
					id,
					"oauth",
					browserInteraction({ open: (url) => void this.#openExternal(url), showCode: this.#showCode, ask, signal }),
				),
			enroll: (id) => api.beginEnrollment({ provider: id }),
			upload: async (token, credential) => void (await api.completeEnrollment({ provider, token, credential })),
			localApiKey: async () => undefined,
		});
		if (result?.status !== "connected") throw new Error(result?.error ?? "The sign-in did not finish.");
	}

	ticket(scope: "socket" | "screen" | "api") {
		return this.#session.ticket(scope);
	}

	computerLink(deps: {
		confirm(message: string): Promise<boolean>;
		ask(input: { botId: string; command: string }): Promise<ExecAnswer>;
		screen?: ScreenDeps;
		home: string;
	}): ComputerLink {
		const file = join(this.#dir, "bots-computer.json");
		const policy = new LocalComputerPolicy();
		const screenPolicy = new LocalComputerPolicy();
		this.#computer = new ComputerLink({
			settings: {
				read: () =>
					existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { enabled: boolean }) : { enabled: false },
				write: (settings) => {
					writeFileSync(file, JSON.stringify(settings), { mode: 0o600 });
					if (settings.enabled) return;
					policy.reset();
					screenPolicy.reset();
				},
			},
			confirm: deps.confirm,
			open: async (dropped) => {
				const { accountId } = this.status();
				if (!accountId) throw new Error("Sign in to HeyGofer first.");
				return connectComputerLink({
					origin: this.#origin,
					accountId,
					ticket: async () => (await this.ticket("socket")).ticket,
					policy,
					ask: deps.ask,
					run: (command) => runInShell(command, { cwd: deps.home }),
					...(deps.screen ? { screen: { deps: deps.screen, policy: screenPolicy } } : {}),
					dropped,
					egress: {
						policy: async () => {
							const response = await this.#fetch(`${this.#origin}/api/settings/home-routing`, {
								headers: { authorization: `Ticket ${(await this.ticket("api")).ticket}` },
							});
							if (!response.ok) return { authorizedHosts: [] };
							return {
								authorizedHosts:
									((await response.json()) as { allowedPrivateHosts?: string[] }).allowedPrivateHosts ?? [],
							};
						},
					},
				});
			},
		});
		return this.#computer;
	}
	#computer: ComputerLink | undefined;

	async signOut(): Promise<void> {
		if (process.env.HEYGOFER_FAKE === "1") this.#leftFake = true;
		if (this.#computer?.enabled) this.#computer.disable();
		const ended = this.#session.end();
		rmSync(this.#accountFile, { force: true });
		await ended;
	}
}

export const isBotsSignInLink = (url: string) => url.startsWith("heygofer://signin");
