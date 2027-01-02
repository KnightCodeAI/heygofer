import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createApiClient } from "@heygofer/protocol";
import {
	ComputerLink,
	connectComputerLink,
	type ExecAnswer,
	LocalComputerPolicy,
	linkSettings,
	runInShell,
} from "./computer-link.ts";
import type { SignInQuestion } from "../shared/host-protocol.ts";
import { browserInteraction, connectProviders } from "./connect.ts";
import type { ScreenDeps } from "./screen/screen.ts";
import { HOSTED_ORIGIN } from "./server.ts";
import { BotsSession, type Keychain } from "./session.ts";
import { writeWhole } from "./whole-file.ts";

const SIGN_IN_TIMEOUT_MS = 60 * 60_000;
const EXCHANGE_TIMEOUT_MS = 30_000;

const SIGNED_OUT = "You signed out of HeyGofer.";
const SESSION_ENDED = "Your HeyGofer session ended. Sign in again.";
const EXPIRED = "That sign-in took too long. Press Sign in to start again.";
const UNKEPT = "Your sign-in could not be saved on this computer. Press Sign in to try again.";
const FILES_HELD =
	"Another program is using the files of your sign-in, so the next start of the app could sign you in again. Try again in a moment.";
const SESSION_HELD =
	"Another program is using the file of your sign-in, so it is still on this computer, and another server could get to see it. Try again in a moment.";
const UNREACHED = "HeyGofer could not be reached. Press Sign in to try again.";

export interface BotsStatus {
	signedIn: boolean;
	accountId?: string;
	origin: string;
}

interface PendingSignIn {
	state: string;
	done: Promise<BotsStatus>;
	resolve: (status: BotsStatus) => void;
	reject: (error: Error) => void;
	tabs: number;
	failedCodes: Set<string>;
	over?: boolean;
	timer?: NodeJS.Timeout;
	exchange?: Promise<boolean>;
}

interface ProviderSignIn {
	done: Promise<void>;
	stop: AbortController;
	answer?: (value: string) => void;
	asked?: (question: SignInQuestion) => void;
}

