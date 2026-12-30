import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const SIGN_OUT_WAIT_MS = 5_000;

export interface Keychain {
	isEncryptionAvailable(): boolean;
	encryptString(text: string): Buffer;
	decryptString(data: Buffer): string;
}

export class BotsSession {
	readonly #path: string;
	readonly #keychain: Keychain;
	readonly #origin: string;
	readonly #fetch: typeof fetch;
	readonly #ended: (() => void) | undefined;
	#left: string | undefined;

	constructor(input: {
		path: string;
		keychain: Keychain;
		origin?: string;
		fetch?: typeof fetch;
		ended?: () => void;
	}) {
		this.#path = input.path;
		this.#keychain = input.keychain;
		this.#origin = input.origin ?? "https://bots.knightcode.dev";
		this.#fetch = input.fetch ?? fetch;
		this.#ended = input.ended;
	}

	save(token: string): void {
		if (!this.#keychain.isEncryptionAvailable())
			throw new Error("The system keychain is not available, so the session is not kept.");
		mkdirSync(dirname(this.#path), { recursive: true });
		writeFileSync(this.#path, this.#keychain.encryptString(token), { mode: 0o600 });
		this.#left = undefined;
	}

	#token(): string | undefined {
		if (!existsSync(this.#path)) return undefined;
		try {
			const token = this.#keychain.decryptString(readFileSync(this.#path));
			return token === this.#left ? undefined : token;
		} catch {
			return undefined;
		}
	}

	get signedIn(): boolean {
		return this.#token() !== undefined;
	}

	signOut(): void {
		this.#left = this.#token() ?? this.#left;
		try {
			rmSync(this.#path, { force: true });
		} catch (error) {
			console.error("sign-out: the stored session was not removed", error);
		}
	}

	async end(): Promise<void> {
		const token = this.#token();
		this.signOut();
		if (token) await this.revoke(token);
	}

	async revoke(token: string): Promise<void> {
		await this.#fetch(`${this.#origin}/auth/sign-out`, {
			method: "POST",
			headers: { authorization: `Bearer ${token}` },
			signal: AbortSignal.timeout(SIGN_OUT_WAIT_MS),
		})
			.then((response) => {
				if (!response.ok) throw new Error(`HeyGofer answered ${response.status}`);
			})
			.catch((error: unknown) => console.error("sign-out: the session was not ended on the server", error));
	}

	async ticket(scope: "socket" | "screen" | "api"): Promise<{ ticket: string; expiresAt: number }> {
		const token = this.#token();
		if (!token) throw new Error("Not signed in to HeyGofer.");
		const response = await this.#fetch(`${this.#origin}/api/tickets`, {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({ scope }),
		});
		if (response.status === 401) {
			if (this.#token() === token) {
				this.#ended?.();
				this.signOut();
			}
			throw new Error("The HeyGofer session ended; sign in again.");
		}
		if (!response.ok) throw new Error(`HeyGofer answered ${response.status}`);
		return (await response.json()) as { ticket: string; expiresAt: number };
	}
}
