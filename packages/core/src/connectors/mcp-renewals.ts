import { type AuthProvider, McpTimeoutError } from "@knightcode/mcp";
import {
	adaptOAuthProvider,
	McpOAuthProvider,
	type McpOAuthProviderOptions,
	type McpOAuthState,
	type McpOAuthStateStore,
} from "@knightcode/mcp/oauth";
import { fromDatabase, patiently, streamFailed } from "./mcp-failures.ts";
import { type ServerSecret, withStoredTokens } from "./mcp-secrets.ts";

export class RotationSafeProvider extends McpOAuthProvider {
	#seen: string | undefined;
	#issuedBy: McpOAuthState;
	readonly #registers: boolean;
	storingTokens = false;
	droppingTokens = false;
	issued: McpOAuthState | undefined;

	constructor(options: McpOAuthProviderOptions) {
		super(options);
		this.#issuedBy = { serverUrl: String(options.serverUrl) };
		this.#registers = !options.clientId;
	}

	get spent(): string | undefined {
		return this.#seen;
	}

	merged(state: McpOAuthState, stored: ServerSecret): McpOAuthState {
		const refresh = stored.oauth?.tokens?.refresh_token;
		const replaced = refresh !== undefined && refresh !== this.#seen;
		return this.storingTokens || (this.droppingTokens && !replaced) ? state : withStoredTokens(state, stored);
	}

	override async saveTokens(tokens: Parameters<McpOAuthProvider["saveTokens"]>[0]): Promise<void> {
		this.storingTokens = true;
		this.issued = { ...this.#issuedBy, tokens };
		try {
			await super.saveTokens(tokens);
		} finally {
			this.storingTokens = false;
		}
	}

	#usesClient(clientInformation: McpOAuthState["clientInformation"]): void {
		if (this.#registers && clientInformation) this.#issuedBy = { ...this.#issuedBy, clientInformation };
	}

	override async clientInformation() {
		const client = await super.clientInformation();
		this.#usesClient(client);
		return client;
	}

	override async saveClientInformation(client: NonNullable<McpOAuthState["clientInformation"]>): Promise<void> {
		this.#usesClient(client);
		await super.saveClientInformation(client);
	}

	override async saveDiscoveryState(discovery: NonNullable<McpOAuthState["discovery"]>): Promise<void> {
		this.#issuedBy = { ...this.#issuedBy, discovery };
		await super.saveDiscoveryState(discovery);
	}

	override async tokens() {
		const tokens = await super.tokens();
		this.#seen = tokens?.refresh_token;
		return tokens;
	}

	async accessToken(): Promise<string | undefined> {
		return (await super.tokens())?.access_token;
	}

	override async invalidateCredentials(kind: "all" | "client" | "tokens" | "verifier" | "discovery"): Promise<void> {
		if (kind === "tokens") {
			const stored = await super.tokens();
			if (stored?.refresh_token !== undefined && stored.refresh_token !== this.#seen) return;
		}
		this.droppingTokens = kind === "all" || kind === "tokens";
		try {
			await super.invalidateCredentials(kind);
		} finally {
			this.droppingTokens = false;
		}
	}
}

export interface ConnectionSignIn extends AuthProvider {
	storageFailureBehind(error: unknown): unknown;
}

export interface RenewalParts {
	provider(store: McpOAuthStateStore): RotationSafeProvider;
	store: {
		load(provider: RotationSafeProvider): Promise<McpOAuthState | undefined>;
		save(state: McpOAuthState, provider: RotationSafeProvider): Promise<void>;
	};
}

type Told = (error: unknown) => void;

export class SharedRenewal {
	readonly #parts: RenewalParts;
	readonly #waiting = new Set<Told>();
	#renewing = 0;
	#storingFails: unknown;
	#opened: { auth: AuthProvider; broken: boolean };

	constructor(parts: RenewalParts) {
		this.#parts = parts;
		this.#opened = this.#open();
	}

	#open(): { auth: AuthProvider; broken: boolean } {
		const stored = async <T>(work: () => Promise<T>): Promise<T> => {
			try {
				return await (provider.storingTokens ? patiently(work, (error) => this.#tell(error)) : work());
			} catch (error) {
				opened.broken ||= fromDatabase(error);
				throw error;
			}
		};
		const provider = this.#parts.provider({
			load: () => stored(async () => this.#parts.store.load(provider)),
			save: (state) => stored(async () => this.#parts.store.save(state, provider)),
		});
		const opened = {
			auth: { ...adaptOAuthProvider(provider), token: () => provider.accessToken() },
			broken: false,
		};
		return opened;
	}

	#tell(error: unknown): void {
		this.#storingFails = error;
		for (const told of this.#waiting) told(error);
	}

	#current(): AuthProvider {
		if (this.#opened.broken && !this.#renewing) this.#opened = this.#open();
		return this.#opened.auth;
	}

	async #renew(context: Parameters<NonNullable<AuthProvider["onUnauthorized"]>>[0]): Promise<void> {
		const current = this.#current();
		this.#renewing++;
		try {
			await current.onUnauthorized?.(context);
		} finally {
			if (--this.#renewing === 0) this.#storingFails = undefined;
		}
	}

	connection(): ConnectionSignIn {
		let failure: unknown;
		const watched = async <T>(work: () => Promise<T>): Promise<T> => {
			const told: Told = (error) => {
				failure = error;
			};
			if (this.#storingFails) told(this.#storingFails);
			this.#waiting.add(told);
			try {
				return await work();
			} catch (error) {
				if (fromDatabase(error)) told(error);
				throw error;
			} finally {
				this.#waiting.delete(told);
			}
		};
		return {
			token: () => watched(async () => this.#current().token()),
			onUnauthorized: (context) => watched(() => this.#renew(context)),
			storageFailureBehind: (error) => (error instanceof McpTimeoutError || streamFailed(error) ? failure : undefined),
		};
	}
}

const renewals = new Map<string, WeakRef<SharedRenewal>>();
const unused = new FinalizationRegistry<string>((key) => {
	if (!renewals.get(key)?.deref()) renewals.delete(key);
});

export function sharedRenewal(key: string, parts: RenewalParts): SharedRenewal {
	const known = renewals.get(key)?.deref();
	if (known) return known;
	const renewal = new SharedRenewal(parts);
	renewals.set(key, new WeakRef(renewal));
	unused.register(renewal, key);
	return renewal;
}