export class DesktopBots {
	readonly #session: BotsSession;
	readonly #sessionFile: string;
	readonly #accountFile: string;
	readonly #dir: string;
	readonly #openExternal: (url: string) => Promise<void>;
	readonly #showCode: (code: string) => void;
	readonly #fetch: typeof fetch;
	#pending: PendingSignIn | undefined;
	readonly #providerSignIns = new Map<string, ProviderSignIn>();
	readonly #origin: string;
	#leftFake = false;
	readonly #commandsAllowed = new LocalComputerPolicy();
	readonly #screenAllowed = new LocalComputerPolicy();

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
		this.#sessionFile = join(input.dir, "bots-session");
		this.#session = new BotsSession({
			path: this.#sessionFile,
			keychain: input.keychain,
			origin: this.#origin,
			fetch: this.#fetch,
			ended: () => this.#leave(SESSION_ENDED),
		});
		this.#accountFile = join(input.dir, "bots-account");
		this.#dir = input.dir;
		this.#openExternal = input.openExternal;
		this.#showCode = input.showCode;
	}

	status(): BotsStatus {
		if (process.env.HEYGOFER_FAKE === "1") return { signedIn: !this.#leftFake, origin: "fake" };
		const accountId = this.#session.signedIn ? this.#lastAccount() : undefined;
		return { signedIn: accountId !== undefined, ...(accountId ? { accountId } : {}), origin: this.#origin };
	}

	#lastAccount(): string | undefined {
		return (existsSync(this.#accountFile) && readFileSync(this.#accountFile, "utf8")) || undefined;
	}

	signIn(): Promise<BotsStatus> {
		if (process.env.HEYGOFER_FAKE === "1") this.#leftFake = false;
		if (this.status().signedIn) return Promise.resolve(this.status());
		const pending = this.#pending ?? this.#startSignIn();
		if (pending.exchange)
			return pending.exchange.then((signedIn) => (signedIn || pending.over ? pending.done : this.signIn()));
		pending.tabs++;
		clearTimeout(pending.timer);
		pending.timer = setTimeout(
			() => this.#failSignIn(pending, new Error("The sign-in was not finished. Press Sign in to start again.")),
			SIGN_IN_TIMEOUT_MS,
		);
		pending.timer.unref?.();
		const opened = this.#openExternal(`${this.#origin}/auth/desktop?state=${pending.state}`);
		return Promise.race([pending.done, this.#unopened(pending, opened)]);
	}

	async #unopened(pending: PendingSignIn, opened: Promise<void>): Promise<BotsStatus> {
		try {
			await opened;
		} catch (error) {
			console.error("sign-in: the browser did not open", error);
			const unopened = new Error("Your browser could not be opened.");
			this.#dropTab(pending, unopened);
			throw unopened;
		}
		return pending.done;
	}

	#failCode(pending: PendingSignIn, code: string, error: Error): void {
		if (pending.failedCodes.has(code)) return;
		pending.failedCodes.add(code);
		this.#dropTab(pending, error);
	}

	#dropTab(pending: PendingSignIn, error: Error): void {
		pending.tabs--;
		if (pending.tabs === 0) this.#failSignIn(pending, error);
	}

	#startSignIn(): PendingSignIn {
		const { promise: done, resolve, reject } = Promise.withResolvers<BotsStatus>();
		done.catch(() => undefined);
		this.#pending = { state: randomBytes(24).toString("base64url"), done, resolve, reject, tabs: 0, failedCodes: new Set() };
		return this.#pending;
	}

	#endSignIn(pending: PendingSignIn | undefined, error: Error): void {
		if (pending) pending.over = true;
		this.#failSignIn(pending, error);
	}

	#failSignIn(pending: PendingSignIn | undefined, error: Error): void {
		if (!pending || this.#pending !== pending) return;
		this.#pending = undefined;
		clearTimeout(pending.timer);
		pending.reject(error);
	}

	async complete(link: string): Promise<boolean> {
		const url = new URL(link);
		const code = url.searchParams.get("code");
		const pending = this.#pending;
		if (!pending || !code || url.searchParams.get("state") !== pending.state) return false;
		while (pending.exchange) await pending.exchange;
		if (this.#pending !== pending) return false;
		pending.exchange = this.#exchange(pending, code).finally(() => {
			pending.exchange = undefined;
		});
		return pending.exchange;
	}

	async #askToken(pending: PendingSignIn, code: string): Promise<{ token: string; accountId: string } | undefined> {
		try {
			const response = await this.#fetch(`${this.#origin}/auth/desktop/exchange`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ code, state: pending.state }),
				signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
			});
			if (response.ok) return (await response.json()) as { token: string; accountId: string };
			if (response.status === 401) this.#failCode(pending, code, new Error(EXPIRED));
			else if (response.status === 409) this.#endSignIn(pending, new Error("This account is being deleted."));
			else throw new Error(`the server answered ${response.status}`);
		} catch (error) {
			console.error("sign-in: no answer to use from the server", error);
			this.#failCode(pending, code, new Error(UNREACHED));
		}
		return undefined;
	}

	async #exchange(pending: PendingSignIn, code: string): Promise<boolean> {
		const answer = await this.#askToken(pending, code);
		if (!answer) return false;
		const { token, accountId } = answer;
		try {
			if (this.#pending !== pending) {
				await this.#session.revoke(token);
				return false;
			}
			try {
				this.#forgetAllowed();
				if (this.#lastAccount() !== accountId) this.#computer?.disable();
				this.#session.save(token);
				writeWhole(this.#accountFile, accountId);
			} catch (error) {
				this.#session.signOut();
				await this.#session.revoke(token);
				throw error;
			}
			this.#pending = undefined;
			clearTimeout(pending.timer);
			pending.resolve(this.status());
			this.#computer?.start().catch((error: unknown) => console.error("computer link: not connected yet", error));
			return true;
		} catch (error) {
			console.error("sign-in: the session could not be kept", error);
			this.#endSignIn(pending, error instanceof Error && !("code" in error) ? error : new Error(UNKEPT));
			return false;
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
		const account = this.status().accountId;
		const { builtinModels } = await import("@knightcode/ai/providers/all");
		const api = createApiClient(
			async (input, init) => {
				signal.throwIfAborted();
				if (this.status().accountId !== account) throw new Error("Another account signed in meanwhile.");
				const { ticket } = await this.ticket("api");
				signal.throwIfAborted();
				return this.#fetch(input, {
					...init,
					headers: { ...Object.fromEntries(new Headers(init?.headers)), authorization: `Ticket ${ticket}` },
				});
			},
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

	async file(path: string): Promise<Response> {
		if (!SERVER_FILE.test(path)) return new Response(null, { status: 404 });
		const answer = await this.#session.read(path);
		const headers = new Headers({
			"content-security-policy": "sandbox; default-src 'none'",
			"content-disposition": answer.headers.get("content-disposition") ?? "attachment",
			"x-content-type-options": "nosniff",
		});
		for (const name of ["content-type", "cache-control", "etag", "last-modified"]) {
			const value = answer.headers.get(name);
			if (value) headers.set(name, value);
		}
		return new Response(answer.body, { status: answer.status, headers });
	}

	ticket(scope: "socket" | "screen" | "api") {
		return this.#session.ticket(scope);
	}

	computerLink(deps: {
		confirm(message: string, signal: AbortSignal): Promise<boolean>;
		ask(input: { botId: string; command: string }, signal?: AbortSignal): Promise<ExecAnswer>;
		screen?: ScreenDeps;
		home: string;
	}): ComputerLink {
		const file = join(this.#dir, "bots-computer.json");
		this.#computer = new ComputerLink({
			settings: {
				read: () => (existsSync(file) ? linkSettings(readFileSync(file, "utf8")) : {}),
				write: (settings) => {
					if (!settings.onFor) this.#forgetAllowed();
					writeWhole(file, JSON.stringify(settings));
				},
			},
			account: () => this.status().accountId,
			confirm: deps.confirm,
			open: async (dropped) => {
				const { accountId } = this.status();
				if (!accountId) throw new Error("Sign in to HeyGofer first.");
				return connectComputerLink({
					origin: this.#origin,
					accountId,
					ticket: async () => (await this.ticket("socket")).ticket,
					policy: this.#commandsAllowed,
					ask: deps.ask,
					run: (command) => runInShell(command, { cwd: deps.home }),
					...(deps.screen ? { screen: { deps: deps.screen, policy: this.#screenAllowed } } : {}),
					dropped,
					allowed: () => this.#computer?.enabled === true,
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
		if (process.env.HEYGOFER_FAKE === "1") {
			this.#leftFake = true;
			return;
		}
		const exchange = this.#pending?.exchange;
		const ended = this.#session.end();
		this.#leave(SIGNED_OUT);
		const held =
			existsSync(this.#sessionFile) && existsSync(this.#accountFile)
				? FILES_HELD
				: this.#session.leftWithoutServer
					? SESSION_HELD
					: undefined;
		await Promise.all([ended, exchange]);
		if (held) throw new Error(held);
	}

	#leave(why: string): void {
		const left = new Error(why);
		this.#endSignIn(this.#pending, left);
		for (const run of this.#providerSignIns.values()) run.stop.abort(left);
		try {
			this.#computer?.disable();
		} catch (error) {
			console.error("computer link: closed, but turning it off was not saved", error);
		}
		try {
			rmSync(this.#accountFile, { force: true });
		} catch (error) {
			console.error("sign-out: the last account's file was not removed", error);
		}
	}

	#forgetAllowed(): void {
		this.#commandsAllowed.reset();
		this.#screenAllowed.reset();
	}
}

const SERVER_FILE = /^\/api\/(files\/[^/\\?#]+\/content|favicon\/[^/\\?#]+)$/;

export const isBotsSignInLink = (url: string) => url.startsWith("heygofer://signin");
